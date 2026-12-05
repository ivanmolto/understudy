import { describe, expect, it } from "vitest";
import {
  agentRegistrationKey,
  decodeInteropAddress,
  decodePaymentPreference,
  encodeInteropAddress,
  encodePaymentPreference,
  evmAddress,
  evmChainId,
  evmCoinType,
  evmInterop,
  pickEntry,
} from "../src/codec.js";

// Vectors copied from the spec texts (see codec.ts for commits).
const USDC_ETH = "0x00010000010114a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const USDC_BASE = "0x0001000002210514833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const ETH_NATIVE = "0x00010000010100";
const ENSIP31_EXAMPLE =
  "0x00010000010114a0b86991c6218b36c1d19d4a2e9eb0ce3606eb480001000002210514833589fcd6edb6e08f4c7c32d4f71b54bda0291300010000010100";

describe("ERC-7930", () => {
  it("matches the ERC's EVM mainnet vector", () => {
    const v = "0x00010000010114d8da6bf26964af9d7eed9e03e53415d37aa96045";
    expect(encodeInteropAddress(evmInterop(1, "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045"))).toBe(v);
    const d = decodeInteropAddress(v);
    expect(evmChainId(d)).toBe(1n);
    expect(evmAddress(d)).toBe("0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045");
  });

  it("parses the ERC's no-chain-reference and Solana vectors", () => {
    expect(evmChainId(decodeInteropAddress("0x000100000014d8da6bf26964af9d7eed9e03e53415d37aa96045"))).toBeUndefined();
    const sol = decodeInteropAddress(
      "0x000100022045296998a6f8e2a784db5d9f95e18fc23f70441a1039446801089879b08c7ef02005333498d5aea4ae009585c43f7b8c30df8e70187d4a713d134f977fc8dfe0b5",
    );
    expect(sol.chainType).toBe(2);
    expect(sol.address.length).toBe(32);
  });

  it("encodes Base and Base Sepolia chain references minimally", () => {
    expect(encodeInteropAddress(evmInterop(8453))).toBe("0x0001000002210500");
    expect(encodeInteropAddress(evmInterop(84532))).toBe("0x0001000003014a3400");
  });

  it("rejects leading-zero eip155 chain references, bad lengths, truncation, wrong version", () => {
    expect(() => decodeInteropAddress("0x0001000002000100")).toThrow(/leading zero/);
    expect(() => decodeInteropAddress("0x000100000101021234")).toThrow(/20 bytes/);
    expect(() => decodeInteropAddress("0x00010000010114a0b8")).toThrow(/truncated/);
    expect(() => decodeInteropAddress("0x00020000010100")).toThrow(/version/);
    expect(() => decodeInteropAddress("0x000100000000")).toThrow(/empty/);
  });
});

describe("ENSIP-31 payment-preference", () => {
  it("reproduces the spec's 62-byte example", () => {
    const rec = encodePaymentPreference([
      evmInterop(1, "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"),
      evmInterop(8453, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"),
      evmInterop(1),
    ]);
    expect(rec).toBe(ENSIP31_EXAMPLE);
    expect((rec.length - 2) / 2).toBe(62);
    expect(rec).toBe(`0x${USDC_ETH.slice(2)}${USDC_BASE.slice(2)}${ETH_NATIVE.slice(2)}`);
  });

  const USDC = [
    { chainId: 1n, token: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" },
    { chainId: 8453n, token: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" },
  ] as const;

  it("decodes the example and picks the earliest entry for the chosen asset", () => {
    const pref = decodePaymentPreference(ENSIP31_EXAMPLE);
    expect(pref.ok && pref.entries.length).toBe(3);
    const usdc = pickEntry(pref, USDC);
    expect(usdc && evmChainId(usdc)).toBe(1n);
    // A sender that can only pay USDC on Base gets the Base entry.
    const usdcBase = pickEntry(pref, [USDC[1]]);
    expect(usdcBase && evmChainId(usdcBase)).toBe(8453n);
    const native = pickEntry(pref, [{ chainId: 1n }]);
    expect(native && native.address.length).toBe(0);
    expect(native && evmChainId(native)).toBe(1n);
  });

  it("matches a native entry only on an accepted EVM chain", () => {
    const pref = decodePaymentPreference(ENSIP31_EXAMPLE);
    expect(pickEntry(pref, [{ chainId: 8453n }])).toBeUndefined();
    // A Solana native entry (non-eip155) never matches, even listed first.
    const solNative = "0x000100022045296998a6f8e2a784db5d9f95e18fc23f70441a1039446801089879b08c7ef000";
    const mixed = decodePaymentPreference(`${solNative}${ETH_NATIVE.slice(2)}` as `0x${string}`);
    expect(mixed.ok && mixed.entries.length).toBe(2);
    const picked = pickEntry(mixed, [{ chainId: 1n }]);
    expect(picked && picked.chainType).toBe(0);
  });

  it("ignores the whole record if any entry is malformed", () => {
    const bad = `${ENSIP31_EXAMPLE}0001`;
    const pref = decodePaymentPreference(bad as `0x${string}`);
    expect(pref.ok).toBe(false);
    expect(pickEntry(pref, USDC)).toBeUndefined();
  });

  it("treats an empty record as no preference", () => {
    expect(decodePaymentPreference("0x")).toEqual({ ok: true, entries: [] });
  });
});

describe("ENSIP-11 / ENSIP-25", () => {
  it("computes EVM coin types", () => {
    expect(evmCoinType(1)).toBe(60n);
    expect(evmCoinType(84532)).toBe(0x80014a34n);
  });

  it("reproduces the ENSIP-25 example key", () => {
    expect(agentRegistrationKey(1, "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432", "167")).toBe(
      "agent-registration[0x000100000101148004a169fb4a3325136eb29fa0ceb6d2e539a432][167]",
    );
  });
});
