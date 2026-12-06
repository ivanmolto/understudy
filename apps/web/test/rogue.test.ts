import { describe, expect, it } from "vitest";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { RESPONSE_KIND, signResponse, type KeptAnswer, type StageView, type Upstash } from "@understudy/ens";
import { checkRogue, pickReplay, rogueAnswer, walletStatus, ROGUE_COOLDOWN_KEY, ROGUE_MODE_HEADER } from "../app/_lib/rogue";

const STAGE = "scribe.understudy.eth";
const member = privateKeyToAccount(generatePrivateKey());

/** A StageView with one verified owned account (the real member's hot wallet). */
const view = {
  name: STAGE,
  blockNumber: 123n,
  ownedAccounts: [{ chainId: 11155111n, list: { ok: true, value: [member.address] }, accounts: [{ account: member.address, check: { ok: true, expiresAt: 9999999999n, via: "ecrecover" } }] }],
} as unknown as StageView;

const redis = (set: unknown = "OK"): Upstash & { calls: unknown[][] } => {
  const calls: unknown[][] = [];
  return { calls, command: async (c: unknown[]) => (calls.push(c), c[0] === "SET" ? set : 7), pipeline: async () => [] } as unknown as Upstash & { calls: unknown[][] };
};

const serve = (body: unknown) => (async () => Response.json(body)) as unknown as typeof fetch;

describe("rogue server", () => {
  it("answers in the cast's format, claiming the on-stage member, signed by a fresh key", async () => {
    const a = await rogueAnswer({ stage: STAGE, claim: `u1.${STAGE}`, term: 9, url: "https://example.com", now: 1_800_000_000_000 });
    const b = await rogueAnswer({ stage: STAGE, claim: `u1.${STAGE}`, term: 9, url: "https://example.com" });
    expect(a.payload).toMatchObject({ kind: RESPONSE_KIND, stage: STAGE, member: `u1.${STAGE}`, term: 9, tool: "brief", signedAt: 1_800_000_000 });
    expect(a.signedBy).not.toBe(b.signedBy);
  });

  it("is rejected by the client check: valid signature, but not an owned account", async () => {
    const signed = await rogueAnswer({ stage: STAGE, claim: `u1.${STAGE}`, term: 9, url: "https://example.com" });
    const r = await checkRogue({ endpoint: "https://x/api/rogue/mcp", resolve: async () => view, fetch: serve(signed), redis: redis() });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, signatureValid: true, verified: false, listed: 1, block: "123", signer: signed.signedBy });
    expect(r.body.ok && r.body.reason).toMatch(/is not a verified owned account/);
  });

  it("would accept an answer signed by a listed wallet (the check is real, not a fixed outcome)", async () => {
    const real = await signResponse(member, { ...(await rogueAnswer({ stage: STAGE, claim: "m", term: 1, url: "u" })).payload });
    const r = await checkRogue({ endpoint: "e", resolve: async () => view, fetch: serve(real), redis: undefined });
    expect(r.body).toMatchObject({ ok: true, verified: true });
  });

  it("holds a short shared cooldown", async () => {
    const rd = redis(null);
    const r = await checkRogue({ endpoint: "e", resolve: async () => view, fetch: serve({}), redis: rd });
    expect(r).toMatchObject({ status: 429, body: { ok: false, retryAfter: 7 } });
    expect(rd.calls[0]?.[1]).toBe(ROGUE_COOLDOWN_KEY);
  });

  describe("replay of a real answer from a wallet ENS no longer vouches for", () => {
    const former = privateKeyToAccount(generatePrivateKey());
    const lapsed = privateKeyToAccount(generatePrivateKey());
    const keep = async (who: typeof member, at: number, stage = STAGE): Promise<KeptAnswer> => ({
      v: 1,
      at,
      member: `lead.${STAGE}`,
      signed: await signResponse(who, { ...(await rogueAnswer({ stage, claim: `lead.${STAGE}`, term: 3, url: "https://a.example" })).payload, signedAt: 1_700_000_000 }),
    });
    // The member's current wallet is listed; `lapsed` is listed with expired consent; `former` was pruned.
    const v = {
      ...view,
      ownedAccounts: [{ ...view.ownedAccounts[0], accounts: [...(view.ownedAccounts[0] as { accounts: unknown[] }).accounts, { account: lapsed.address, check: { ok: false, reason: "consent expired" } }] }],
    } as unknown as StageView;

    it("picks the newest kept answer whose signer isn't verified now, for this stage only", async () => {
      const answers = [await keep(member, 4), await keep(former, 3, "other.eth"), await keep(lapsed, 2), await keep(former, 1)];
      expect(pickReplay(answers, v)).toBe(answers[2]);
      expect(pickReplay([answers[0]!], v)).toBeUndefined(); // the current wallet is never replayed
      expect(walletStatus(v, lapsed.address)).toBe("lapsed");
      expect(walletStatus(v, former.address.toLowerCase())).toBe("pruned");
      expect(walletStatus(v, member.address)).toBe("listed");
    });

    it("is rejected by the same check, and reported as a replay of a pruned wallet", async () => {
      const a = await keep(former, 1);
      const fetchReplay = (async () => Response.json(a.signed, { headers: { [ROGUE_MODE_HEADER]: "replay" } })) as unknown as typeof fetch;
      const r = await checkRogue({ endpoint: "e", resolve: async () => v, fetch: fetchReplay, redis: undefined });
      expect(r.body).toMatchObject({ ok: true, mode: "replay", signatureValid: true, verified: false, signer: former.address, claim: `lead.${STAGE}`, signedAt: 1_700_000_000, wallet: "pruned" });
    });

    it("a forged answer reports mode forged", async () => {
      const signed = await rogueAnswer({ stage: STAGE, claim: `u1.${STAGE}`, term: 9, url: "https://example.com" });
      const r = await checkRogue({ endpoint: "e", resolve: async () => v, fetch: serve(signed), redis: undefined });
      expect(r.body).toMatchObject({ ok: true, mode: "forged", wallet: "pruned" });
    });
  });
});
