import { describe, expect, it } from "vitest";
import type { Upstash } from "@understudy/ens";
import { takeBudget } from "../app/_lib/budget";

describe("takeBudget", () => {
  it("counts per bucket per minute in Upstash, with the minute's key expiring", async () => {
    const counts = new Map<string, number>();
    const calls: unknown[][][] = [];
    const redis = {
      command: async () => null,
      pipeline: async (cmds: (string | number)[][]) => {
        calls.push(cmds);
        const k = String(cmds[0]![1]);
        counts.set(k, (counts.get(k) ?? 0) + 1);
        return [counts.get(k), 1];
      },
    } as unknown as Upstash;
    const t = 60_000 * 1000 + 45_000; // 45 s into a minute
    expect(await takeBudget(redis, "resolve:sepolia", 2, t)).toEqual({ ok: true });
    expect(await takeBudget(redis, "resolve:sepolia", 2, t)).toEqual({ ok: true });
    expect(await takeBudget(redis, "resolve:sepolia", 2, t)).toEqual({ ok: false, retryAfter: 15 });
    expect(await takeBudget(redis, "resolve:mainnet", 2, t)).toEqual({ ok: true }); // its own bucket
    expect(await takeBudget(redis, "resolve:sepolia", 2, t + 15_000)).toEqual({ ok: true }); // next minute
    expect(calls[0]).toEqual([
      ["INCR", "understudy:budget:resolve:sepolia:1000"],
      ["EXPIRE", "understudy:budget:resolve:sepolia:1000", 120],
    ]);
  });

  it("falls back to a per-instance count without Upstash", async () => {
    const t = 60_000 * 2000;
    expect(await takeBudget(undefined, "x", 1, t)).toEqual({ ok: true });
    expect(await takeBudget(undefined, "x", 1, t)).toMatchObject({ ok: false });
    expect(await takeBudget(undefined, "x", 1, t + 60_000)).toEqual({ ok: true });
  });
});
