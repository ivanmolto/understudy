/**
 * Signed responses (briefing "Response signing"): every MCP answer from a cast member carries
 * `{ payload, signedBy, sig }`, signed by the member's current hot wallet. A client accepts it only if `signedBy` is a
 * verified ENSIP-28 owned account of the stage name (isVerifiedSigner), so a rogue server that hijacked the URL can't
 * produce a valid answer. Understudy's own format, not an ENSIP:
 *
 *   digest = keccak256(utf8(canonicalJson(payload)))       (object keys sorted, no whitespace)
 *   sig    = EIP-191 personal_sign over the 32-byte digest  (signMessage({ message: { raw: digest } }))
 *
 * `payload.kind` names the format and `payload.stage` the stage name, so a signature can't be replayed as an answer
 * for another stage or another kind of message.
 */
import { getAddress, isAddressEqual, keccak256, recoverMessageAddress, toBytes, type Address, type Hex, type LocalAccount } from "viem";
import type { Decoded } from "./accounts.js";
import { isVerifiedSigner, type StageView } from "./stage.js";

export const RESPONSE_KIND = "understudy/response@1";

export type ResponsePayment = { transaction: string; network: string; payer: string };

/**
 * The cast key's endorsement of the hot wallet that signs this answer (endorsement.ts; the same one the Stage Manager
 * checked before listing it). With it a client proves WHICH member answered: the endorser must be the `addr` of the
 * member named in the payload (member-proof.ts). Chain id and expiry as base-10 strings (JSON has no bigint).
 */
export type ResponseEndorsement = { accountChainId: string; expiresAt: string; signature: Hex };

export type ResponsePayload = {
  kind: typeof RESPONSE_KIND;
  /** The stage name the answer is given under. */
  stage: string;
  /** The cast member that answered (its ENS name). A claim until proveMember checks `endorsement` against ENS. */
  member: string;
  /** Proof of `member` (absent from older members: the claim then stays unproven). */
  endorsement?: ResponseEndorsement;
  /** The on-stage term the member last read, and whether it was on stage then. */
  term: number | null;
  onStage: boolean;
  tool: string;
  args: Record<string, unknown>;
  result: unknown;
  /** x402 settlement, when the call was paid. */
  payment: ResponsePayment | null;
  /** Unix seconds. */
  signedAt: number;
};

export type SignedResponse = { payload: ResponsePayload; signedBy: Address; sig: Hex };

/** JSON with object keys sorted at every level. Throws on values JSON can't carry (bigint, undefined in arrays…). */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("canonicalJson: non-finite number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  throw new Error(`canonicalJson: cannot encode ${typeof value}`);
}

export const responseDigest = (payload: ResponsePayload): Hex => keccak256(toBytes(canonicalJson(payload)));

export async function signResponse(hot: LocalAccount, payload: ResponsePayload): Promise<SignedResponse> {
  const sig = await hot.signMessage({ message: { raw: responseDigest(payload) } });
  return { payload, signedBy: hot.address, sig };
}

/** The address that signed, checked against `signedBy`. Says nothing yet about whether that address is trusted. */
export async function recoverResponseSigner(r: SignedResponse): Promise<Decoded<Address>> {
  if (r.payload?.kind !== RESPONSE_KIND) return { ok: false, reason: `unknown response kind ${String(r.payload?.kind)}` };
  let signer: Address;
  try {
    signer = await recoverMessageAddress({ message: { raw: responseDigest(r.payload) }, signature: r.sig });
  } catch (e) {
    return { ok: false, reason: `bad signature: ${(e as Error).message.split("\n")[0]}` };
  }
  let claimed: Address;
  try {
    claimed = getAddress(r.signedBy);
  } catch {
    return { ok: false, reason: "signedBy is not an address" };
  }
  if (!isAddressEqual(signer, claimed)) return { ok: false, reason: `signature is by ${signer}, not signedBy ${claimed}` };
  return { ok: true, value: signer };
}

/**
 * Client-side check: the signature recovers to `signedBy`, the payload names this stage, and the signer is a verified
 * ENSIP-28 owned account of the stage in `view` (consent valid and unexpired at the view's block).
 */
export async function verifyResponse(view: StageView, r: SignedResponse): Promise<Decoded<Address>> {
  const signer = await recoverResponseSigner(r);
  if (!signer.ok) return signer;
  if (r.payload.stage !== view.name) return { ok: false, reason: `answer is for ${r.payload.stage}, not ${view.name}` };
  // Any account chain: a hot wallet is an EOA, and its signature means the same on every chain.
  if (!isVerifiedSigner(view, signer.value)) {
    return { ok: false, reason: `${signer.value} is not a verified owned account of ${view.name}` };
  }
  return signer;
}
