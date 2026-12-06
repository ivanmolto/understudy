import { describe, expect, it } from "vitest";
import {
  ANSWER_LOG_KEY,
  CALL_LOG_KEY,
  pushKeptAnswer,
  readKeptAnswers,
  UpstashError,
  parseCallLogEntry,
  pushCallLog,
  readCallLog,
  summarizeCallLog,
  upstash,
  type CallLogEntry,
} from "../src/index.js";

const entry = (o: Partial<CallLogEntry> & { at: number }): CallLogEntry => ({
  v: 1,
  stage: "scribe.understudy.eth",
  url: "https://e.com",
  block: "1",
  endpoint: "https://a/mcp",
  onStage: { member: "u1", term: 4 },
  member: "u1",
  signer: "0x1",
  verified: true,
  paid: true,
  payment: { network: "eip155:84532", asset: "0xusdc", payTo: "0xt", amount: "10000", transaction: "0xtx" },
  latencyMs: 1000,
  ok: true,
  ...o,
});

/** A fake Upstash REST server: records requests and answers like Upstash. */
function fakeUpstash(answer: (path: string, body: unknown) => { status?: number; json: unknown }) {
  const seen: { url: string; auth: string | null; body: unknown }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    seen.push({ url, auth: new Headers(init.headers).get("authorization"), body });
    const a = answer(new URL(url).pathname, body);
    return new Response(JSON.stringify(a.json), { status: a.status ?? 200 });
  }) as typeof fetch;
  return { seen, fetchImpl };
}

describe("upstash REST client", () => {
  it("one command and a pipeline, with the bearer token", async () => {
    const f = fakeUpstash((path, body) => (path.endsWith("/pipeline") ? { json: (body as unknown[]).map(() => ({ result: 1 })) } : { json: { result: "PONG" } }));
    const r = upstash({ url: "https://x.upstash.io/", token: "tok" }, f.fetchImpl);
    expect(await r.command(["PING"])).toBe("PONG");
    expect(await r.pipeline([["INCR", "a"], ["INCR", "b"]])).toEqual([1, 1]);
    expect(f.seen.map((s) => s.url)).toEqual(["https://x.upstash.io", "https://x.upstash.io/pipeline"]);
    expect(f.seen[0]!.auth).toBe("Bearer tok");
  });
  it("errors name the problem but never the token", async () => {
    const f = fakeUpstash(() => ({ status: 401, json: { error: "WRONGPASS invalid password" } }));
    const r = upstash({ url: "https://x.upstash.io", token: "s3cret" }, f.fetchImpl);
    const err = await r.command(["PING"]).catch((e: Error) => e);
    expect(err).toBeInstanceOf(UpstashError);
    expect((err as Error).message).toContain("401");
    expect((err as Error).message).not.toContain("s3cret");
    const g = fakeUpstash(() => ({ json: [{ result: 1 }, { error: "ERR wrong type" }] }));
    await expect(upstash({ url: "https://x.upstash.io", token: "t" }, g.fetchImpl).pipeline([["A"], ["B"]])).rejects.toThrow("ERR wrong type");
  });
  it("https only", () => {
    expect(() => upstash({ url: "http://x.upstash.io", token: "t" })).toThrow("https");
  });
});

describe("kept answers", () => {
  const kept = { v: 1 as const, at: 5, member: "u1", signed: { payload: { stage: "s" }, signedBy: "0xabc", sig: "0x01" } } as unknown as Parameters<typeof pushKeptAnswer>[1];
  it("push = LPUSH + LTRIM to the cap; read keeps only well-formed answers, newest first", async () => {
    const f = fakeUpstash((path, body) =>
      path.endsWith("/pipeline") ? { json: (body as unknown[]).map(() => ({ result: "OK" })) } : { json: { result: [JSON.stringify(kept), "{bad", JSON.stringify({ ...kept, v: 2 }), JSON.stringify({ ...kept, signed: { payload: null } })] } },
    );
    const r = upstash({ url: "https://x.upstash.io", token: "t" }, f.fetchImpl);
    await pushKeptAnswer(r, kept, 10);
    expect(f.seen[0]!.body).toEqual([
      ["LPUSH", ANSWER_LOG_KEY, JSON.stringify(kept)],
      ["LTRIM", ANSWER_LOG_KEY, 0, 9],
    ]);
    expect(await readKeptAnswers(r, 4)).toEqual([kept]);
    expect(f.seen[1]!.body).toEqual(["LRANGE", ANSWER_LOG_KEY, 0, 3]);
  });
});

describe("call log", () => {
  it("push = LPUSH + LTRIM to the cap, in one pipeline", async () => {
    const f = fakeUpstash((_, body) => ({ json: (body as unknown[]).map(() => ({ result: "OK" })) }));
    const e = entry({ at: 1 });
    await pushCallLog(upstash({ url: "https://x.upstash.io", token: "t" }, f.fetchImpl), e, 50);
    expect(f.seen[0]!.body).toEqual([
      ["LPUSH", CALL_LOG_KEY, JSON.stringify(e)],
      ["LTRIM", CALL_LOG_KEY, 0, 49],
    ]);
  });
  it("read skips entries that don't parse (never repaired)", async () => {
    const good = JSON.stringify(entry({ at: 2 }));
    const f = fakeUpstash(() => ({ json: { result: [good, "{not json", JSON.stringify({ v: 9 })] } }));
    const r = await readCallLog(upstash({ url: "https://x.upstash.io", token: "t" }, f.fetchImpl), 3);
    expect(r.entries).toHaveLength(1);
    expect(r.skipped).toBe(2);
    expect(f.seen[0]!.body).toEqual(["LRANGE", CALL_LOG_KEY, 0, 2]);
    expect(parseCallLogEntry(42)).toBeUndefined();
  });
  it("summary: success rate, payments, rejected signatures, and the failover with its failed calls", () => {
    const es = [
      entry({ at: 1 }),
      entry({ at: 2 }),
      entry({ at: 3, ok: false, verified: false, paid: false, payment: null, signer: null, member: null, failedAt: "endpoint" }),
      entry({ at: 4, ok: false, verified: false, paid: false, payment: null, signer: null, member: null, failedAt: "endpoint" }),
      entry({ at: 5, onStage: { member: "u2", term: 5 }, member: "u2" }),
      entry({ at: 6, onStage: { member: "u2", term: 5 }, member: "u2" }),
      entry({ at: 7, onStage: { member: "u2", term: 5 }, ok: false, verified: false, signer: "0xrogue", failedAt: "verify" }),
    ];
    const s = summarizeCallLog([...es].reverse()); // newest first, as stored
    expect(s.calls).toBe(7);
    expect(s.ok).toBe(4);
    expect(s.successRate).toBeCloseTo(4 / 7);
    expect(s.rejected).toBe(1);
    expect(s.paid).toBe(5);
    expect(s.amounts).toEqual({ "0xusdc@eip155:84532": 50000n });
    expect(s.failedAt).toEqual({ endpoint: 2, verify: 1 });
    expect(s.members).toEqual({ u1: 2, u2: 2 });
    expect(s.failovers).toEqual([{ at: 5, fromTerm: 4, toTerm: 5, fromMember: "u1", toMember: "u2", failedCalls: 2 }]);
    expect(s.from).toBe(1);
    expect(s.to).toBe(7);
    expect(s.latencyMs).toEqual({ p50: 1000, p95: 1000 });
  });
});
