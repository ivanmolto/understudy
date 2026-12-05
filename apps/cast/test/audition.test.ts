import { describe, expect, it } from "vitest";
import { encodeCast, type OnStage, type TakeStageResult } from "@understudy/ens";
import { Understudy, fallbackReason, healthUrl, type AuditionDeps, type Probe, type StageRead } from "../src/audition.js";

const S = "scribe.understudy.eth";
const LEAD = `lead.${S}`;
const U1 = `u1.${S}`;
const U2 = `u2.${S}`;
const CAST = JSON.parse(encodeCast([
  { member: LEAD, priority: 1 },
  { member: U1, priority: 2 },
  { member: U2, priority: 3 },
]));

type World = {
  onStage?: OnStage;
  endpoint: string;
  up: Set<string>;
  writes: { expectedTerm: number; reason: string }[];
  sleeps: number[];
  /** Run during sleep (e.g. another member takes the stage meanwhile). */
  duringSleep?: () => void;
  /** understudy-cast (default: lead, u1, u2). */
  cast?: { member: string; priority: number }[];
  /** What a server's /health says its member is (default: its own member; null = no member in the body). */
  answersAs?: Map<string, string | null>;
};

const urlOf = (m: string) => `https://${m.split(".")[0]}.example/mcp`;

function stage(w: World): StageRead {
  return {
    onStage: { ok: true, value: w.onStage },
    endpoint: { ok: true, url: w.endpoint || undefined },
    cast: { ok: true, value: w.cast ?? CAST },
    blockNumber: 1n,
  };
}

function setup(me: string, over: Partial<AuditionDeps> = {}, world: Partial<World> = {}) {
  const w: World = {
    onStage: { member: LEAD, term: 4, since: 1, reason: "r" },
    endpoint: urlOf(LEAD),
    up: new Set(),
    writes: [],
    sleeps: [],
    ...world,
  };
  const deps: AuditionDeps = {
    me,
    readStage: async () => stage(w),
    probe: async (url): Promise<Probe> => {
      const server = [...w.up].find((m) => healthUrl(urlOf(m)) === url);
      if (!server) return { ok: false, error: "ECONNREFUSED" };
      const as = w.answersAs?.has(server) ? w.answersAs.get(server) : server;
      return as === null ? { ok: true } : { ok: true, member: as };
    },
    takeStage: async (expectedTerm, reason): Promise<TakeStageResult> => {
      w.writes.push({ expectedTerm, reason });
      if (w.onStage?.term !== expectedTerm) return { outcome: "stood-down", why: "term moved", current: w.onStage };
      w.onStage = { member: me, term: expectedTerm + 1, since: 2, reason };
      w.endpoint = urlOf(me);
      return { outcome: "won", hash: "0x1", blockNumber: 2n, wrote: w.onStage, after: w.onStage };
    },
    draftReason: () => new Promise<string>(() => {}), // never ready unless a test says so
    sleep: async (ms) => {
      w.sleeps.push(ms);
      w.duringSleep?.();
    },
    log: () => {},
    failuresToAudition: 3,
    stepMs: 30_000,
    ...over,
  };
  return { u: new Understudy(deps), w };
}

describe("watch", () => {
  it("a healthy lead is never challenged", async () => {
    const { u, w } = setup(U1, {}, { up: new Set([LEAD]) });
    for (let i = 0; i < 5; i++) expect((await u.tick()).state).toBe("healthy");
    expect(w.writes).toEqual([]);
  });

  it("the member on stage doesn't probe itself", async () => {
    let probes = 0;
    const { u } = setup(LEAD, { probe: async () => (probes++, { ok: false, error: "x" }) });
    expect(await u.tick()).toEqual({ state: "on-stage", term: 4 });
    expect(probes).toBe(0);
  });

  it("probes <endpoint>/health", () => {
    expect(healthUrl("http://localhost:8701/mcp")).toBe("http://localhost:8701/health");
    expect(healthUrl("https://u1.example/scribe/mcp")).toBe("https://u1.example/scribe/health");
  });

  it("nobody on stage, or a malformed record: no audition", async () => {
    const { u, w } = setup(U1, {}, { onStage: undefined });
    for (let i = 0; i < 4; i++) expect((await u.tick()).state).toBe("no-stage");
    expect(w.writes).toEqual([]);
  });
});

