/**
 * The Stage Manager's logic, with its chain effects injected (main.ts wires the real ones, tests fake them).
 *
 * Every write goes through ONE serial queue: listing a wallet (`writeOwnedAccount`) and pruning lapsed ones
 * (`pruneExpiredAccounts`) both read-modify-write `accounts[<chainId>]` and share the Stage Manager's nonce.
 *
 * A bundle posted by anyone is checked in three stages:
 *   1. offline: shape, consent window, and the key the cast endorsement recovers to.
 *   2. that key must be one of the stage's cast keys (`castKeys()`: `understudy-cast` → each member's addr → its role on
 *      `understudy-on-stage`, all from ENS). The set is cached for `castRefreshMs` and re-read on a miss at most every
 *      `castMissRefreshMs`, so a flood of bundles endorsed by random keys costs no RPC call and never takes a place in
 *      the queue. Then one accepted bundle per endorser per `minIntervalMs` (a member rotates every 30 min).
 *   3. in the queue, by `writeOwnedAccount` itself: the ENSIP-28 consent (EIP-712, expiry, node, chainId, ecrecover or
 *      ERC-1271), the endorser's ROLE_SET_TEXT on `understudy-on-stage` read on-chain at write time (authoritative:
 *      the cached set is only a pre-filter), well-formed records.
 * A bundle already listed with the same proof is answered without a tx (a retry after a lost HTTP answer).
 */
import { formatEther, type Address, type Hex } from "viem";
import {
  checkProofTiming,
  isOwnedAccountRefused,
  recoverEndorser,
  type ConsentBundle,
  type Logger,
  type SerialQueue,
} from "@understudy/ens";

export type WriteResult = { hash: Hex; accounts: Address[]; endorsedBy: Address; feeWei?: bigint };
export type PruneResult = { hash?: Hex; feeWei?: bigint; kept: Address[]; removed: { account: Address; reason: string }[] };

export type ManagerDeps = {
  stage: string;
  recordsChainId: bigint;
  queue: SerialQueue;
  /** writeOwnedAccount bound to the client, the Stage Manager's signer and the stage. */
  write: (bundle: ConsentBundle) => Promise<WriteResult>;
  /** Is this account listed on its chain with exactly this proof already? */
  isListed: (bundle: ConsentBundle) => Promise<boolean>;
  /** pruneExpiredAccounts for one account chain. */
  prune: (accountChainId: bigint) => Promise<PruneResult>;
  /** Account chains to prune: `accounts-chains` plus the records chain. */
  pruneChains: () => Promise<bigint[]>;
  /** The stage's cast keys, read from ENS (readCastKeys). */
  castKeys: () => Promise<Address[]>;
  /** Re-read the cast keys this often (ms). Default 60 s. */
  castRefreshMs?: number;
  /** On an unknown endorser, re-read them at most this often (ms), so a new member gets in fast. Default 15 s. */
  castMissRefreshMs?: number;
  /** Called after every mined tx (write or prune), e.g. to re-read the balance. Errors are logged, never thrown. */
  afterTx?: () => Promise<void>;
  now: () => bigint;
  nowMs?: () => number;
  log: Logger;
  /** Longest consent accepted, in seconds (the cast uses 2 h). */
  maxWindowSeconds: bigint;
  /** One accepted bundle per endorser per this many ms. */
  minIntervalMs: number;
  /** Bundles waiting in the queue beyond this are refused (503). */
  maxPending: number;
};

export type SubmitOutcome =
  | { status: 200; body: { listed: true; account: Address; hash?: Hex; already?: true; accounts?: Address[]; endorsedBy: Address } }
  | { status: 400 | 403 | 422 | 429 | 502 | 503; body: { listed: false; error: string; retryAfterSeconds?: number } };

const refuse = (status: 400 | 403 | 422 | 429 | 502 | 503, error: string, retryAfterSeconds?: number): SubmitOutcome => ({
  status,
  body: { listed: false, error, ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }) },
});

