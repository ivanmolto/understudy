/**
 * Which cast member answered, proven from ENS instead of taken from the answer's word.
 *
 * ENSIP-28 lists the stage's hot wallets but not whose they are, so `payload.member` alone is a claim: any listed
 * wallet could say it is any member. Each answer therefore also carries the cast key's endorsement of the hot wallet
 * that signed it (the endorsement the Stage Manager checked before listing it). The claim holds only if:
 *   1. the member is in `understudy-cast`;
 *   2. the signer is a verified owned account with exactly the endorsed expiry (the endorsement is for this listing);
 *   3. the endorsement recovers to the member name's `addr` (coin type 60), its cast key;
 *   4. that key still holds ROLE_SET_TEXT on `understudy-on-stage` (a revoked member proves nothing).
 * All reads at the block of the StageView the answer was verified against.
 */
import { getAddress, isAddressEqual, type Address, type Client } from "viem";
import { recoverEndorser } from "./endorsement.js";
import type { SignedResponse } from "./response.js";
import { ROLE } from "./roles.js";
import { readCastRole, type StageView } from "./stage.js";
import { memberKeyFromEns, type MemberKeyLookup } from "./timeline.js";

export type MemberProofReads = {
  /** The member name's cast key (`addr`, coin type 60) at a block. */
  memberKey: MemberKeyLookup;
  /** The roles a key holds on `understudy-on-stage` on the stage's resolver, at a block. */
  castRole: (resolver: Address, key: Address, blockNumber: bigint) => Promise<bigint>;
};

export const memberProofReads = (client: Client): MemberProofReads => ({
  memberKey: memberKeyFromEns(client),
  castRole: (resolver, key, blockNumber) => readCastRole(client, resolver, key, { blockNumber }),
});

/**
 * `missing`: the answer carries no endorsement (an older member). `unreadable`: ENS couldn't be read to check it.
 * Both leave the claim unproven. `mismatch`: the proof is there and contradicts the claim, so the answer lies.
 */
export type MemberProof =
  | { ok: true; member: string; castKey: Address }
  | { ok: false; kind: "missing" | "unreadable" | "mismatch"; reason: string };

const UINT = /^(?:0|[1-9][0-9]{0,77})$/;

export async function proveMember(view: StageView, r: SignedResponse, reads: MemberProofReads): Promise<MemberProof> {
  const no = (kind: "missing" | "unreadable" | "mismatch", reason: string): MemberProof => ({ ok: false, kind, reason });
  const claimed = r.payload.member;
  const e = r.payload.endorsement;
  if (!e) return no("missing", "the answer carries no cast endorsement of its hot wallet");
  if (typeof claimed !== "string" || !claimed) return no("mismatch", "the answer names no member");
  if (!view.cast.ok) return no("unreadable", `understudy-cast is malformed: ${view.cast.reason}`);
  if (!view.cast.value.some((c) => c.member === claimed)) return no("mismatch", `${claimed} is not in understudy-cast`);
  if (typeof e !== "object" || !UINT.test(String(e.accountChainId)) || !UINT.test(String(e.expiresAt)) || typeof e.signature !== "string") {
    return no("mismatch", "the endorsement is malformed");
  }
  const accountChainId = BigInt(e.accountChainId);
  const expiresAt = BigInt(e.expiresAt);
  let signer: Address;
  try {
    signer = getAddress(r.signedBy);
  } catch {
    return no("mismatch", "signedBy is not an address");
  }

  const listing = view.ownedAccounts
    .find((c) => c.chainId === accountChainId)
    ?.accounts.find((a) => a.check.ok && isAddressEqual(a.account, signer));
  if (!listing?.check.ok) return no("mismatch", `${signer} is not a verified owned account on chain ${accountChainId}`);
  if (listing.check.expiresAt !== expiresAt) {
    return no("mismatch", `the endorsement is for expiry ${expiresAt}, the listing says ${listing.check.expiresAt}`);
  }

  const endorser = await recoverEndorser(
    { recordsChainId: view.network.chainId, name: view.name, accountChainId, account: signer, expiresAt },
    e.signature,
  );
  if (!endorser.ok) return no("mismatch", endorser.reason);

  let key: Address | undefined;
  let role: bigint;
  try {
    [key, role] = await Promise.all([
      reads.memberKey(claimed, view.blockNumber),
      reads.castRole(view.resolver, endorser.value, view.blockNumber),
    ]);
  } catch (err) {
    return no("unreadable", `ENS read failed: ${(err as Error).message.split("\n")[0]}`);
  }
  if (!key) return no("unreadable", `${claimed} has no addr to check the endorser against`);
  if (!isAddressEqual(key, endorser.value)) {
    return no("mismatch", `the wallet is endorsed by ${endorser.value}, but ${claimed}'s cast key is ${key}`);
  }
  if ((role & ROLE.SET_TEXT) === 0n) return no("mismatch", `${claimed}'s key ${key} no longer holds the cast role`);
  return { ok: true, member: claimed, castKey: key };
}
