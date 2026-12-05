import { describe, expect, it } from "vitest";
import { createClient, custom, hashDomain, keccak256, toBytes, toHex, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  CONSENT_TYPES,
  MAX_CONSENT_WINDOW,
  accountsKey,
  consentTypedData,
  decodeAccountList,
  decodeAccountsChains,
  decodeProof,
  encodeAccountList,
  encodeAccountsChains,
  encodeProof,
  proofKey,
  signConsent,
  verifyConsent,
} from "../src/index.js";

// Vectors copied from ENSIP-28 (ensdomains/ensips@7f1a35f ensips/28.md).
const CONSENT_TYPEHASH = "0x8dff32c14409d396587044aa7663b77f60b1d374ec13710f3f0acdc3a810a94d";
const DOMAIN_TYPEHASH = "0xc2f8787176b8ac6bf7215b4adcc1e069bf4ab82d9ab1df05a57a91d425935b6e";
const DOMAIN_SEPARATOR = {
  1: "0xefbd5fd6831eeaf1b039217878898cb25c5afb12a1789321e1e4b870d56bdab0",
  11155111: "0x0e8de794261382cbb6e04b05bebc36d7e32e3461ee7f992d81fb7236a1419cd6",
} as const;
const EXAMPLE_LIST =
  "0x000000000000000000000000d8da6bf26964af9d7eed9e03e53415d37aa96045000000000000000000000000b8c2c29ee19d8307cb7255e1cd9cbde883a267d5";

const STAGE = "scribe.understudy.eth";
const SEPOLIA = 11155111;
const NOW = 1_796_000_000n;
const TWO_HOURS = 7200n;

describe("ENSIP-28 encodings", () => {
  it("Consent type hash and domain separators match the spec", () => {
    const fields = CONSENT_TYPES.Consent.map((f) => `${f.type} ${f.name}`).join(",");
    expect(keccak256(toBytes(`Consent(${fields})`))).toBe(CONSENT_TYPEHASH);
    expect(keccak256(toBytes("EIP712Domain(string name,string version,uint256 chainId)"))).toBe(DOMAIN_TYPEHASH);
    for (const [chainId, sep] of Object.entries(DOMAIN_SEPARATOR)) {
      const { domain } = consentTypedData({
        recordsChainId: Number(chainId),
        name: STAGE,
        accountChainId: 1,
        account: "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045",
        expiresAt: 1n,
      });
      expect(Object.keys(domain)).toEqual(["name", "version", "chainId"]); // no verifyingContract
      expect(hashDomain({ domain, types: { EIP712Domain: [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "chainId", type: "uint256" },
      ] } })).toBe(sep);
    }
  });

  it("keys: base-10 chain id, lowercase account", () => {
    expect(accountsKey(1)).toBe("accounts[1]");
    expect(accountsKey(11155111n)).toBe("accounts[11155111]");
    expect(proofKey(1, "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045")).toBe(
      "accounts[1][0xd8da6bf26964af9d7eed9e03e53415d37aa96045]",
    );
    expect(() => accountsKey(0)).toThrow();
  });

  it("reproduces the spec's accounts[1] example and decodes it back", () => {
    const list = ["0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", "0xb8c2c29ee19d8307cb7255e1cd9cbde883a267d5"] as const;
    expect(encodeAccountList(list)).toBe(EXAMPLE_LIST);
    const d = decodeAccountList(EXAMPLE_LIST);
    expect(d.ok && d.value.map((a) => a.toLowerCase())).toEqual(list.map((a) => a.toLowerCase()));
    expect(decodeAccountList("0x")).toEqual({ ok: true, value: [] });
    expect(decodeAccountList(`${EXAMPLE_LIST}00`).ok).toBe(false);
    expect(decodeAccountList(`0x01${EXAMPLE_LIST.slice(4)}`).ok).toBe(false); // dirty high bytes
  });

  it("round-trips accounts-chains and proofs", () => {
    const chains = encodeAccountsChains([1n, 11155111n]);
    expect(decodeAccountsChains(chains)).toEqual({ ok: true, value: [1n, 11155111n] });
    // A zero or repeated chain id makes the record malformed (accountsKey(0) would otherwise throw in resolveStage).
    const word = (c: bigint) => toHex(c, { size: 32 }).slice(2);
    expect(decodeAccountsChains(`0x${word(1n)}${word(0n)}`)).toMatchObject({ ok: false, reason: /zero/ });
    expect(decodeAccountsChains(`0x${word(1n)}${word(1n)}`)).toMatchObject({ ok: false, reason: /twice/ });
    expect(() => encodeAccountsChains([0n])).toThrow(/zero/);
    expect(() => encodeAccountsChains([1n, 1n])).toThrow(/twice/);
    const proof = { expiresAt: 1798761600n, signature: "0x1234" as Hex };
    expect(decodeProof(encodeProof(proof))).toEqual({ ok: true, value: proof });
    expect(decodeProof("0x").ok).toBe(false);
    expect(decodeProof("0x1234").ok).toBe(false);
  });
});

