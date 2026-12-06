/**
 * The Audience against the real cast MCP server (apps/cast/src: createMcp + createCastServer over HTTP on loopback),
 * with a fake facilitator that checks the EIP-3009 signature the way a token contract would. ENS is a fixture view.
 */
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { getAddress, isAddressEqual, verifyTypedData, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import {
  NETWORKS,
  RESPONSE_KIND,
  ROLE as ROLES,
  proveMember,
  signEndorsement,
  signResponse,
  type ExpectedSettlement,
  type SettlementCheck,
  type StageView,
} from "@understudy/ens";
import { createMcp } from "../../cast/src/mcp.js";
import { createCastServer } from "../../cast/src/server.js";
import type { Facilitator, PaymentRequirements as CastOffer } from "../../cast/src/x402.js";
import { performCall, type CallDeps } from "../src/call.js";
import { callTool } from "../src/mcp-client.js";
import { TRANSFER_WITH_AUTHORIZATION_TYPES, type PaymentPayload } from "../src/x402-client.js";
import { LISTED_UNTIL, ROGUE, ROLE, STAGE, TREASURY, USDC, stageView } from "./fixtures.js";

/** The members' cast keys, as their ENS names' `addr` would say. */
const CAST_U1 = privateKeyToAccount(generatePrivateKey());
const CAST_U2 = privateKeyToAccount(generatePrivateKey());
const KEYS: Record<string, Address> = { [`u1.${STAGE}`]: CAST_U1.address, [`u2.${STAGE}`]: CAST_U2.address };

const PAGE = "https://en.wikipedia.org/wiki/Understudy";
const TX = `0x${"5e".repeat(32)}`;
const OFFER: CastOffer = {
  scheme: "exact",
  network: "eip155:84532",
  amount: "10000",
  asset: USDC,
  payTo: TREASURY,
  maxTimeoutSeconds: 300,
  extra: { name: "USDC", version: "2" },
};

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});

type CastOpts = {
  hot: PrivateKeyAccount;
  offer?: CastOffer;
  settle?: "ok" | "fail";
  signFor?: (url: string) => string;
  /** The member it says it is (default u1) and the cast key that endorsed its wallet (default u1's; null: none sent). */
  member?: string;
  castKey?: PrivateKeyAccount | null;
};

/** One cast member on 127.0.0.1:<random>; returns its MCP URL and what the facilitator saw. */
async function castMember(o: CastOpts) {
  const castKey = o.castKey === undefined ? CAST_U1 : o.castKey;
  const endorsement = castKey
    ? {
        accountChainId: "11155111",
        expiresAt: LISTED_UNTIL.toString(),
        signature: await signEndorsement(castKey, {
          recordsChainId: NETWORKS.sepolia.chainId,
          name: STAGE,
          accountChainId: 11155111n,
          account: o.hot.address,
          expiresAt: LISTED_UNTIL,
        }),
      }
    : undefined;
  const seen = { verify: 0, settle: 0, validSignatures: 0 };
  const facilitator: Facilitator = {
    supported: async () => new Set(["eip155:84532"]),
    async verify(p, r) {
      seen.verify++;
      const pp = p as unknown as PaymentPayload;
      const a = pp.payload.authorization;
      const ok =
        getAddress(a.to) === getAddress(r.payTo) &&
        a.value === r.amount &&
        (await verifyTypedData({
          address: a.from,
          domain: { name: r.extra.name, version: r.extra.version, chainId: 84532, verifyingContract: r.asset },
          types: TRANSFER_WITH_AUTHORIZATION_TYPES,
          primaryType: "TransferWithAuthorization",
          message: { from: a.from, to: a.to, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore), nonce: a.nonce },
          signature: pp.payload.signature,
        }));
      if (ok) seen.validSignatures++;
      return ok ? { isValid: true, payer: a.from } : { isValid: false, invalidReason: "invalid_exact_evm_payload_signature" };
    },
    async settle(p) {
      seen.settle++;
      const from = (p as unknown as PaymentPayload).payload.authorization.from;
      return o.settle === "fail"
        ? { success: false, errorReason: "insufficient_funds", transaction: "", network: "eip155:84532" }
        : { success: true, transaction: TX, network: "eip155:84532", payer: from };
    },
  };
  const mcp = createMcp({
    serverInfo: { name: "Scribe (u1)", version: "test" },
    role: ROLE,
    impls: { brief: async ({ url }) => ({ url, truncated: false, model: "m", brief: { title: `About ${url}` } }) },
    offer: async () => ({ ok: true, value: o.offer ?? OFFER }),
    facilitator,
    sign: (tool, args, result, payment) =>
      signResponse(o.hot, {
        kind: RESPONSE_KIND,
        stage: STAGE,
        member: o.member ?? `u1.${STAGE}`,
        endorsement,
        term: 4,
        onStage: true,
        tool,
        args: o.signFor ? { url: o.signFor(args.url!) } : args,
        result,
        payment,
        signedAt: Math.floor(Date.now() / 1000),
      }),
    log: () => {},
  });
  const server = createCastServer({ health: () => ({ ok: true }), mcp, killSecret: undefined, onKill: () => {}, log: () => {} });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push(server);
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, seen };
}

