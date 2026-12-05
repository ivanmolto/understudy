import { describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { bundleFromJson, bundleToJson, makeConsentBundle, recoverEndorser, signEndorsement, verifyConsent } from "../src/index.js";

const STAGE = "scribe.understudy.eth";
const SEPOLIA = 11155111;

describe("cast endorsement of a hot wallet", () => {
  const castKey = privateKeyToAccount(generatePrivateKey());
  const hot = privateKeyToAccount(generatePrivateKey());
  const expiresAt = BigInt(Math.floor(Date.now() / 1000)) + 7200n;
  const params = { recordsChainId: SEPOLIA, name: STAGE, accountChainId: SEPOLIA, account: hot.address, expiresAt };

  it("makeConsentBundle: the hot wallet's consent verifies and the endorsement recovers to the cast key", async () => {
    const b = await makeConsentBundle(hot, castKey, { recordsChainId: SEPOLIA, name: STAGE, accountChainId: SEPOLIA, expiresAt });
    expect(b.account).toBe(hot.address);
    expect((await verifyConsent({ ...params, proof: b })).ok).toBe(true);
    expect(await recoverEndorser(params, b.endorsement)).toEqual({ ok: true, value: castKey.address });
  });

  it("an endorsement is bound to the wallet, the name, both chains and the expiry", async () => {
    const sig = await signEndorsement(castKey, params);
    const other = privateKeyToAccount(generatePrivateKey()).address;
    for (const over of [
      { account: other },
      { name: "lead.scribe.understudy.eth" },
      { recordsChainId: 1 },
      { accountChainId: 84532 },
      { expiresAt: expiresAt + 1n },
    ]) {
      const r = await recoverEndorser({ ...params, ...over }, sig);
      expect(r.ok && r.value).not.toBe(castKey.address);
    }
  });

  it("is not interchangeable with the ENSIP-28 consent (different domain and type)", async () => {
    const consentByCastKey = await makeConsentBundle(hot, castKey, { recordsChainId: SEPOLIA, name: STAGE, accountChainId: SEPOLIA, expiresAt });
    // The hot wallet's consent signature, presented as an endorsement, does not recover to the hot wallet.
    const r = await recoverEndorser(params, consentByCastKey.signature);
    expect(r.ok && r.value).not.toBe(hot.address);
    expect(r.ok && r.value).not.toBe(castKey.address);
  });

  it("refuses a garbage endorsement and a hot wallet that is the cast key", async () => {
    expect((await recoverEndorser(params, "0xdeadbeef")).ok).toBe(false);
    await expect(
      makeConsentBundle(castKey, castKey, { recordsChainId: SEPOLIA, name: STAGE, accountChainId: SEPOLIA, expiresAt }),
    ).rejects.toThrow(/must not be the cast key/);
  });
});

describe("consent bundle wire format", () => {
  it("round-trips through JSON", async () => {
    const castKey = privateKeyToAccount(generatePrivateKey());
    const hot = privateKeyToAccount(generatePrivateKey());
    const expiresAt = BigInt(Math.floor(Date.now() / 1000)) + 3600n;
    const b = await makeConsentBundle(hot, castKey, { recordsChainId: SEPOLIA, name: STAGE, accountChainId: SEPOLIA, expiresAt });
    const wire = JSON.parse(JSON.stringify(bundleToJson(b)));
    expect(wire.expiresAt).toBe(expiresAt.toString());
    expect(bundleFromJson(wire)).toEqual({ ok: true, value: { ...b, accountChainId: BigInt(SEPOLIA) } });
  });

  it("rejects malformed shapes without guessing", () => {
    const good = { account: privateKeyToAccount(generatePrivateKey()).address, accountChainId: "11155111", expiresAt: "1", signature: "0x01", endorsement: "0x02" };
    expect(bundleFromJson(good).ok).toBe(true);
    for (const bad of [
      null,
      [],
      { ...good, account: "0x12" },
      { ...good, accountChainId: 11155111 },
      { ...good, accountChainId: "0" },
      { ...good, accountChainId: "011155111" },
      { ...good, expiresAt: "-1" },
      { ...good, expiresAt: "1e9" },
      { ...good, signature: "0x" },
      { ...good, signature: "0x123" },
      { ...good, endorsement: `0x${"00".repeat(1025)}` },
    ]) {
      expect(bundleFromJson(bad).ok).toBe(false);
    }
  });
});