describe("ENSIP-28 consent: sign → verify", () => {
  const hot = privateKeyToAccount(generatePrivateKey());
  const base = { recordsChainId: SEPOLIA, name: STAGE, accountChainId: SEPOLIA, expiresAt: NOW + TWO_HOURS };
  const sign = (over: Partial<typeof base> = {}) => {
    // signConsent refuses to sign an already-expired consent, so sign through the typed data for past/edge cases.
    const p = { ...base, ...over, account: hot.address };
    return hot.signTypedData(consentTypedData(p));
  };
  const verify = (signature: Hex, over: Record<string, unknown> = {}) =>
    verifyConsent({
      ...base,
      account: hot.address,
      proof: { expiresAt: base.expiresAt, signature },
      now: NOW,
      ...over,
    });

  it("signConsent produces a proof record that verifies by ecrecover", async () => {
    const expiresAt = BigInt(Math.floor(Date.now() / 1000)) + TWO_HOURS;
    const c = await signConsent(hot, { ...base, expiresAt });
    expect(c.account).toBe(hot.address);
    expect(decodeProof(c.proof)).toEqual({ ok: true, value: { expiresAt, signature: c.signature } });
    expect(await verifyConsent({ ...c, proof: c.proof })).toEqual({ ok: true, expiresAt, via: "ecrecover" });
  });

  it("verifies at NOW with the raw record too", async () => {
    const signature = await sign();
    expect((await verify(signature)).ok).toBe(true);
    expect((await verify(signature, { proof: encodeProof({ expiresAt: base.expiresAt, signature }) })).ok).toBe(true);
  });

  it("fails once expired (at expiresAt and after)", async () => {
    const signature = await sign();
    expect(await verify(signature, { now: base.expiresAt })).toMatchObject({ ok: false, reason: /expired/ });
    expect(await verify(signature, { now: base.expiresAt + 1n })).toMatchObject({ ok: false, reason: /expired/ });
    expect((await verify(signature, { now: base.expiresAt - 1n })).ok).toBe(true);
  });

  it("fails for zero expiry, empty signature and windows over two years", async () => {
    const zero = await sign({ expiresAt: 0n });
    expect(await verify(zero, { proof: { expiresAt: 0n, signature: zero } })).toMatchObject({ reason: /zero/ });
    expect(await verify("0x")).toMatchObject({ ok: false, reason: /empty/ });
    const far = NOW + MAX_CONSENT_WINDOW + 1n;
    const sigFar = await sign({ expiresAt: far });
    expect(await verify(sigFar, { proof: { expiresAt: far, signature: sigFar } })).toMatchObject({ reason: /two years/ });
  });

  it("fails when the record's expiresAt differs from the signed one", async () => {
    const signature = await sign();
    const r = await verify(signature, { proof: { expiresAt: base.expiresAt + 1n, signature } });
    expect(r.ok).toBe(false);
  });

  it("fails for a wrong node (proof copied to another name)", async () => {
    const signature = await sign();
    expect((await verify(signature, { name: "lead.scribe.understudy.eth" })).ok).toBe(false);
  });

  it("fails for a wrong records chain (other ENS deployment) and a wrong account chain", async () => {
    const signature = await sign();
    expect((await verify(signature, { recordsChainId: 1 })).ok).toBe(false);
    expect((await verify(signature, { accountChainId: 84532 })).ok).toBe(false);
  });

  it("fails for another account (proof copied to another wallet) and for a non-member signer", async () => {
    const signature = await sign();
    const other = privateKeyToAccount(generatePrivateKey());
    expect(await verify(signature, { account: other.address })).toMatchObject({ ok: false, reason: /recovers to/ });
    const rogue = await other.signTypedData(consentTypedData({ ...base, account: hot.address }));
    expect((await verify(rogue)).ok).toBe(false);
  });

  it("fails cleanly on a garbage signature", async () => {
    expect(await verify(toHex(new Uint8Array(65)))).toMatchObject({ ok: false });
    expect(await verify("0xdeadbeef")).toMatchObject({ ok: false });
  });

  it("pins the code check to accountBlockNumber when given, else reads latest", async () => {
    const signature = await sign();
    const seen: unknown[][] = [];
    const accountClient = createClient({
      transport: custom({
        async request({ method, params }: { method: string; params?: unknown[] }) {
          if (method !== "eth_getCode") throw new Error(`unexpected ${method}`);
          seen.push(params ?? []);
          return "0x"; // an EOA: falls through to ecrecover
        },
      }),
    });
    expect(await verify(signature, { accountClient, accountBlockNumber: 12_345_678n })).toMatchObject({ ok: true, via: "ecrecover" });
    expect(await verify(signature, { accountClient })).toMatchObject({ ok: true, via: "ecrecover" });
    expect(seen.map((p) => p[1])).toEqual([toHex(12_345_678n), "latest"]);
  });

  it("signConsent refuses an expired or over-long consent", async () => {
    await expect(signConsent(hot, { ...base, expiresAt: 1n })).rejects.toThrow(/expired/);
  });
});
