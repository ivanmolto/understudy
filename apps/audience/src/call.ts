/**
 * One Audience call (plan T6): resolve the stage name, call `brief(url)` on whatever endpoint it names, pay by name
 * over x402, check the settlement on the payment chain, verify the signed answer against the stage's ENSIP-28 owned
 * accounts, prove which member answered, and describe it all in one CallLogEntry. Never throws: every failure is an
 * entry with `failedAt` and the reason.
 */
import type { Hex, LocalAccount } from "viem";
import {
  verifyResponse,
  type AcceptedLocation,
  type CallLogEntry,
  type ExpectedSettlement,
  type MemberProof,
  type SettlementCheck,
  type SignedResponse,
  type StageView,
} from "@understudy/ens";
import { McpCallError, resultText, type ToolResult } from "./mcp-client.js";
import {
  PAYMENT_META,
  checkToken,
  expectedPayment,
  parsePaymentRequired,
  pickOffer,
  settlementOf,
  signExactPayment,
  type PaymentRequirements,
  type TokenInfo,
} from "./x402-client.js";

export const TOOL = "brief";

export type CallDeps = {
  accepted: readonly AcceptedLocation[];
  payer: LocalAccount;
  /** resolveStage at the latest block. */
  resolve(): Promise<StageView>;
  callTool(
    endpoint: string,
    name: string,
    args: Record<string, string>,
    opts: { meta?: Record<string, unknown>; timeoutMs: number },
  ): Promise<ToolResult>;
  tokenInfo(chainId: bigint, token: `0x${string}`): Promise<TokenInfo>;
  /** The settlement tx on the payment chain (checkSettlement): never take the facilitator's word for it. */
  checkSettlement(chainId: bigint, transaction: Hex, expected: ExpectedSettlement): Promise<SettlementCheck>;
  /** Which member answered, from ENS at the view's block (proveMember). */
  proveMember(view: StageView, signed: SignedResponse): Promise<MemberProof>;
  nowMs(): number;
  /** Called with each answer that verified (signer listed, bound to this call, member not contradicted). */
  onVerified?(signed: SignedResponse, entry: CallLogEntry): void;
  callTimeoutMs: number;
  offerTimeoutMs: number;
  maxAuthorizationSeconds: number;
};

/** How far a member's `signedAt` may be from our clock. */
export const MAX_SIGNED_AT_SKEW_SECONDS = 600;

const msg = (e: unknown) => (e instanceof Error ? e.message.split("\n")[0]! : String(e));

function isSignedResponse(v: unknown): v is SignedResponse {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Partial<SignedResponse>;
  return typeof r.payload === "object" && r.payload !== null && typeof r.signedBy === "string" && typeof r.sig === "string";
}

export function excerptOf(result: unknown, max = 200): string | undefined {
  const r = result as { brief?: unknown } | undefined;
  const b = r && typeof r === "object" && "brief" in r ? r.brief : result;
  if (b === undefined || b === null) return undefined;
  if (typeof b === "string") return b.slice(0, max);
  if (typeof b === "object") {
    for (const k of ["title", "summary", "tldr", "headline"]) {
      const v = (b as Record<string, unknown>)[k];
      if (typeof v === "string" && v) return v.slice(0, max);
    }
  }
  try {
    return JSON.stringify(b).slice(0, max);
  } catch {
    return undefined;
  }
}