export type ManagerState = {
  pending: number;
  /** Bundles refused because their endorser isn't a cast key (a flood shows here). */
  refusedNotCast: number;
  /** Cast keys as last read from ENS. */
  cast?: { at: string; keys: Address[] } | { at: string; error: string; keys: Address[] };
  /** What the Stage Manager's txs have cost since boot. */
  fees: { txs: number; totalEth: string; lastTxEth?: string };
  lastWrite?: { at: string; account: Address; endorsedBy: Address; hash?: Hex };
  lastPrune?: { at: string; chains: string[]; removed: number; kept: number; hashes: Hex[] } | { at: string; error: string };
};

export class StageManager {
  readonly state: ManagerState = { pending: 0, refusedNotCast: 0, fees: { txs: 0, totalEth: "0" } };
  private lastAccepted = new Map<string, number>();
  private pruneQueued: Promise<PruneResult[]> | undefined;
  private castSet: { keys: Set<string>; at: number } | undefined;
  private castRead: Promise<void> | undefined;
  private castTried = -Infinity;
  private feesWeiTotal = 0n;

  constructor(private readonly d: ManagerDeps) {}

  private nowMs() {
    return this.d.nowMs?.() ?? Date.now();
  }

  /** Re-read the cast keys; concurrent callers share one read. A failed read keeps the last good set. */
  refreshCast(): Promise<void> {
    if (!this.castRead) this.castTried = this.nowMs();
    this.castRead ??= this.d
      .castKeys()
      .then((keys) => {
        this.castSet = { keys: new Set(keys.map((k) => k.toLowerCase())), at: this.nowMs() };
        this.state.cast = { at: new Date(this.nowMs()).toISOString(), keys };
      })
      .catch((e: Error) => {
        const error = e.message.split("\n")[0] ?? "read failed";
        this.d.log(`⚠️ can't read the cast keys: ${error}${this.castSet ? " (keeping the last good set)" : ""}`);
        this.state.cast = { at: new Date(this.nowMs()).toISOString(), error, keys: this.state.cast?.keys ?? [] };
      })
      .finally(() => {
        this.castRead = undefined;
      });
    return this.castRead;
  }

  /**
   * Is `endorser` a cast key? Answered from the cached set. It is re-read when stale or on a miss, but never more often
   * than `castMissRefreshMs` (counted from the last attempt, so an RPC outage doesn't turn every request into a read).
   * undefined: the cast keys have never been read successfully.
   */
  private async inCast(endorser: Address): Promise<boolean | undefined> {
    const key = endorser.toLowerCase();
    const now = this.nowMs();
    const stale = !this.castSet || now - this.castSet.at >= (this.d.castRefreshMs ?? 60_000);
    const miss = !this.castSet?.keys.has(key);
    if ((stale || miss) && now - this.castTried >= (this.d.castMissRefreshMs ?? 15_000)) await this.refreshCast();
    else if (this.castRead) await this.castRead;
    return this.castSet?.keys.has(key);
  }

  /** Total fees paid since boot (wei). */
  get feesWei(): bigint {
    return this.feesWeiTotal;
  }

  private recordFee(feeWei: bigint | undefined) {
    if (feeWei === undefined) return;
    this.feesWeiTotal += feeWei;
    this.state.fees = { txs: this.state.fees.txs + 1, totalEth: formatEther(this.feesWeiTotal), lastTxEth: formatEther(feeWei) };
  }

  private async afterTx() {
    try {
      await this.d.afterTx?.();
    } catch (e) {
      this.d.log(`⚠️ after-tx check failed: ${(e as Error).message.split("\n")[0]}`);
    }
  }

