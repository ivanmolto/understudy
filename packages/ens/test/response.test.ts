import { describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  RESPONSE_KIND,
  canonicalJson,
  recoverResponseSigner,
  signResponse,
  verifyResponse,
  type ResponsePayload,
  type StageView,
} from "../src/index.js";

const hot = privateKeyToAccount(generatePrivateKey());
const rogue = privateKeyToAccount(generatePrivateKey());
const STAGE = "scribe.understudy.eth";

const payload = (over: Partial<ResponsePayload> = {}): ResponsePayload => ({
  kind: RESPONSE_KIND,
  stage: STAGE,
  member: "u1.scribe.understudy.eth",
  term: 3,
  onStage: true,
  tool: "brief",
  args: { url: "https://example.com" },
  result: { brief: { title: "Example", key_points: ["a", "b"] } },
  payment: { transaction: "0xabc", network: "eip155:84532", payer: "0x0000000000000000000000000000000000000001" },
  signedAt: 1_765_000_000,
  ...over,
});

/** Only the fields verifyResponse reads. */
const view = (verified: { account: `0x${string}`; ok: boolean }[]): StageView =>
  ({
    name: STAGE,
    network: { chainId: 11155111 },
    ownedAccounts: [
      {
        chainId: 11155111n,
        list: { ok: true, value: verified.map((v) => v.account) },
        accounts: verified.map((v) => ({ account: v.account, check: v.ok ? { ok: true } : { ok: false, reason: "expired" } })),
      },
    ],
  }) as unknown as StageView;

describe("canonicalJson", () => {
  it("sorts keys at every level and drops undefined members", () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { z: 1, y: 2 }], c: "x" }, u: undefined })).toBe('{"a":{"c":"x","d":[1,{"y":2,"z":1}]},"b":1}');
  });
  it("refuses values JSON can't carry", () => {
    expect(() => canonicalJson({ n: 1n })).toThrow();
    expect(() => canonicalJson({ n: Number.NaN })).toThrow();
  });
});

describe("signed responses", () => {
  it("round-trips, independent of key order after transport", async () => {
    const signed = await signResponse(hot, payload());
    const overTheWire = JSON.parse(JSON.stringify({ sig: signed.sig, signedBy: signed.signedBy, payload: { ...signed.payload } }));
    // Re-order the payload's keys, as a different JSON encoder might.
    overTheWire.payload = Object.fromEntries(Object.entries(overTheWire.payload).reverse());
    expect(await recoverResponseSigner(overTheWire)).toEqual({ ok: true, value: hot.address });
  });

  it("detects a tampered payload or a false signedBy", async () => {
    const signed = await signResponse(hot, payload());
    const tampered = { ...signed, payload: { ...signed.payload, result: { brief: "something else" } } };
    const r1 = await recoverResponseSigner(tampered);
    expect(r1.ok).toBe(false);
    const r2 = await recoverResponseSigner({ ...signed, signedBy: rogue.address });
    expect(r2).toMatchObject({ ok: false, reason: expect.stringContaining("not signedBy") });
    const r3 = await recoverResponseSigner({ ...signed, payload: { ...signed.payload, kind: "other" as typeof RESPONSE_KIND } });
    expect(r3).toMatchObject({ ok: false, reason: expect.stringContaining("unknown response kind") });
  });

  it("verifyResponse accepts only verified owned accounts of this stage", async () => {
    const signed = await signResponse(hot, payload());
    expect(await verifyResponse(view([{ account: hot.address, ok: true }]), signed)).toEqual({ ok: true, value: hot.address });
    // Listed but consent lapsed.
    expect((await verifyResponse(view([{ account: hot.address, ok: false }]), signed)).ok).toBe(false);
    // A rogue server signing with its own key.
    const rogueSigned = await signResponse(rogue, payload());
    expect(await verifyResponse(view([{ account: hot.address, ok: true }]), rogueSigned)).toMatchObject({
      ok: false,
      reason: expect.stringContaining("not a verified owned account"),
    });
    // A member's genuine answer replayed under another stage name.
    const other = await signResponse(hot, payload({ stage: "other.understudy.eth" }));
    expect((await verifyResponse(view([{ account: hot.address, ok: true }]), other)).ok).toBe(false);
  });
});
