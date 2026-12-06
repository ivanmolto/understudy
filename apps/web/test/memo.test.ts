import { describe, expect, it, vi } from "vitest";
import { memoBy } from "../app/_lib/memo";

describe("memoBy (fix 3: one read per key per TTL, whatever the number of visitors)", () => {
  it("shares one call between concurrent and back-to-back callers, per key, until the TTL passes", async () => {
    let t = 0;
    const f = vi.fn(async (k: string) => `${k}@${t}`);
    const m = memoBy(5_000, f, () => t);
    expect(await Promise.all([m("a"), m("a"), m("a")])).toEqual(["a@0", "a@0", "a@0"]);
    t = 4_999;
    expect(await m("a")).toBe("a@0");
    expect(await m("b")).toBe("b@4999"); // another key is its own read
    expect(f).toHaveBeenCalledTimes(2);
    t = 5_000;
    expect(await m("a")).toBe("a@5000");
    expect(f).toHaveBeenCalledTimes(3);
  });

  it("never keeps a failure", async () => {
    let n = 0;
    const m = memoBy(5_000, async () => {
      if (n++ === 0) throw new Error("rpc down");
      return "ok";
    }, () => 0);
    await expect(m("a")).rejects.toThrow("rpc down");
    expect(await m("a")).toBe("ok");
  });

  it("holds at most maxKeys keys: expired ones go first, then the oldest", async () => {
    let t = 0;
    const f = vi.fn(async (k: string) => k);
    const m = memoBy(1_000, f, () => t, 2);
    await m("a");
    t = 500;
    await m("b");
    await m("c"); // full: nothing expired yet, so the oldest ("a") goes
    await m("b");
    expect(f).toHaveBeenCalledTimes(3); // "b" still held
    await m("a");
    expect(f).toHaveBeenCalledTimes(4); // "a" was evicted, so it's read again
  });
});
