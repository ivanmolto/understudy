/**
 * Collapses concurrent and back-to-back calls with the same key (page refreshes from many visitors, each every 15 s)
 * into one call per `ttlMs`, per server instance. A failure is never kept: the next call tries again. At most
 * `maxKeys` keys are held (visitor-chosen keys, e.g. /resolve names, can't grow it without bound): expired keys go
 * first, then the oldest.
 */
export function memoBy<T>(ttlMs: number, f: (key: string) => Promise<T>, now: () => number = Date.now, maxKeys = 256): (key: string) => Promise<T> {
  const last = new Map<string, { at: number; p: Promise<T> }>();
  return (key) => {
    const t = now();
    const hit = last.get(key);
    if (hit && t - hit.at < ttlMs) return hit.p;
    last.delete(key); // re-inserted below, so Map order stays oldest-first
    if (last.size >= maxKeys) {
      for (const [k, v] of last) if (t - v.at >= ttlMs) last.delete(k);
      for (const k of last.keys()) {
        if (last.size < maxKeys) break;
        last.delete(k);
      }
    }
    const p = f(key);
    last.set(key, { at: t, p });
    p.catch(() => {
      if (last.get(key)?.p === p) last.delete(key);
    });
    return p;
  };
}
