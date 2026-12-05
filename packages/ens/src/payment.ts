import { bytesToHex, getAddress, hexToBytes, type Address, type Hex } from "viem";
import {
  encodeInteropAddress,
  evmAddress,
  evmChainId,
  readInteropAddress,
  type InteropAddress,
} from "./interop.js";

/** ENSIP-31 data key. */
export const PAYMENT_PREFERENCE_KEY = "payment-preference";

/**
 * ENSIP-31 payment-preference (ensips/31.md @7f1a35f): concatenated ERC-7930 entries, no delimiters.
 * If any entry is malformed the WHOLE record is ignored (`ok: false` carries the reason to surface in the UI).
 */
export type PaymentPreference = { ok: true; entries: InteropAddress[] } | { ok: false; reason: string };

export function encodePaymentPreference(entries: readonly InteropAddress[]): Hex {
  return `0x${entries.map((e) => encodeInteropAddress(e).slice(2)).join("")}`;
}

export function decodePaymentPreference(hex: Hex): PaymentPreference {
  let bytes: Uint8Array;
  try {
    bytes = hexToBytes(hex);
  } catch (e) {
    return { ok: false, reason: (e as Error).message };
  }
  const entries: InteropAddress[] = [];
  let offset = 0;
  try {
    while (offset < bytes.length) {
      const { value, next } = readInteropAddress(bytes, offset);
      entries.push(value);
      offset = next;
    }
  } catch (e) {
    return { ok: false, reason: (e as Error).message };
  }
  return { ok: true, entries };
}

/** Where the sender can pay one asset: an EVM chain, plus the token contract there (omit for the native asset). */
export type AcceptedLocation = { chainId: bigint; token?: Address };

/**
 * ENSIP-31: the sender picks ONE asset and lists where it can pay it (e.g. USDC on Base and USDC on Ethereum);
 * the earliest record entry matching any of those locations wins. Only eip155 entries match, and a native entry
 * must be on an accepted chain (a native entry on another chain or chain type is a different asset).
 */
export function pickEntry(pref: PaymentPreference, accepted: readonly AcceptedLocation[]): InteropAddress | undefined {
  if (!pref.ok) return undefined;
  return pref.entries.find((e) => {
    const chainId = evmChainId(e);
    if (chainId === undefined) return false;
    return accepted.some(
      (loc) =>
        loc.chainId === chainId &&
        (loc.token === undefined
          ? e.address.length === 0
          : evmAddress(e)?.toLowerCase() === loc.token.toLowerCase()),
    );
  });
}

/** ENSIP-11 coin type for an EVM chain (Ethereum mainnet keeps 60). */
export function evmCoinType(chainId: number | bigint): bigint {
  const id = BigInt(chainId);
  if (id <= 0n || id >= 0x80000000n) throw new Error(`chain id ${id} has no ENSIP-11 coin type`);
  return id === 1n ? 60n : 0x80000000n | id;
}

/** An `addr(node, coinType)` result for an EVM coin type: 20 bytes, or empty (unset). Anything else is malformed. */
export function decodeEvmAddrBytes(bytes: Hex): Address | undefined {
  const b = hexToBytes(bytes);
  if (b.length === 0) return undefined;
  if (b.length !== 20) throw new Error(`EVM address record must be 20 bytes, got ${b.length}`);
  return getAddress(bytesToHex(b));
}
