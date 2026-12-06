import { describe, expect, it, vi } from "vitest";
import { parseEndpoint, parseOnStage, type Upstash } from "@understudy/ens";
import { endpointView } from "../app/_lib/views";
import { PLUG_COOLDOWN_KEY, PLUG_LAST_KEY, plugState, pullThePlug, type PlugDeps } from "../app/_lib/plug";

/** In-memory Redis with just SET NX EX / TTL / GET / DEL. */
function fakeRedis(nowS: () => number) {
  const store = new Map<string, { v: string; exp?: number }>();
  const live = (k: string) => {
    const e = store.get(k);
    if (e && e.exp !== undefined && e.exp <= nowS()) store.delete(k);
    return store.get(k);
  };
  const run = (a: readonly (string | number)[]): unknown => {
    const [cmd, k] = [String(a[0]), String(a[1])];
    if (cmd === "SET") {
      if (a.includes("NX") && live(k)) return null;
      const ex = a.indexOf("EX");
      store.set(k, { v: String(a[2]), exp: ex > 0 ? nowS() + Number(a[ex + 1]) : undefined });
      return "OK";
    }
    if (cmd === "TTL") {
      const e = live(k);
      return !e ? -2 : e.exp === undefined ? -1 : e.exp - nowS();
    }
    if (cmd === "GET") return live(k)?.v ?? null;
    if (cmd === "DEL") return store.delete(k) ? 1 : 0;
    throw new Error(`fake redis: ${cmd}`);
  };
  const redis: Upstash = {
    command: async <T>(a: readonly (string | number)[]) => run(a) as T,
    pipeline: async (cmds) => cmds.map(run),
  };
  return { redis, store };
}

const STAGE_URL = "https://u2.example/mcp";
const stage = (url: string, member = "u2.scribe.understudy.eth", term = 6) => ({
  endpointView: endpointView(parseEndpoint(url)),
  onStage: { ...parseOnStage(JSON.stringify({ member, term, since: 1, reason: "x" })), raw: "" },
});

function deps(over: Partial<PlugDeps> = {}, fetchImpl?: typeof fetch) {
  let t = 1_000_000_000;
  const clock = { advance: (s: number) => (t += s * 1000) };
  const { redis, store } = fakeRedis(() => Math.floor(t / 1000));
  const f = vi.fn(fetchImpl ?? (async () => new Response(JSON.stringify({ killed: true, exitCode: 42 }), { status: 202 })));
  const d: PlugDeps = {
    readStage: async () => stage(STAGE_URL),
    redis,
    secret: "s3cret",
    cooldownSeconds: 180,
    fetch: f as unknown as typeof fetch,
    now: () => t,
    ...over,
  };
  return { d, f, store, clock, redis };
}

describe("pullThePlug", () => {
  it("resolves the endpoint, kills it with the secret, and starts the shared cooldown", async () => {
    const { d, f, redis } = deps();
    const r = await pullThePlug(d);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, killed: { member: "u2.scribe.understudy.eth", term: 6, endpoint: STAGE_URL } });
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe("https://u2.example/kill");
    expect((init as RequestInit).method).toBe("POST");
    expect((init as RequestInit).headers).toEqual({ authorization: "Bearer s3cret" });
    const state = await plugState(redis);
    expect(state.retryAfter).toBe(180);
    expect(state.last).toMatchObject({ member: "u2.scribe.understudy.eth", term: 6 });
  });

  it("refuses a second pull inside the cooldown without calling anyone, and allows it after", async () => {
    const { d, f, clock } = deps();
    await pullThePlug(d);
    clock.advance(60);
    const r = await pullThePlug(d);
    expect(r).toMatchObject({ status: 429, body: { ok: false, retryAfter: 120 } });
    expect(f).toHaveBeenCalledTimes(1);
    clock.advance(121);
    expect((await pullThePlug(d)).status).toBe(200);
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("never calls a loopback endpoint and doesn't spend the cooldown on it", async () => {
    const { d, f, store } = deps({ readStage: async () => stage("http://localhost:8703/mcp") });
    const r = await pullThePlug(d);
    expect(r).toMatchObject({ status: 409, body: { ok: false, local: true } });
    expect(f).not.toHaveBeenCalled();
    expect(store.has(PLUG_COOLDOWN_KEY)).toBe(false);
  });

  it("never calls a private address either, and says so", async () => {
    const { d, f, store } = deps({ readStage: async () => stage("https://169.254.169.254/mcp") });
    const r = await pullThePlug(d);
    expect(r).toMatchObject({ status: 409, body: { ok: false, local: true } });
    expect(JSON.stringify(r.body)).toContain("private address");
    expect(f).not.toHaveBeenCalled();
    expect(store.has(PLUG_COOLDOWN_KEY)).toBe(false);
  });

  it("sends the secret only over https, even if a view claims plain http is public (fix 1)", async () => {
    const { d, f, store } = deps({ readStage: async () => ({ ...stage(STAGE_URL), endpointView: { kind: "public", url: "http://u2.example/mcp" } }) });
    const r = await pullThePlug(d);
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).toContain("only sent over https");
    expect(f).not.toHaveBeenCalled();
    expect(store.has(PLUG_COOLDOWN_KEY)).toBe(false);
  });

  it("refuses empty or malformed endpoints", async () => {
    for (const url of ["", "http://evil.example/mcp"]) {
      const { d, f } = deps({ readStage: async () => stage(url) });
      expect((await pullThePlug(d)).status).toBe(409);
      expect(f).not.toHaveBeenCalled();
    }
  });

  it("releases the cooldown when the member refuses the kill or nobody answers", async () => {
    const refused = deps({}, async () => new Response('{"error":"bad kill secret"}', { status: 401 }));
    const r1 = await pullThePlug(refused.d);
    expect(r1.status).toBe(502);
    expect(refused.store.has(PLUG_COOLDOWN_KEY)).toBe(false);

    const down = deps({}, async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    });
    const r2 = await pullThePlug(down.d);
    expect(r2.status).toBe(502);
    expect(JSON.stringify(r2.body)).toContain("ECONNREFUSED");
    expect(down.store.has(PLUG_COOLDOWN_KEY)).toBe(false);
    expect(down.store.has(PLUG_LAST_KEY)).toBe(false);
  });

  it("keeps the cooldown when the kill times out (it may be going down)", async () => {
    const slow = deps({}, async () => {
      throw Object.assign(new Error("timeout"), { name: "TimeoutError" });
    });
    expect((await pullThePlug(slow.d)).status).toBe(504);
    expect(slow.store.has(PLUG_COOLDOWN_KEY)).toBe(true);
  });

  it("is off when the secret or Upstash is missing", async () => {
    expect((await pullThePlug(deps({ secret: undefined }).d)).status).toBe(503);
    expect((await pullThePlug(deps({ redis: undefined }).d)).status).toBe(503);
  });

  it("two presses at once: exactly one kill", async () => {
    const { d, f } = deps();
    const rs = await Promise.all([pullThePlug(d), pullThePlug(d)]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 429]);
    expect(f).toHaveBeenCalledTimes(1);
  });
});