describe("audition", () => {
  it("first in line takes the stage after exactly 3 failed probes, at once, with term+1", async () => {
    const { u, w } = setup(U1);
    expect((await u.tick()).state).toBe("suspect");
    expect((await u.tick()).state).toBe("suspect");
    expect(w.writes).toEqual([]); // curtain call: 2 failures (e.g. right after boot) never write
    const out = await u.tick();
    expect(out.state).toBe("took-stage");
    expect(w.sleeps).toEqual([]); // place 0: no backoff
    expect(w.writes).toHaveLength(1);
    expect(w.writes[0]!.expectedTerm).toBe(4);
    expect(w.onStage).toMatchObject({ member: U1, term: 5 });
  });

  it("uses the fixed fallback when the LLM's line isn't ready (never waits for it)", async () => {
    const { u, w } = setup(U1);
    for (let i = 0; i < 3; i++) await u.tick();
    expect(w.writes[0]!.reason).toBe(fallbackReason(U1, { member: LEAD, term: 4, since: 1, reason: "r" }, ["ECONNREFUSED", "ECONNREFUSED", "ECONNREFUSED", "ECONNREFUSED"]));
  });

  it("uses the LLM's line when it is ready by write time; a failed draft falls back", async () => {
    const a = setup(U1, { draftReason: async () => "lead went quiet; u1 steps in" });
    for (let i = 0; i < 3; i++) await a.u.tick();
    expect(a.w.writes[0]!.reason).toBe("lead went quiet; u1 steps in");

    const b = setup(U1, { draftReason: async () => Promise.reject(new Error("timeout")) });
    for (let i = 0; i < 3; i++) await b.u.tick();
    expect(b.w.writes[0]!.reason).toContain("missed");
  });

  it("drafts the reason once, from the first failed probe", async () => {
    let drafts = 0;
    const { u } = setup(U1, { draftReason: async () => (drafts++, "x") });
    for (let i = 0; i < 3; i++) await u.tick();
    expect(drafts).toBe(1);
  });

  it("second in line waits one step (≥ 2 blocks) before re-checking", async () => {
    const { u, w } = setup(U2);
    for (let i = 0; i < 3; i++) await u.tick();
    expect(w.sleeps).toEqual([30_000]);
    expect(w.onStage?.member).toBe(U2);
  });

  it("(a) on-stage member and first in line both down → second in line takes over after its step", async () => {
    // Lead on stage, lead and u1 both dead: u1 never writes, so u2's re-check after 30 s still sees term 4.
    const { u, w } = setup(U2, {}, { up: new Set() });
    for (let i = 0; i < 3; i++) await u.tick();
    expect(w.sleeps).toEqual([30_000]);
    expect(w.writes).toHaveLength(1);
    expect(w.onStage).toMatchObject({ member: U2, term: 5 });
  });

  it("stands down when the first in line took the stage during the backoff", async () => {
    const { u, w } = setup(U2);
    w.duringSleep = () => {
      w.onStage = { member: U1, term: 5, since: 3, reason: "u1 took it" };
      w.endpoint = urlOf(U1);
    };
    for (let i = 0; i < 2; i++) await u.tick();
    expect(await u.tick()).toMatchObject({ state: "stood-down", why: expect.stringContaining("term moved to 5") });
    expect(w.writes).toEqual([]);
    expect(u.failureCount).toBe(0);
  });

  it("stands down when the on-stage member answers again at the re-check", async () => {
    const { u, w } = setup(U2);
    w.duringSleep = () => w.up.add(LEAD);
    for (let i = 0; i < 3; i++) await u.tick();
    expect(w.writes).toEqual([]);
  });

  it("a probe that succeeds resets the count", async () => {
    const { u, w } = setup(U1);
    await u.tick();
    await u.tick();
    w.up.add(LEAD);
    await u.tick();
    w.up.clear();
    await u.tick();
    await u.tick();
    expect(w.writes).toEqual([]);
    await u.tick();
    expect(w.writes).toHaveLength(1);
  });

  it("an empty or malformed endpoint while someone is on stage counts as a failure", async () => {
    const { u, w } = setup(U1, {}, { endpoint: "" });
    for (let i = 0; i < 3; i++) await u.tick();
    expect(w.writes).toHaveLength(1);
  });

  it("an answer that names another member, or none, counts as a failure", async () => {
    // e.g. the lead's URL now reaches u2's server, or a host's holding page answers 200
    for (const as of [U2, null]) {
      const { u, w } = setup(U1, {}, { up: new Set([LEAD]), answersAs: new Map([[LEAD, as]]) });
      expect(await u.tick()).toMatchObject({ state: "suspect", failures: 1 });
      await u.tick();
      expect((await u.tick()).state).toBe("took-stage");
      expect(w.writes).toHaveLength(1);
    }
  });

  it("a member answering as itself is healthy", async () => {
    const { u, w } = setup(U1, {}, { up: new Set([LEAD]), answersAs: new Map([[LEAD, LEAD]]) });
    for (let i = 0; i < 4; i++) expect((await u.tick()).state).toBe("healthy");
    expect(w.writes).toEqual([]);
  });

  it("a revoked member (dropped from understudy-cast) is replaced even while its server still answers", async () => {
    // The owner revoked the lead's roles and removed it from the cast; its server (maybe the leaked key's new owner)
    // still answers as the lead. The line is now the remaining cast in priority order: u1 first, u2 after one step.
    const cast = [{ member: U1, priority: 2 }, { member: U2, priority: 3 }];
    const first = setup(U1, {}, { up: new Set([LEAD]), cast });
    const probes: string[] = [];
    const withSpy = setup(U1, { probe: async (url) => (probes.push(url), { ok: true, member: LEAD }) }, { up: new Set([LEAD]), cast });
    for (let i = 0; i < 3; i++) await withSpy.u.tick();
    expect(probes).toEqual([]); // never probed: its answer can't be trusted
    for (let i = 0; i < 3; i++) await first.u.tick();
    expect(first.w.sleeps).toEqual([]);
    expect(first.w.onStage).toMatchObject({ member: U1, term: 5 });
    const second = setup(U2, {}, { up: new Set([LEAD]), cast });
    for (let i = 0; i < 3; i++) await second.u.tick();
    expect(second.w.sleeps).toEqual([30_000]);
  });

  it("a member not in understudy-cast never auditions", async () => {
    const { u, w } = setup(`rogue.${S}`);
    for (let i = 0; i < 4; i++) await u.tick();
    expect(w.writes).toEqual([]);
  });

  it("(b) two writers race: the post-write check decides, the loser stands down", async () => {
    const { u, w } = setup(U1, {
      takeStage: async (expectedTerm, reason) => {
        w.writes.push({ expectedTerm, reason });
        // Our tx mined, then u2's landed later: the record names u2.
        const wrote = { member: U1, term: 5, since: 2, reason };
        w.onStage = { member: U2, term: 5, since: 2, reason: "u2" };
        return { outcome: "lost", hash: "0x1", blockNumber: 2n, wrote, after: w.onStage };
      },
    });
    for (let i = 0; i < 3; i++) await u.tick();
    expect(w.writes).toHaveLength(1);
    // Next tick: u1 is an understudy watching u2 (which is down in this world) — counting starts from zero.
    expect(u.failureCount).toBe(0);
    expect(await u.tick()).toMatchObject({ state: "suspect", member: U2, failures: 1 });
  });

  it("an RPC error in a tick is reported and the next tick carries on", async () => {
    let n = 0;
    const { u } = setup(U1, {}, { up: new Set([LEAD]) });
    const read = (u as unknown as { d: AuditionDeps }).d.readStage;
    (u as unknown as { d: AuditionDeps }).d.readStage = async () => (n++ === 0 ? Promise.reject(new Error("rpc down")) : read());
    expect(await u.tick()).toEqual({ state: "error", error: "rpc down" });
    expect((await u.tick()).state).toBe("healthy");
  });
});
