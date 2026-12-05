import { describe, expect, it } from "vitest";
import { createSerialQueue } from "../src/index.js";

const tick = () => new Promise((r) => setTimeout(r, 5));

describe("createSerialQueue", () => {
  it("runs jobs one at a time, in order", async () => {
    const q = createSerialQueue();
    const events: string[] = [];
    let running = 0;
    const job = (id: string) => async () => {
      running++;
      expect(running).toBe(1);
      events.push(`start ${id}`);
      await tick();
      events.push(`end ${id}`);
      running--;
      return id;
    };
    const results = await Promise.all([q(job("write")), q(job("prune")), q(job("write2"))]);
    expect(results).toEqual(["write", "prune", "write2"]);
    expect(events).toEqual(["start write", "end write", "start prune", "end prune", "start write2", "end write2"]);
  });

  it("a failed job rejects for its caller and does not block the next", async () => {
    const q = createSerialQueue();
    const failed = q(async () => {
      await tick();
      throw new Error("tx reverted");
    });
    const next = q(async () => "ran");
    await expect(failed).rejects.toThrow("tx reverted");
    await expect(next).resolves.toBe("ran");
  });
});