  async submit(bundle: ConsentBundle): Promise<SubmitOutcome> {
    const { d } = this;
    const account = bundle.account;
    const now = d.now();
    const timing = checkProofTiming(bundle.expiresAt, now);
    if (timing) return refuse(422, `consent for ${account}: ${timing}`);
    if (bundle.expiresAt - now > d.maxWindowSeconds) {
      return refuse(422, `consent for ${account} runs ${bundle.expiresAt - now}s, past the ${d.maxWindowSeconds}s window`);
    }
    const endorser = await recoverEndorser(
      { recordsChainId: d.recordsChainId, name: d.stage, accountChainId: bundle.accountChainId, account, expiresAt: bundle.expiresAt },
      bundle.endorsement,
    );
    if (!endorser.ok) return refuse(403, `consent for ${account}: ${endorser.reason}`);

    const member = await this.inCast(endorser.value);
    if (member === undefined) return refuse(502, "can't read the cast keys from ENS; retry later", 30);
    if (!member) {
      this.state.refusedNotCast++;
      return refuse(403, `consent for ${account} rejected: endorser ${endorser.value} is not a cast member of ${d.stage}`);
    }

    const key = endorser.value.toLowerCase();
    const last = this.lastAccepted.get(key);
    const wait = last === undefined ? 0 : last + d.minIntervalMs - this.nowMs();
    if (wait > 0) return refuse(429, `endorser ${endorser.value} already submitted a wallet; retry later`, Math.ceil(wait / 1000));
    if (this.state.pending >= d.maxPending) return refuse(503, "the write queue is full; retry later", 30);
    this.lastAccepted.set(key, this.nowMs());

    this.state.pending++;
    try {
      return await d.queue(async (): Promise<SubmitOutcome> => {
        if (await d.isListed(bundle)) {
          d.log(`${account} (endorsed by ${endorser.value}) is already listed with this proof: no tx`);
          return { status: 200, body: { listed: true, account, already: true, endorsedBy: endorser.value } };
        }
        try {
          const w = await d.write(bundle);
          this.recordFee(w.feeWei);
          await this.afterTx();
          this.state.lastWrite = { at: new Date(this.nowMs()).toISOString(), account, endorsedBy: w.endorsedBy, hash: w.hash };
          d.log(`listed ${account} (endorsed by ${w.endorsedBy}, expires ${bundle.expiresAt}): ${w.accounts.length} wallets now, tx ${w.hash}`);
          return { status: 200, body: { listed: true, account, hash: w.hash, accounts: w.accounts, endorsedBy: w.endorsedBy } };
        } catch (e) {
          const msg = (e as Error).message.split("\n")[0] ?? "write failed";
          // The caller's consent or endorser → 403, and the endorser's slot is freed. The stage's own records malformed
          // → 502: the owner has to fix them, the member keeps retrying with backoff. Anything else (RPC, a reverted
          // tx) → 502: it may pass on a retry.
          if (isOwnedAccountRefused(e)) {
            d.log(`refused ${account} (${e.kind}): ${msg}`);
            this.lastAccepted.delete(key);
            return refuse(e.kind === "records" ? 502 : 403, msg);
          }
          d.log(`failed to list ${account}: ${msg}`);
          return refuse(502, msg);
        }
      });
    } finally {
      this.state.pending--;
    }
  }

  /** Prune every account chain once. Calls made while a prune is waiting or running share it (no pile-up). */
  prune(): Promise<PruneResult[]> {
    if (this.pruneQueued) return this.pruneQueued;
    const run = this.d
      .queue(async () => {
        const chains = await this.d.pruneChains();
        const out: PruneResult[] = [];
        for (const c of chains) {
          const r = await this.d.prune(c);
          out.push(r);
          if (r.hash) {
            this.recordFee(r.feeWei);
            await this.afterTx();
          }
        }
        const removed = out.flatMap((r) => r.removed);
        const kept = out.reduce((n, r) => n + r.kept.length, 0);
        const hashes = out.flatMap((r) => (r.hash ? [r.hash] : []));
        this.state.lastPrune = { at: new Date(this.nowMs()).toISOString(), chains: chains.map(String), removed: removed.length, kept, hashes };
        if (hashes.length) {
          for (const r of removed) this.d.log(`pruned ${r.account}: ${r.reason}`);
          this.d.log(`prune: ${removed.length} removed, ${kept} kept, tx ${hashes.join(", ")}`);
        }
        return out;
      })
      .catch((e: Error) => {
        const msg = e.message.split("\n")[0] ?? "prune failed";
        this.state.lastPrune = { at: new Date(this.nowMs()).toISOString(), error: msg };
        this.d.log(`prune failed: ${msg}`);
        throw e;
      })
      .finally(() => {
        this.pruneQueued = undefined;
      });
    this.pruneQueued = run;
    return run;
  }
}
