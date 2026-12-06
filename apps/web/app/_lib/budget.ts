/**
 * A per-minute budget for visitor-chosen work (a /resolve lookup of a name other than the stage costs up to ~65 RPC
 * calls on public endpoints). Shared across serverless instances through Upstash when it's configured; otherwise
 * counted per instance.
 */
import type { Upstash } from "@understudy/ens";

export type Budget = { ok: true } | { ok: false; retryAfter: number };

const local = new Map<string, number>();

/** Takes one unit of `bucket` for the current minute; refuses once `perMinute` are taken. */
export async function takeBudget(redis: Upstash | undefined, bucket: string, perMinute: number, nowMs: number = Date.now()): Promise<Budget> {
  const minute = Math.floor(nowMs / 60_000);
  const key = `understudy:budget:${bucket}:${minute}`;
  const retryAfter = 60 - Math.floor((nowMs % 60_000) / 1000);
  let used: number;
  if (redis) {
    const [n] = (await redis.pipeline([
      ["INCR", key],
      ["EXPIRE", key, 120],
    ])) as [number, unknown];
    used = Number(n);
  } else {
    for (const k of local.keys()) if (!k.endsWith(`:${minute}`)) local.delete(k);
    used = (local.get(key) ?? 0) + 1;
    local.set(key, used);
  }
  return used <= perMinute ? { ok: true } : { ok: false, retryAfter };
}
