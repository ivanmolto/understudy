import { describe, expect, it } from "vitest";
import { decodePaymentPreference, encodePaymentPreference, evmInterop } from "@understudy/ens";
import { normalize } from "viem/ens";
import { bitmapHex, castKeyFindings, chainLabel, explainNameError, explainReadError, ledgerTotals, prefRows, roleNames } from "../app/_lib/records-view";

const USDC_BASE_SEPOLIA = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";

describe("roleNames", () => {
  it("names base and admin roles and keeps unknown bits", () => {
    expect(roleNames(0x10n)).toEqual(["SET_TEXT"]);
    expect(roleNames(1n << 24n)).toEqual(["SET_DATA"]);
    expect(roleNames((1n << 4n) | ((1n << 4n) << 128n))).toEqual(["SET_TEXT", "admin(SET_TEXT)"]);
    expect(roleNames(0x100n)).toEqual(["other 0x100"]);
    expect(roleNames(0n)).toEqual([]);
    expect(bitmapHex(1n << 24n)).toBe("0x1000000");
  });
});

describe("castKeyFindings", () => {
  const ok = [
    { key: "agent-endpoint[mcp]", bitmap: 0x10n },
    { key: "agent-endpoint[a2a]", bitmap: 0x10n },
    { key: "understudy-on-stage", bitmap: 0x10n },
    { key: "root", bitmap: 0n },
  ];
  it("passes the design: exactly 0x10 per cast record, nothing at root", () => {
    expect(castKeyFindings(ok)).toEqual([]);
  });
  it("flags a missing grant, an extra role and anything at root", () => {
    const bad = [{ ...ok[0]!, bitmap: 0n }, { ...ok[1]!, bitmap: 0x11n }, ok[2]!, { key: "root", bitmap: 1n << 24n }];
    expect(castKeyFindings(bad)).toHaveLength(3);
  });
});

describe("prefRows", () => {
  it("decodes token and native entries in record order", () => {
    const pref = decodePaymentPreference(encodePaymentPreference([evmInterop(84532, USDC_BASE_SEPOLIA), evmInterop(1)]));
    const rows = prefRows(pref);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ index: 0, chainId: 84532n, chain: "Base Sepolia (84532)", token: USDC_BASE_SEPOLIA, native: false });
    expect(rows[1]).toMatchObject({ index: 1, chainId: 1n, native: true, token: undefined });
  });
  it("shows nothing for a malformed record (ENSIP-31: ignore it whole)", () => {
    expect(prefRows(decodePaymentPreference("0x0001"))).toEqual([]);
  });
  it("labels unknown chains with their id", () => {
    expect(chainLabel(999n)).toBe("chain (999)");
  });
});

describe("ledgerTotals", () => {
  it("sums confirmed and unconfirmed per asset and network, skipping junk amounts", () => {
    const t = ledgerTotals([
      { amount: "10000", asset: USDC_BASE_SEPOLIA, network: "eip155:84532", confirmed: true },
      { amount: "10000", asset: USDC_BASE_SEPOLIA.toLowerCase(), network: "eip155:84532", confirmed: true },
      { amount: "10000", asset: USDC_BASE_SEPOLIA, network: "eip155:84532", confirmed: false },
      { amount: "x", asset: USDC_BASE_SEPOLIA, network: "eip155:84532", confirmed: true },
    ]);
    expect(t).toEqual([{ asset: USDC_BASE_SEPOLIA, network: "eip155:84532", confirmed: 20000n, unconfirmed: 10000n, count: 3 }]);
  });
});

describe("explainReadError", () => {
  it("a name without a resolver is a calm 'missing', with the Sepolia pointer on mainnet", () => {
    expect(explainReadError('The contract function "resolve" reverted.', "x.eth", "mainnet")).toEqual({
      missing: true,
      text: "x.eth isn’t on mainnet ENS: it isn’t registered there, or has no resolver. The live show — takeovers, payments, rotations — runs on Sepolia.",
    });
    expect(explainReadError("ResolverNotFound(0x…)", "y.eth", "sepolia")).toEqual({ missing: true, text: "y.eth isn’t on Sepolia ENS: it isn’t registered there, or has no resolver." });
  });
  it("passes other errors through as errors", () => {
    expect(explainReadError("timeout", "x.eth", "sepolia")).toEqual({ missing: false, text: "Couldn’t read x.eth on Sepolia: timeout" });
  });
});

describe("explainNameError (viem's own normalize messages, in plain words)", () => {
  const why = (name: string) => {
    try {
      normalize(name);
    } catch (e) {
      return explainNameError((e as Error).message);
    }
    throw new Error(`${name} normalized`);
  };
  it("names the offending character and label, without ENSIP-15 notation", () => {
    expect(why("not a name!!")).toBe("Not a valid ENS name. This name contains a space, which ENS names can’t have.");
    expect(why("a b.eth")).toBe("Not a valid ENS name. The label “a b” contains a space, which ENS names can’t have.");
    expect(why("a!.eth")).toBe("Not a valid ENS name. The label “a!” contains “!”, which ENS names can’t have.");
    expect(why("a\u200db.eth")).toBe("Not a valid ENS name. The label “a‹U+200D›b” contains an invisible character (U+200D), which ENS names can’t have.");
    expect(why("foo..eth")).toBe("Not a valid ENS name. It has an empty label: two dots in a row, or a dot at the start or end.");
    expect(why("ab_c.eth")).toContain("underscores are only allowed at the start of a label");
    expect(why("\u0430pple.eth")).toBe(
      "Not a valid ENS name. The label “аpple” mixes Cyrillic and Latin characters (“p”), which ENS refuses because it’s how look-alike names are made.",
    );
    expect(why("ab--cd.eth")).toBe("Not a valid ENS name. The label “ab--cd” has “--” as its 3rd and 4th characters (“ab--”), which ENS reserves.");
    expect(why("\u0301a.eth")).toContain("starts with a combining mark");
  });
  it("never shows the invisible mark or {hex} notes, even for messages it doesn't know", () => {
    for (const n of ["not a name!!", "a b.eth", "a\u200db.eth", "\u0430pple.eth", "a.eth\u0301"]) expect(why(n)).not.toMatch(/\u200e|\{[0-9A-F]+\}/i);
    expect(explainNameError('Invalid label "x"\u200e: something new "y"\u200e {79}')).toBe('Not a valid ENS name: Invalid label "x": something new "y"');
  });
});