function deps(
  views: StageView[] | (() => StageView),
  payer = privateKeyToAccount(generatePrivateKey()),
  settlement: SettlementCheck = { ok: true, blockNumber: 7n },
): CallDeps & { resolves: () => number; settlements: { chainId: bigint; tx: string; expected: ExpectedSettlement }[] } {
  let n = 0;
  const settlements: { chainId: bigint; tx: string; expected: ExpectedSettlement }[] = [];
  return {
    settlements,
    checkSettlement: async (chainId, tx, expected) => (settlements.push({ chainId, tx, expected }), settlement),
    proveMember: (view, signed) =>
      proveMember(view, signed, {
        memberKey: async (member) => KEYS[member],
        castRole: async (_resolver, key) => (Object.values(KEYS).some((k) => isAddressEqual(k, key)) ? ROLES.SET_TEXT : 0n),
      }),
    accepted: [{ chainId: 84532n, token: USDC }],
    payer,
    resolve: async () => {
      const v = typeof views === "function" ? views() : views[Math.min(n, views.length - 1)]!;
      n++;
      return v;
    },
    callTool: (endpoint, name, args, opts) => callTool(endpoint, name, args, opts),
    tokenInfo: async () => ({ name: "USDC", version: "2", symbol: "USDC", decimals: 6 }),
    nowMs: () => Date.now(),
    callTimeoutMs: 5000,
    offerTimeoutMs: 5000,
    maxAuthorizationSeconds: 600,
    resolves: () => n,
  };
}

