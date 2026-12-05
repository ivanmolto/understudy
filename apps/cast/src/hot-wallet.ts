/**
 * The member's response-signing key: a fresh EOA generated in memory, never written to disk or logged, never funded.
 * T5 rotates it every 30 min and hands its ENSIP-28 consent (endorsed by the cast key) to the Stage Manager.
 */
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";

export class HotWallet {
  private current: PrivateKeyAccount = privateKeyToAccount(generatePrivateKey());

  get account(): PrivateKeyAccount {
    return this.current;
  }

  get address() {
    return this.current.address;
  }

  /** New wallet; the previous one stays valid on-chain until its consent lapses or the Stage Manager prunes it. */
  rotate(): PrivateKeyAccount {
    this.current = privateKeyToAccount(generatePrivateKey());
    return this.current;
  }
}
