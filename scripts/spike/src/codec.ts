import { bytesToHex, getAddress, hexToBytes, type Address, type Hex } from "viem";

/**
 * ERC-7930 v1 Interoperable Address:
 * Version(2) | ChainType(2) | ChainRefLen(1) | ChainRef | AddrLen(1) | Address
 * Source: ethereum/ERCs ERCS/erc-7930.md @65c3f420f5; CAIP-350 eip155 profile @c70f619fda.
 */
export const EIP155 = 0x0000;

export type InteropAddress = {
  chainType: number;
  /** Raw chain reference bytes (may be empty). */
  chainReference: Uint8Array;
  /** Raw address bytes; empty = Chain Identifier (e.g. native asset in ENSIP-31). */
  address: Uint8Array;
};

export class MalformedInteropAddress extends Error {}

function minimalBigEndian(n: bigint): Uint8Array {
  if (n <= 0n) throw new MalformedInteropAddress("chain id must be positive");
  let hex = n.toString(16);
  if (hex.length % 2) hex = "0" + hex;
  return hexToBytes(`0x${hex}`);
}

export function evmInterop(chainId: number | bigint, address?: Address): InteropAddress {
  return {
    chainType: EIP155,
    chainReference: minimalBigEndian(BigInt(chainId)),
    address: address ? hexToBytes(getAddress(address)) : new Uint8Array(),
  };
}

export function encodeInteropAddress(a: InteropAddress): Hex {
  if (a.chainReference.length > 255 || a.address.length > 255) throw new MalformedInteropAddress("field too long");
  if (a.chainReference.length === 0 && a.address.length === 0) {
    throw new MalformedInteropAddress("chain reference and address cannot both be empty");
  }
  const out = new Uint8Array(6 + a.chainReference.length + a.address.length);
  out[0] = 0x00;
  out[1] = 0x01;
  out[2] = (a.chainType >> 8) & 0xff;
  out[3] = a.chainType & 0xff;
  out[4] = a.chainReference.length;
  out.set(a.chainReference, 5);
  out[5 + a.chainReference.length] = a.address.length;
  out.set(a.address, 6 + a.chainReference.length);
  return bytesToHex(out);
}

/** Parse one Interoperable Address starting at `offset`; returns it and the next offset. Throws on malformed input. */
export function readInteropAddress(bytes: Uint8Array, offset = 0): { value: InteropAddress; next: number } {
  const need = (n: number) => {
    if (offset + n > bytes.length) throw new MalformedInteropAddress(`truncated at byte ${offset}`);
  };
  need(5);
  const version = (bytes[offset]! << 8) | bytes[offset + 1]!;
  if (version !== 0x0001) throw new MalformedInteropAddress(`unsupported version 0x${version.toString(16)}`);
  const chainType = (bytes[offset + 2]! << 8) | bytes[offset + 3]!;
  const refLen = bytes[offset + 4]!;
  offset += 5;
  need(refLen + 1);
  const chainReference = bytes.slice(offset, offset + refLen);
  offset += refLen;
  const addrLen = bytes[offset]!;
  offset += 1;
  need(addrLen);
  const address = bytes.slice(offset, offset + addrLen);
  offset += addrLen;
  if (refLen === 0 && addrLen === 0) throw new MalformedInteropAddress("empty chain reference and address");
  if (chainType === EIP155) {
    // CAIP-350 eip155 profile: minimal big-endian, leading zeroes prohibited.
    if (refLen > 0 && chainReference[0] === 0) throw new MalformedInteropAddress("eip155 chain reference has a leading zero");
    if (addrLen !== 0 && addrLen !== 20) throw new MalformedInteropAddress(`eip155 address must be 20 bytes, got ${addrLen}`);
  }
  return { value: { chainType, chainReference, address }, next: offset };
}

export function decodeInteropAddress(hex: Hex): InteropAddress {
  const bytes = hexToBytes(hex);
  const { value, next } = readInteropAddress(bytes, 0);
  if (next !== bytes.length) throw new MalformedInteropAddress("trailing bytes");
  return value;
}

export function evmChainId(a: InteropAddress): bigint | undefined {
  if (a.chainType !== EIP155 || a.chainReference.length === 0) return undefined;
  return BigInt(bytesToHex(a.chainReference));
}

export function evmAddress(a: InteropAddress): Address | undefined {
  return a.chainType === EIP155 && a.address.length === 20 ? getAddress(bytesToHex(a.address)) : undefined;
}

/**
 * ENSIP-31 payment-preference (ensips/31.md @b9a2d8bc49): concatenated ERC-7930 entries, no delimiters.
 * If any entry is malformed the WHOLE record is ignored.
 */
export type PaymentPreference =
  | { ok: true; entries: InteropAddress[] }
  | { ok: false; reason: string };

export function encodePaymentPreference(entries: InteropAddress[]): Hex {
  return `0x${entries.map((e) => encodeInteropAddress(e).slice(2)).join("")}` as Hex;
}

export function decodePaymentPreference(hex: Hex): PaymentPreference {
  const bytes = hexToBytes(hex);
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

/** ENSIP-11 coin type for an EVM chain (mainnet uses 60). */
export function evmCoinType(chainId: number | bigint): bigint {
  const id = BigInt(chainId);
  return id === 1n ? 60n : 0x80000000n | id;
}

/** ENSIP-25 key (ensips/25.md @6fd7c35ded). */
export function agentRegistrationKey(registryChainId: number, registry: Address, agentId: string): string {
  if (/[[\]]/.test(agentId)) throw new Error("agentId must not contain [ or ]");
  return `agent-registration[${encodeInteropAddress(evmInterop(registryChainId, registry)).toLowerCase()}][${agentId}]`;
}