describe("performCall", () => {
  it("pays by name, gets a signed brief, verifies the signer against ENSIP-28", async () => {
    const hot = privateKeyToAccount(generatePrivateKey());
    const cast = await castMember({ hot });
    const payer = privateKeyToAccount(generatePrivateKey());
    const d = deps([stageView({ listed: [hot.address], endpoint: cast.url })], payer);
    const e = await performCall(d, PAGE);
    expect(e).toMatchObject({
      ok: true,
      verified: true,
      paid: true,
      stage: STAGE,
      url: PAGE,
      endpoint: cast.url,
      block: "100",
      onStage: { member: `u1.${STAGE}`, term: 4 },
      member: `u1.${STAGE}`,
      memberClaim: `u1.${STAGE}`,
      signer: hot.address,
      payment: { network: "eip155:84532", asset: USDC, payTo: TREASURY, amount: "10000", transaction: TX, block: "7" },
      excerpt: `About ${PAGE}`,
      model: "m",
    });
    expect(e.failedAt).toBeUndefined();
    expect(e.verifyNote).toBeUndefined();
    expect(cast.seen).toEqual({ verify: 1, settle: 1, validSignatures: 1 });
    // The settlement was checked on Base Sepolia for exactly this payment, with our own authorization's nonce.
    expect(d.settlements).toHaveLength(1);
    expect(d.settlements[0]).toMatchObject({ chainId: 84532n, tx: TX, expected: { asset: USDC, from: payer.address, to: TREASURY, amount: 10000n } });
    expect(d.settlements[0]!.expected.nonce).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it("hands each verified answer, verbatim, to onVerified (kept for the rogue replay); a rejected one never", async () => {
    const hot = privateKeyToAccount(generatePrivateKey());
    const cast = await castMember({ hot });
    const kept: { signedBy: string; member: string | null }[] = [];
    const d = { ...deps([stageView({ listed: [hot.address], endpoint: cast.url })]), onVerified: (s: { signedBy: string }, e: { member: string | null }) => kept.push({ signedBy: s.signedBy, member: e.member }) };
    expect(await performCall(d, PAGE)).toMatchObject({ verified: true });
    expect(kept).toEqual([{ signedBy: hot.address, member: `u1.${STAGE}` }]);

    const rogue = privateKeyToAccount(generatePrivateKey());
    const r = await castMember({ hot: rogue });
    const d2 = { ...deps([stageView({ listed: [hot.address], endpoint: r.url })]), onVerified: () => kept.push({ signedBy: "rogue", member: null }) };
    expect(await performCall(d2, PAGE)).toMatchObject({ verified: false });
    expect(kept).toHaveLength(1);
  });

  it("a settlement the payment chain doesn't confirm is not counted as paid, and the answer isn't used", async () => {
    const hot = privateKeyToAccount(generatePrivateKey());
    const cast = await castMember({ hot });
    const d = deps([stageView({ listed: [hot.address], endpoint: cast.url })], undefined, {
      ok: false,
      kind: "mismatch",
      reason: "no Transfer of 10000 from … to … in the tx",
    });
    const e = await performCall(d, PAGE);
    expect(e).toMatchObject({ ok: false, paid: false, verified: false, failedAt: "pay", payment: { transaction: TX } });
    expect(e.payment?.block).toBeUndefined();
    expect(e.error).toContain(`settlement ${TX} not confirmed on eip155:84532`);
  });

  it("a member claiming to be another member is rejected: its wallet's endorser isn't that member's addr", async () => {
    const hot = privateKeyToAccount(generatePrivateKey());
    const cast = await castMember({ hot, member: `u2.${STAGE}`, castKey: CAST_U1 });
    const e = await performCall(deps([stageView({ listed: [hot.address], endpoint: cast.url })]), PAGE);
    expect(e).toMatchObject({ ok: false, verified: false, failedAt: "verify", member: null, memberClaim: `u2.${STAGE}` });
    expect(e.error).toContain(`but u2.${STAGE}'s cast key is ${CAST_U2.address}`);
  });

  it("an answer without an endorsement still verifies at stage level, but its member stays unproven", async () => {
    const hot = privateKeyToAccount(generatePrivateKey());
    const cast = await castMember({ hot, castKey: null });
    const e = await performCall(deps([stageView({ listed: [hot.address], endpoint: cast.url })]), PAGE);
    expect(e).toMatchObject({ ok: true, verified: true, paid: true, member: null, memberClaim: `u1.${STAGE}` });
    expect(e.verifyNote).toContain(`member u1.${STAGE} not proven: the answer carries no cast endorsement`);
  });

  it("a server offering to be paid anywhere but the stage's payee gets no signature at all", async () => {
    const hot = privateKeyToAccount(generatePrivateKey());
    const cast = await castMember({ hot, offer: { ...OFFER, payTo: ROGUE } });
    const e = await performCall(deps([stageView({ listed: [hot.address], endpoint: cast.url })]), PAGE);
    expect(e).toMatchObject({ ok: false, failedAt: "offer", paid: false, verified: false });
    expect(e.error).toContain("the stage's payee by name");
    expect(cast.seen.verify).toBe(0);
  });

  it("rogue server: right payee, but its key is not an owned account of the stage → rejected", async () => {
    const rogue = privateKeyToAccount(generatePrivateKey());
    const member = privateKeyToAccount(generatePrivateKey());
    const cast = await castMember({ hot: rogue });
    const d = deps([stageView({ listed: [member.address], endpoint: cast.url })]);
    const e = await performCall(d, PAGE);
    expect(e).toMatchObject({ ok: false, verified: false, failedAt: "verify", signer: rogue.address });
    expect(e.error).toContain("is not a verified owned account");
    expect(d.resolves()).toBe(2); // re-read once at the latest block before rejecting
  });

  it("a wallet listed after the block we resolved at verifies on the re-read", async () => {
    const hot = privateKeyToAccount(generatePrivateKey());
    const cast = await castMember({ hot });
    const d = deps([stageView({ listed: [], endpoint: cast.url }), stageView({ listed: [hot.address], endpoint: cast.url, block: 101n })]);
    const e = await performCall(d, PAGE);
    expect(e).toMatchObject({ ok: true, verified: true });
    expect(e.verifyNote).toContain("listed after block 100; verified at block 101");
  });

  it("an answer signed for another page is not accepted for this call", async () => {
    const hot = privateKeyToAccount(generatePrivateKey());
    const cast = await castMember({ hot, signFor: () => "https://other.example/" });
    const e = await performCall(deps([stageView({ listed: [hot.address], endpoint: cast.url })]), PAGE);
    expect(e).toMatchObject({ ok: false, verified: false, failedAt: "verify" });
    expect(e.error).toContain("not https://en.wikipedia.org");
  });

  it("failed settlement → failedAt pay, no answer used", async () => {
    const hot = privateKeyToAccount(generatePrivateKey());
    const cast = await castMember({ hot, settle: "fail" });
    const e = await performCall(deps([stageView({ listed: [hot.address], endpoint: cast.url })]), PAGE);
    expect(e).toMatchObject({ ok: false, paid: false, failedAt: "pay" });
    expect(e.error).toContain("insufficient_funds");
  });

  it("endpoint down → failedAt endpoint (the next call re-resolves the name)", async () => {
    const hot = privateKeyToAccount(generatePrivateKey());
    const cast = await castMember({ hot });
    await new Promise((r) => servers.pop()!.close(r));
    const e = await performCall(deps([stageView({ listed: [hot.address], endpoint: cast.url })]), PAGE);
    expect(e).toMatchObject({ ok: false, failedAt: "endpoint", endpoint: cast.url });
    expect(e.error).toMatch(/ECONNREFUSED/);
  });

  it("empty or malformed endpoint, and a resolve failure, are entries too", async () => {
    const empty = stageView();
    empty.endpoints.mcp = { ok: true, url: undefined };
    expect(await performCall(deps([empty]), PAGE)).toMatchObject({ ok: false, failedAt: "endpoint", error: "agent-endpoint[mcp] is empty" });
    const bad = stageView();
    bad.endpoints.mcp = { ok: false, raw: "http://evil.example", reason: "plain http" };
    expect(await performCall(deps([bad]), PAGE)).toMatchObject({ ok: false, failedAt: "endpoint" });
    const d = deps(() => {
      throw new Error("rpc down");
    });
    expect(await performCall(d, PAGE)).toMatchObject({ ok: false, failedAt: "resolve", error: "rpc down" });
  });

  it("a free tool is called without payment", async () => {
    const hot = privateKeyToAccount(generatePrivateKey());
    const role = { ...ROLE, tools: [{ ...ROLE.tools[0]!, price: { ...ROLE.tools[0]!.price, amount: "0" } }] };
    // The cast serves the same role (price 0) → no offer round trip.
    const seen: string[] = [];
    const mcp = createMcp({
      serverInfo: { name: "s", version: "t" },
      role,
      impls: { brief: async ({ url }) => ({ brief: { title: url } }) },
      offer: async () => (seen.push("offer"), { ok: false, reason: "unused" }),
      facilitator: {} as Facilitator,
      sign: (tool, args, result, payment) =>
        signResponse(hot, { kind: RESPONSE_KIND, stage: STAGE, member: "m", term: 1, onStage: true, tool, args, result, payment, signedAt: Math.floor(Date.now() / 1000) }),
      log: () => {},
    });
    const server = createCastServer({ health: () => ({}), mcp, killSecret: undefined, onKill: () => {}, log: () => {} });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    servers.push(server);
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    const e = await performCall(deps([stageView({ listed: [hot.address], endpoint: url, role })]), PAGE);
    expect(e).toMatchObject({ ok: true, verified: true, paid: false, payment: null });
    expect(seen).toEqual([]);
  });
});
