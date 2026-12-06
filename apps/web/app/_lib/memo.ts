/**
 * Collapses concurrent and back-to-back calls with the same key (page refreshes from many visitors, each every 15 s)
 * into one call per `ttlMs`, per server instance. A failure is never kept: the next call tries again.
 */
export function memoBy<T>(ttlMs: number, f: (key: string) => Promise<T>, now: () => number = Date.now): (key: string) => Promise<T> {
  const last = new Map<string, { at: number; p: Promise<T> }>();
  return (key) => {
    const t = now();
    const hit = last.get(key);
    if (hit && t - hit.at < ttlMs) return hit.p;
    const p = f(key);
    last.set(key, { at: t, p });
    p.catch(() => {
      if (last.get(key)?.p === p) last.delete(key);
    });
    return p;
  };
}
