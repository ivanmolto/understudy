import { keccak256, toBytes } from "viem";

/**
 * PermissionedResolverLib roles (admin = role << 128).
 * test/roles.test.ts checks each value against the Sepolia stage resolver's own EACRolesChanged logs
 * and decodeSetter results (test/fixtures/sepolia-roles.json).
 */
export const ROLE = {
  SET_ADDRESS: 1n << 0n,
  SET_TEXT: 1n << 4n,
  SET_DATA: 1n << 24n,
} as const;

export const adminOf = (role: bigint): bigint => role << 128n;

/** The resolver's root resource: roles held here apply to every key on the stage name. */
export const ROOT_RESOURCE = 0n;

/** Resource of a per-key setter role on the stage's PermissionedResolver: keccak256 of the record key. */
export const keyResource = (key: string): bigint => BigInt(keccak256(toBytes(key)));

/**
 * The only keys a cast member may write, each via a per-key `grantSetterRoles(setText(...))`.
 * Exactly this set (CLAUDE.md); nothing else is ever granted to a cast key.
 */
export const CAST_KEYS = ["agent-endpoint[mcp]", "agent-endpoint[a2a]", "understudy-on-stage"] as const;
export type CastKey = (typeof CAST_KEYS)[number];
