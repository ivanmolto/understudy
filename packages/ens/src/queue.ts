/**
 * One-at-a-time job runner. The Stage Manager runs every write through ONE of these:
 * `writeOwnedAccount` and `pruneExpiredAccounts` both read `accounts[<chainId>]`, change it and write it back, so two
 * running at once can drop each other's change (a prune wiping a wallet that was just added) and collide on the
 * signer's nonce. A failed job does not block the ones after it. This only orders writes inside one process: run
 * exactly one Stage Manager instance per stage name.
 */
export type SerialQueue = <T>(job: () => Promise<T>) => Promise<T>;

export function createSerialQueue(): SerialQueue {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(job: () => Promise<T>): Promise<T> => {
    const run = tail.then(job);
    tail = run.catch(() => undefined);
    return run;
  };
}
