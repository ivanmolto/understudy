import { bytesToHex, getAddress, hexToBytes, type Address, type Hex } from "viem";

/**
 * ERC-7930 v1 Interoperable Address:
 *   Version(2) | ChainType(2) | ChainRefLen(1) | ChainRef | AddrLen(1) | Address
 * Source: ethereum/ERCs ERCS/erc-7930.md @65c3f420f5; CAIP-350 eip155 profile @c70f619fda.
 */
export const EIP155 = 0x0000;

export type InteropAddress = {
  chainType: number;
  /** Raw chain reference bytes (may be empty). */
  chainReference: Uint8Array;
  /** Raw address bytes; empty = a chain identifier only (e.g. the native asset in ENSIP-31). */
  address: Uint8Array;
};

export class MalformedInteropAddress extends Error {
  override name = "MalformedInteropAddress";
}

function minimalBigEndian(n: bigint): Uint8Array {
  if (n <= 0n) throw new MalformedInteropAddress("chain id must be positive");
  let hex = n.toString(16);
  if (hex.length % 2) hex = `0${hex}`;
  return hexToBytes(`0x${hex}`);
}

/** An eip155 interoperable address; omit `address` for a chain identifier (ENSIP-31 native entry). */
export function evmInterop(chainId: number | bigint, address?: Address): InteropAddress {
  return {
    chainType: EIP155,
    chainReference: minimalBigEndian(BigInt(chainId)),
    address: address ? hexToBytes(getAddress(address)) : new Uint8Array(),
  };
}

export function encodeInteropAddress(a: InteropAddress): Hex {
  if (a.chainType < 0 || a.chainType > 0xffff) throw new MalformedInteropAddress("chain type out of range");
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

/** Parse one interoperable address starting at `offset`; returns it and the next offset. Throws on malformed input. */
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
    // CAIP-350 eip155 profile: minimal big-endian, leading zeroes prohibited; addresses are 20 bytes.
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

/** The eip155 chain id of an interoperable address, or undefined for other chain types / no chain reference. */
export function evmChainId(a: InteropAddress): bigint | undefined {
  if (a.chainType !== EIP155 || a.chainReference.length === 0) return undefined;
  return BigInt(bytesToHex(a.chainReference));
}

/** The checksummed EVM address of an eip155 interoperable address, or undefined if it has none. */
export function evmAddress(a: InteropAddress): Address | undefined {
  return a.chainType === EIP155 && a.address.length === 20 ? getAddress(bytesToHex(a.address)) : undefined;
}