export async function performCall(d: CallDeps, url: string): Promise<CallLogEntry> {
  const at = d.nowMs();
  const entry: CallLogEntry = {
    v: 1,
    at,
    stage: "",
    url,
    block: "",
    endpoint: null,
    onStage: null,
    member: null,
    signer: null,
    verified: false,
    paid: false,
    payment: null,
    latencyMs: 0,
    ok: false,
  };
  const done = (failedAt?: string, error?: string): CallLogEntry => {
    entry.latencyMs = d.nowMs() - at;
    if (failedAt) {
      entry.failedAt = failedAt;
      // First line only (facilitator and viem errors carry whole call dumps), capped for the log.
      entry.error = error?.split("\n")[0]!.slice(0, 300);
    }
    return entry;
  };

  // 1. Resolve the stage name (one block): endpoint, role, price, payee, owned accounts.
  let view: StageView;
  try {
    view = await d.resolve();
  } catch (e) {
    return done("resolve", msg(e));
  }
  entry.stage = view.name;
  entry.block = view.blockNumber.toString();
  if (view.onStage.ok && view.onStage.value) entry.onStage = { member: view.onStage.value.member, term: view.onStage.value.term };
  const ep = view.endpoints.mcp;
  if (!ep.ok) return done("endpoint", `agent-endpoint[mcp] is malformed: ${ep.reason}`);
  if (!ep.url) return done("endpoint", "agent-endpoint[mcp] is empty");
  entry.endpoint = ep.url;
  const role = view.context.role;
  if (!role.ok || !role.value) return done("resolve", `agent-context: ${role.ok ? "empty" : role.reason}`);
  const tool = role.value.tools.find((t) => t.name === TOOL);
  if (!tool) return done("resolve", `the role in agent-context has no ${TOOL} tool`);
  const args = { url };
  const free = BigInt(tool.price.amount) === 0n;

  // 2. Pay by name: what the name says to pay, then the server's offer must match it exactly.
  let meta: Record<string, unknown> | undefined;
  let offer: PaymentRequirements | undefined;
  let chainId: bigint | undefined;
  let nonce: Hex | undefined;
  if (!free) {
    const want = expectedPayment(view, tool, d.accepted);
    if (!want.ok) return done("offer", want.reason);
    chainId = want.value.chainId;
    let first: ToolResult;
    try {
      first = await d.callTool(ep.url, TOOL, args, { timeoutMs: d.offerTimeoutMs });
    } catch (e) {
      return done(e instanceof McpCallError ? "endpoint" : "offer", msg(e));
    }
    const pr = first.isError ? parsePaymentRequired(first.structuredContent, resultText(first)) : undefined;
    if (!pr) return done("offer", first.isError ? `no x402 offer: ${resultText(first).slice(0, 200)}` : "a paid tool answered without payment");
    const picked = pickOffer(pr, want.value, d.maxAuthorizationSeconds);
    if (!picked.ok) return done("offer", picked.reason);
    offer = picked.value;
    try {
      const bad = checkToken(tool, offer, await d.tokenInfo(chainId, want.value.asset));
      if (bad) return done("offer", bad);
    } catch (e) {
      return done("offer", `token read failed: ${msg(e)}`);
    }
    const payment = await signExactPayment({
      payer: d.payer,
      offer,
      chainId,
      resource: pr.resource,
      nowSeconds: Math.floor(d.nowMs() / 1000),
    });
    nonce = payment.payload.authorization.nonce;
    meta = { [PAYMENT_META]: payment };
  }

  // 3. The call itself.
  let res: ToolResult;
  try {
    res = await d.callTool(ep.url, TOOL, args, { meta, timeoutMs: d.callTimeoutMs });
  } catch (e) {
    return done("answer", msg(e));
  }
  if (res.isError) {
    const pr = parsePaymentRequired(res.structuredContent, resultText(res));
    return pr ? done("pay", pr.error ?? "payment refused") : done("answer", resultText(res).slice(0, 300) || "tool error");
  }
  if (!free && offer && chainId !== undefined) {
    const s = settlementOf(res._meta, d.payer.address);
    if (s) {
      entry.payment = { network: s.network || offer.network, asset: offer.asset, payTo: offer.payTo, amount: offer.amount, transaction: s.transaction };
      // Paid means paid on-chain: the token moved exactly this amount from us to the payee by name, with our authorization.
      const c = await d.checkSettlement(chainId, s.transaction as Hex, {
        asset: offer.asset as Hex,
        from: d.payer.address,
        to: offer.payTo as Hex,
        amount: BigInt(offer.amount),
        nonce,
      });
      if (!c.ok) return done("pay", `settlement ${s.transaction} not confirmed on ${entry.payment.network}: ${c.reason}`);
      entry.paid = true;
      entry.payment.block = c.blockNumber.toString();
    }
  }
  const signed = res.structuredContent;
  if (!isSignedResponse(signed)) return done("answer", "the answer is not a signed response {payload, signedBy, sig}");
  entry.signer = signed.signedBy;
  entry.memberClaim = typeof signed.payload.member === "string" ? signed.payload.member : null;
  entry.excerpt = excerptOf(signed.payload.result);
  const model = (signed.payload.result as { model?: unknown } | null)?.model;
  if (typeof model === "string") entry.model = model.slice(0, 80);

  // 4. Trust follows the name: the signer must be a verified ENSIP-28 owned account of the stage.
  let v = await verifyResponse(view, signed);
  let verifiedAt = view;
  const notes: string[] = [];
  if (!v.ok && / is not a verified owned account /.test(v.reason)) {
    // A member switches to a new hot wallet only once it is listed, which may be after the block we resolved at.
    try {
      const fresh = await d.resolve();
      const again = await verifyResponse(fresh, signed);
      if (again.ok) notes.push(`listed after block ${view.blockNumber}; verified at block ${fresh.blockNumber}`);
      v = again;
      verifiedAt = fresh;
    } catch (e) {
      notes.push(`re-read failed: ${msg(e)}`);
    }
  }
  if (!v.ok) {
    entry.verifyNote = [v.reason, ...notes].join("; ");
    return done("verify", v.reason);
  }
  // The answer must be for this call: same tool and page, recent, and naming our settlement.
  const p = signed.payload;
  const skew = Math.abs(Math.floor(d.nowMs() / 1000) - Number(p.signedAt));
  const binding =
    p.tool !== TOOL ? `answer is for tool ${String(p.tool)}`
    : p.args?.url !== url ? `answer is for ${String(p.args?.url)}, not ${url}`
    : !(skew <= MAX_SIGNED_AT_SKEW_SECONDS) ? `signedAt is ${skew}s off`
    : entry.payment && p.payment?.transaction !== entry.payment.transaction ? "signed payment ≠ the settlement we got"
    : undefined;
  if (binding) {
    entry.verifyNote = [binding, ...notes].join("; ");
    return done("verify", binding);
  }
  // Who answered: proven from ENS, or left unproven; an answer whose proof contradicts its claim is rejected.
  const who = await d.proveMember(verifiedAt, signed);
  if (who.ok) entry.member = who.member;
  else if (who.kind === "mismatch") {
    const why = `member claim ${String(entry.memberClaim)}: ${who.reason}`;
    entry.verifyNote = [why, ...notes].join("; ");
    return done("verify", why);
  } else notes.push(`member ${String(entry.memberClaim)} not proven: ${who.reason}`);
  entry.verified = true;
  d.onVerified?.(signed, entry);
  if (entry.onStage && entry.member && entry.member !== entry.onStage.member) notes.push(`answered by ${entry.member} while ENS names ${entry.onStage.member}`);
  if (notes.length) entry.verifyNote = notes.join("; ");

  if (!free && !entry.paid) return done("pay", "answered but no settlement for our payment in x402/payment-response");
  entry.ok = true;
  return done();
}
