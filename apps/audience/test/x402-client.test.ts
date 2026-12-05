import { describe, expect, it } from "vitest";
import { verifyTypedData } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { evmInterop } from "@understudy/ens";
import {
  TRANSFER_WITH_AUTHORIZATION_TYPES,
  checkToken,
  expectedPayment,
  parsePaymentRequired,
  pickOffer,
  settlementOf,
  signExactPayment,
  type PaymentRequirements,
} from "../src/x402-client.js";
import { ROGUE, ROLE, TREASURY, USDC, stageView } from "./fixtures.js";

const accepted = [{ chainId: 84532n, token: USDC }];
const tool = ROLE.tools[0]!;
const OFFER: PaymentRequirements = {
  scheme: "exact",
  network: "eip155:84532",
  amount: "10000",
  asset: USDC,
  payTo: TREASURY,
  maxTimeoutSeconds: 300,
  extra: { name: "USDC", version: "2" },
};

describe("expectedPayment (pay by name)", () => {
  it("asset and chain from payment-preference, payee from addr(coinType), amount from agent-context", () => {
    const r = expectedPayment(stageView(), tool, accepted);
    expect(r).toEqual({ ok: true, value: { chainId: 84532n, network: "eip155:84532", asset: USDC, payTo: TREASURY, amount: "10000" } });
  });
  it("a malformed payment-preference is ignored whole (ENSIP-31) and surfaced", () => {
    const r = expectedPayment(stageView({ preference: { ok: false, reason: "truncated entry" } }), tool, accepted);
    expect(r).toEqual({ ok: false, reason: expect.stringContaining("malformed and ignored (ENSIP-31): truncated entry") });
  });
  it("no entry for the asset the Audience holds → no payment", () => {
    const other = stageView({ preference: { ok: true, entries: [evmInterop(1n, USDC)] } });
    expect(expectedPayment(other, tool, accepted).ok).toBe(false);
  });
});

describe("pickOffer", () => {
  const want = { chainId: 84532n, network: "eip155:84532", asset: USDC, payTo: TREASURY, amount: "10000" } as const;
  const pr = (o: Partial<PaymentRequirements>) => ({ x402Version: 2, accepts: [{ ...OFFER, ...o }] });

  it("takes the offer that pays exactly what the name says", () => {
    expect(pickOffer(pr({}), want, 600)).toEqual({ ok: true, value: OFFER });
    // Address case doesn't matter.
    expect(pickOffer(pr({ payTo: TREASURY.toLowerCase() }), want, 600).ok).toBe(true);
  });
  it("refuses a server that asks to be paid anywhere but the stage's payee (rogue endpoint)", () => {
    const r = pickOffer(pr({ payTo: ROGUE }), want, 600);
    expect(r).toEqual({ ok: false, reason: expect.stringContaining("the stage's payee by name") });
  });
  it("refuses another amount, asset, network, scheme, or a long authorization", () => {
    expect(pickOffer(pr({ amount: "10001" }), want, 600).ok).toBe(false);
    expect(pickOffer(pr({ asset: ROGUE }), want, 600).ok).toBe(false);
    expect(pickOffer(pr({ network: "eip155:8453" }), want, 600).ok).toBe(false);
    expect(pickOffer(pr({ scheme: "upto" }), want, 600).ok).toBe(false);
    expect(pickOffer(pr({ maxTimeoutSeconds: 86_400 }), want, 600).ok).toBe(false);
    expect(pickOffer(pr({ extra: { name: "USDC", version: "2", assetTransferMethod: "permit2" } }), want, 600).ok).toBe(false);
    expect(pickOffer({ x402Version: 1, accepts: [OFFER] }, want, 600).ok).toBe(false);
  });
  it("picks the matching offer among several", () => {
    const r = pickOffer({ x402Version: 2, accepts: [{ ...OFFER, payTo: ROGUE }, OFFER] }, want, 600);
    expect(r).toEqual({ ok: true, value: OFFER });
  });
});

describe("checkToken", () => {
  it("the price's units and the offer's EIP-712 domain must be the token's", () => {
    expect(checkToken(tool, OFFER, { name: "USDC", version: "2", symbol: "USDC", decimals: 6 })).toBeUndefined();
    expect(checkToken(tool, OFFER, { name: "USDC", version: "2", symbol: "USDC", decimals: 18 })).toContain("18 dp");
    expect(checkToken(tool, OFFER, { name: "USD Coin", version: "2", symbol: "USDC", decimals: 6 })).toContain("EIP-712 domain");
  });
});

describe("signExactPayment", () => {
  it("an EIP-3009 TransferWithAuthorization the token contract would accept, for exactly the offer", async () => {
    const payer = privateKeyToAccount(generatePrivateKey());
    const p = await signExactPayment({ payer, offer: OFFER, chainId: 84532n, nowSeconds: 1_000_000 });
    expect(p.x402Version).toBe(2);
    expect(p.accepted).toEqual(OFFER);
    const a = p.payload.authorization;
    expect(a).toMatchObject({ from: payer.address, to: TREASURY, value: "10000", validAfter: "999400", validBefore: "1000300" });
    expect(a.nonce).toMatch(/^0x[0-9a-f]{64}$/);
    const ok = await verifyTypedData({
      address: payer.address,
      domain: { name: "USDC", version: "2", chainId: 84532, verifyingContract: USDC },
      types: TRANSFER_WITH_AUTHORIZATION_TYPES,
      primaryType: "TransferWithAuthorization",
      message: { from: a.from, to: a.to, value: 10000n, validAfter: 999400n, validBefore: 1000300n, nonce: a.nonce },
      signature: p.payload.signature,
    });
    expect(ok).toBe(true);
    // Fresh nonce every time (EIP-3009 nonces are single-use).
    const q = await signExactPayment({ payer, offer: OFFER, chainId: 84532n, nowSeconds: 1_000_000 });
    expect(q.payload.authorization.nonce).not.toBe(a.nonce);
  });
});

describe("parsePaymentRequired / settlementOf", () => {
  it("reads PaymentRequired from structuredContent or the text block", () => {
    const pr = { x402Version: 2, accepts: [OFFER] };
    expect(parsePaymentRequired(pr, "")).toEqual(pr);
    expect(parsePaymentRequired(undefined, JSON.stringify(pr))).toEqual(pr);
    expect(parsePaymentRequired(undefined, "nope")).toBeUndefined();
  });
  it("accepts only a successful settlement of our own payment", () => {
    const payer = privateKeyToAccount(generatePrivateKey()).address;
    const tx = `0x${"ab".repeat(32)}`;
    const meta = (s: object) => ({ "x402/payment-response": { success: true, transaction: tx, network: "eip155:84532", ...s } });
    expect(settlementOf(meta({ payer }), payer)?.transaction).toBe(tx);
    expect(settlementOf(meta({}), payer)?.transaction).toBe(tx);
    expect(settlementOf(meta({ payer: ROGUE }), payer)).toBeUndefined();
    expect(settlementOf(meta({ success: false }), payer)).toBeUndefined();
    expect(settlementOf(meta({ transaction: "0xsettled" }), payer)).toBeUndefined();
    expect(settlementOf(undefined, payer)).toBeUndefined();
  });
});
