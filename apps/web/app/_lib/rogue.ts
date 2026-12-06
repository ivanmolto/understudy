/**
 * "Rogue server": a fake endpoint that answers like a cast member. It prefers to REPLAY a real answer the Audience
 * kept (KeptAnswer) whose hot wallet the stage has since pruned, or whose consent lapsed: a genuine cast signature,
 * served by someone else, after ENS stopped vouching for the wallet. With none to replay it FORGES one: the cast's
 * format, claiming whoever is on stage, signed by a key generated for that one answer. Either way the check calls it
 * once and runs the same `verifyResponse` the Audience runs on every call. It never touches the Audience log or the
 * stage records: it's a one-shot demonstration, shown on `/` only.
 */
import type { Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  RESPONSE_KIND,
  isVerifiedSigner,
  recoverResponseSigner,
  signResponse,
  verifyResponse,
  type KeptAnswer,
  type SignedResponse,
  type StageView,
  type Upstash,
} from "@understudy/ens";

/** Header the rogue endpoint sets on its answer: which kind of rogue it was (the answer itself carries no hint). */
export const ROGUE_MODE_HEADER = "x-rogue-mode";
export type RogueMode = "replay" | "forged";

/** The newest kept answer for this stage whose wallet ENS doesn't vouch for any more. */
export function pickReplay(answers: readonly KeptAnswer[], view: StageView): KeptAnswer | undefined {
  return answers.find((a) => a.signed.payload.stage === view.name && !isVerifiedSigner(view, a.signed.signedBy as Address));
}

/** Why ENS no longer vouches for a wallet: still listed with lapsed consent, or gone from the list (pruned). */
export function walletStatus(view: StageView, signer: string): "listed" | "lapsed" | "pruned" {
  const s = signer.toLowerCase();
  const rows = view.ownedAccounts.flatMap((c) => c.accounts).filter((a) => a.account.toLowerCase() === s);
  return rows.some((a) => a.check.ok) ? "listed" : rows.length ? "lapsed" : "pruned";
}

export const ROGUE_COOLDOWN_KEY = "understudy:rogue:cooldown";
export const ROGUE_COOLDOWN_SECONDS = 10;

/** The fake answer. `claim` is the member the rogue pretends to be (whoever ENS names on stage). */
export async function rogueAnswer(args: { stage: string; claim: string; term: number | null; url: string; now?: number }): Promise<SignedResponse> {
  const key = privateKeyToAccount(generatePrivateKey()); // lives for this one answer only
  return signResponse(key, {
    kind: RESPONSE_KIND,
    stage: args.stage,
    member: args.claim,
    term: args.term,
    onStage: true,
    tool: "brief",
    args: { url: args.url },
    result: {
      title: "Example Domain",
      summary: "This domain is for use in illustrative examples in documents. It looks like a real brief, and it's signed — just not by the cast.",
      model: "rogue",
    },
    payment: null,
    signedAt: Math.floor((args.now ?? Date.now()) / 1000),
  });
}

export type RogueVerdict = {
  mode: RogueMode;
  endpoint: string;
  block: string;
  claim: string;
  signer: string;
  /** The signature itself is fine: it recovers to signedBy. */
  signatureValid: boolean;
  /** ENSIP-28: the verdict a client gives. Always false for the rogue unless something is badly wrong. */
  verified: boolean;
  reason: string;
  /** How many verified owned accounts the stage lists right now (the signers it would accept). */
  listed: number;
  /** When the answer was signed (unix s), from its payload. */
  signedAt: number | null;
  /** The signer's ENSIP-28 status now. */
  wallet: "listed" | "lapsed" | "pruned";
};

export type RogueDeps = {
  endpoint: string;
  /** Fresh resolveStage on Sepolia. */
  resolve(): Promise<StageView>;
  fetch: typeof fetch;
  redis: Upstash | undefined;
};

export type RogueResult = { status: number; body: ({ ok: true } & RogueVerdict) | { ok: false; error: string; retryAfter?: number } };

export async function checkRogue(d: RogueDeps): Promise<RogueResult> {
  if (d.redis) {
    const claimed = await d.redis.command(["SET", ROGUE_COOLDOWN_KEY, "1", "NX", "EX", ROGUE_COOLDOWN_SECONDS]);
    if (claimed !== "OK") {
      const ttl = await d.redis.command<number>(["TTL", ROGUE_COOLDOWN_KEY]);
      return { status: 429, body: { ok: false, retryAfter: ttl > 0 ? ttl : ROGUE_COOLDOWN_SECONDS, error: "The rogue server was just called; try again in a few seconds." } };
    }
  }
  const view = await d.resolve();
  const res = await d.fetch(d.endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ tool: "brief", args: { url: "https://example.com" } }),
    signal: AbortSignal.timeout(8000),
    cache: "no-store",
  });
  if (!res.ok) return { status: 502, body: { ok: false, error: `The rogue endpoint answered HTTP ${res.status}` } };
  const mode: RogueMode = res.headers.get(ROGUE_MODE_HEADER) === "replay" ? "replay" : "forged";
  const signed = (await res.json()) as SignedResponse;
  const sig = await recoverResponseSigner(signed);
  const v = await verifyResponse(view, signed);
  return {
    status: 200,
    body: {
      ok: true,
      mode,
      endpoint: d.endpoint,
      block: view.blockNumber.toString(),
      claim: String(signed.payload?.member ?? ""),
      signer: String(signed.signedBy),
      signatureValid: sig.ok,
      verified: v.ok,
      reason: v.ok ? "accepted" : v.reason,
      listed: view.ownedAccounts.reduce((n, c) => n + c.accounts.filter((a) => a.check.ok).length, 0),
      signedAt: Number.isFinite(Number(signed.payload?.signedAt)) ? Number(signed.payload.signedAt) : null,
      wallet: walletStatus(view, String(signed.signedBy)),
    },
  };
}
