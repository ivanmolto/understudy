/**
 * The member's response-signing key: a fresh EOA generated in memory, never written to disk or logged, never funded.
 * Rotation (rotation.ts) makes a candidate, gets it listed under ENSIP-28 through the Stage Manager, and only then
 * adopts it, so answers are never signed by a wallet clients can't verify yet (before the first listing the member
 * refuses tool calls: mcp.ts `notReady`).
 */
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import type { ResponseEndorsement } from "@understudy/ens";

export class HotWallet {
  private current: PrivateKeyAccount = privateKeyToAccount(generatePrivateKey());
  /** Consent expiry (unix s) of the current wallet as read back on-chain; undefined until the first listing. */
  private until: bigint | undefined;
  /** The cast key's endorsement of the current wallet, sent with every answer so clients can prove who answered. */
  private endorsed: ResponseEndorsement | undefined;

  get account(): PrivateKeyAccount {
    return this.current;
  }

  get address() {
    return this.current.address;
  }

  get listedUntil(): bigint | undefined {
    return this.until;
  }

  get endorsement(): ResponseEndorsement | undefined {
    return this.endorsed;
  }

  /** A new wallet that is NOT used to sign until adopt(). */
  candidate(): PrivateKeyAccount {
    return privateKeyToAccount(generatePrivateKey());
  }

  /** Sign with `next` from now on. The previous wallet stays valid on-chain until its consent lapses or it's pruned. */
  adopt(next: PrivateKeyAccount, listedUntil: bigint, endorsement: ResponseEndorsement) {
    this.current = next;
    this.until = listedUntil;
    this.endorsed = endorsement;
  }
}
