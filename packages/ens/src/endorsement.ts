/**
 * Cast endorsement of a hot wallet — Understudy's own message, NOT part of ENSIP-28.
 *
 * ENSIP-28 consent proves a wallet agreed to be listed under the stage name; it says nothing about who asked. Without
 * more, anyone could generate a wallet, sign its consent and post it to the Stage Manager, and a rogue server's wallet
 * would become a verified owned account. So a cast member's key (the one holding ROLE_SET_TEXT on the cast keys) also
 * signs the same facts, and the Stage Manager lists a wallet only if that endorser holds the cast role on
 * `understudy-on-stage` on the stage's resolver at write time (read on-chain; the cast set is never configured by hand).
 *
 *   domain    { name: "Understudy Cast Endorsement", version: "1", chainId: <chain the name's records are on> }
 *   HotWallet { bytes32 node; uint256 accountChainId; address account; uint256 expiresAt }
 */
import { getAddress, isAddressEqual, recoverTypedDataAddress, type Address, type Hex, type LocalAccount } from "viem";
import { namehash } from "viem/ens";
import { signConsent, type ConsentParams, type Decoded, type Proof } from "./accounts.js";

export const ENDORSEMENT_DOMAIN_NAME = "Understudy Cast Endorsement";
export const ENDORSEMENT_DOMAIN_VERSION = "1";
export const ENDORSEMENT_TYPES = {
  HotWallet: [
    { name: "node", type: "bytes32" },
    { name: "accountChainId", type: "uint256" },
    { name: "account", type: "address" },
    { name: "expiresAt", type: "uint256" },
  ],
} as const;

export const endorsementTypedData = (p: ConsentParams) =>
  ({
    domain: { name: ENDORSEMENT_DOMAIN_NAME, version: ENDORSEMENT_DOMAIN_VERSION, chainId: BigInt(p.recordsChainId) },
    types: ENDORSEMENT_TYPES,
    primaryType: "HotWallet",
    message: {
      node: namehash(p.name),
      accountChainId: BigInt(p.accountChainId),
      account: getAddress(p.account),
      expiresAt: p.expiresAt,
    },
  }) as const;

/** The cast member's key endorses a hot wallet it is about to hand the Stage Manager. */
export async function signEndorsement(castKey: LocalAccount, p: ConsentParams): Promise<Hex> {
  if (!castKey.signTypedData) throw new Error("cast key cannot sign typed data");
  return castKey.signTypedData(endorsementTypedData(p));
}

/** The key that signed an endorsement, or the reason it can't be recovered. Who that key is gets checked on-chain. */
export async function recoverEndorser(p: ConsentParams, signature: Hex): Promise<Decoded<Address>> {
  try {
    return { ok: true, value: await recoverTypedDataAddress({ ...endorsementTypedData(p), signature }) };
  } catch (e) {
    return { ok: false, reason: `bad endorsement: ${(e as Error).message.split("\n")[0]}` };
  }
}

/** What a cast member hands the Stage Manager: the hot wallet's own ENSIP-28 consent plus the cast key's endorsement. */
export type ConsentBundle = Proof & {
  account: Address;
  accountChainId: number | bigint;
  /** signEndorsement() by the member's cast key over the same node, chains, account and expiresAt. */
  endorsement: Hex;
};

/**
 * Cast side of a rotation: the fresh hot wallet signs its consent, the cast key endorses it. The hot wallet must be a
 * different key from the cast key (the cast key holds gas and roles; the hot wallet only signs responses).
 */
export async function makeConsentBundle(
  hot: LocalAccount,
  castKey: LocalAccount,
  p: Omit<ConsentParams, "account">,
): Promise<ConsentBundle> {
  if (isAddressEqual(hot.address, castKey.address)) throw new Error("the hot wallet must not be the cast key");
  const consent = await signConsent(hot, p);
  const endorsement = await signEndorsement(castKey, { ...p, account: hot.address });
  return {
    account: consent.account,
    accountChainId: consent.accountChainId,
    expiresAt: consent.expiresAt,
    signature: consent.signature,
    endorsement,
  };
}

// ---------- wire format (cast → Stage Manager over HTTP) ----------

/** A ConsentBundle as JSON: chain id and expiry as base-10 strings (JSON has no bigint). */
export type ConsentBundleJson = {
  account: string;
  accountChainId: string;
  expiresAt: string;
  signature: string;
  endorsement: string;
};

export const bundleToJson = (b: ConsentBundle): ConsentBundleJson => ({
  account: getAddress(b.account),
  accountChainId: BigInt(b.accountChainId).toString(10),
  expiresAt: b.expiresAt.toString(10),
  signature: b.signature,
  endorsement: b.endorsement,
});

const HEX = /^0x(?:[0-9a-fA-F]{2})*$/;
const UINT = /^(?:0|[1-9][0-9]{0,77})$/;

/** Parse a bundle posted to the Stage Manager. Shape only: what it proves is checked by writeOwnedAccount. */
export function bundleFromJson(value: unknown): Decoded<ConsentBundle> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { ok: false, reason: "bundle is not an object" };
  const v = value as Record<string, unknown>;
  for (const k of ["account", "accountChainId", "expiresAt", "signature", "endorsement"] as const) {
    if (typeof v[k] !== "string") return { ok: false, reason: `bundle.${k} must be a string` };
  }
  const s = v as Record<keyof ConsentBundleJson, string>;
  let account: Address;
  try {
    account = getAddress(s.account);
  } catch {
    return { ok: false, reason: "bundle.account is not an address" };
  }
  if (!UINT.test(s.accountChainId) || s.accountChainId === "0") return { ok: false, reason: "bundle.accountChainId must be a positive base-10 integer" };
  if (!UINT.test(s.expiresAt)) return { ok: false, reason: "bundle.expiresAt must be a base-10 integer" };
  for (const k of ["signature", "endorsement"] as const) {
    if (!HEX.test(s[k]) || s[k].length < 4 || s[k].length > 2 + 2 * 1024) return { ok: false, reason: `bundle.${k} must be 1–1024 bytes of hex` };
  }
  return {
    ok: true,
    value: {
      account,
      accountChainId: BigInt(s.accountChainId),
      expiresAt: BigInt(s.expiresAt),
      signature: s.signature as Hex,
      endorsement: s.endorsement as Hex,
    },
  };
}
