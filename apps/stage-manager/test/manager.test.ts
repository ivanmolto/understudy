import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { Address, Hex } from "viem";
import { OwnedAccountRefused, bundleToJson, createSerialQueue, makeConsentBundle, type ConsentBundle } from "@understudy/ens";
import { ConfigError, readConfig } from "../src/config.js";
import { StageManager, type ManagerDeps, type PruneResult } from "../src/manager.js";
import { createStageManagerServer } from "../src/server.js";

const STAGE = "scribe.understudy.eth";
const SEPOLIA = 11155111n;
const NOW = BigInt(Math.floor(Date.now() / 1000));
const castKey = privateKeyToAccount(generatePrivateKey());

async function bundle(over: { expiresAt?: bigint; name?: string; key?: typeof castKey } = {}): Promise<ConsentBundle> {
  const hot = privateKeyToAccount(generatePrivateKey());
  return makeConsentBundle(hot, over.key ?? castKey, {
    recordsChainId: SEPOLIA,
    name: over.name ?? STAGE,
    accountChainId: SEPOLIA,
    expiresAt: over.expiresAt ?? NOW + 7200n,
  });
}

function setup(over: Partial<ManagerDeps> = {}) {
  const events: string[] = [];
  const listed = new Set<string>();
  const members = new Set<Address>([castKey.address]);
  let castReads = 0;
  let afterTx = 0;
  let clock = 0;
  let n = 0;
  const deps: ManagerDeps = {
    stage: STAGE,
    recordsChainId: SEPOLIA,
    queue: createSerialQueue(),
    write: async (b) => {
      events.push(`write ${b.account}`);
      await new Promise((r) => setTimeout(r, 5));
      listed.add(b.account);
      events.push(`wrote ${b.account}`);
      return {
        hash: `0x${(++n).toString(16).padStart(64, "0")}` as Hex,
        accounts: [...listed] as Address[],
        endorsedBy: castKey.address,
        feeWei: 1_000_000_000_000n,
      };
    },
    isListed: async (b) => listed.has(b.account),
    prune: async (c): Promise<PruneResult> => {
      events.push(`prune ${c}`);
      await new Promise((r) => setTimeout(r, 5));
      return { kept: [...listed] as Address[], removed: [] };
    },
    pruneChains: async () => [SEPOLIA],
    castKeys: async () => {
      castReads++;
      return [...members];
    },
    afterTx: async () => {
      afterTx++;
    },
    now: () => NOW,
    nowMs: () => clock,
    log: () => {},
    maxWindowSeconds: 7200n,
    minIntervalMs: 60_000,
    maxPending: 10,
    ...over,
  };
  /** A new cast member's key (as if the owner had added it to understudy-cast and granted its role). */
  const member = () => {
    const k = privateKeyToAccount(generatePrivateKey());
    members.add(k.address);
    return k;
  };
  return {
    sm: new StageManager(deps),
    events,
    listed,
    members,
    member,
    castReads: () => castReads,
    afterTxCalls: () => afterTx,
    tick: (ms: number) => (clock += ms),
  };
}

describe("StageManager.submit", () => {
  it("lists a bundle endorsed by a key, once", async () => {
    const { sm, events } = setup();
    const b = await bundle();
    const out = await sm.submit(b);
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ listed: true, account: b.account, endorsedBy: castKey.address });
    expect(events).toEqual([`write ${b.account}`, `wrote ${b.account}`]);
    expect(sm.state.lastWrite?.account).toBe(b.account);
  });

  it("refuses offline, before the queue: expired, too long, or an endorsement that recovers to nothing useful", async () => {
    const { sm, events } = setup();
    expect((await sm.submit({ ...(await bundle()), expiresAt: NOW - 1n })).status).toBe(422);
    expect((await sm.submit(await bundle({ expiresAt: NOW + 7201n }))).status).toBe(422);
    expect((await sm.submit({ ...(await bundle()), endorsement: "0xdeadbeef" })).status).toBe(403);
    expect(events).toEqual([]);
  });

  it("one bundle per endorser per minute; another member isn't held up", async () => {
    const { sm, tick, member } = setup();
    const other = member();
    expect((await sm.submit(await bundle())).status).toBe(200);
    const again = await sm.submit(await bundle());
    expect(again).toMatchObject({ status: 429, body: { retryAfterSeconds: 60 } });
    expect((await sm.submit(await bundle({ key: other }))).status).toBe(200);
    tick(60_000);
    expect((await sm.submit(await bundle())).status).toBe(200);
  });

  it("a retry of a bundle already listed sends no tx", async () => {
    const { sm, events, tick } = setup();
    const b = await bundle();
    await sm.submit(b);
    tick(60_000);
    expect(await sm.submit(b)).toMatchObject({ status: 200, body: { listed: true, already: true } });
    expect(events.filter((e) => e.startsWith("write"))).toHaveLength(1);
  });

  it("maps writeOwnedAccount's refusals by kind, not by message: consent/endorser → 403 (slot freed), records → 502", async () => {
    // A message that the old regex would have taken for an RPC failure, and one it would have taken for a refusal.
    const refused = setup({ write: async () => Promise.reject(new OwnedAccountRefused("endorser", "role read says no")) });
    expect((await refused.sm.submit(await bundle())).status).toBe(403);
    expect((await refused.sm.submit(await bundle())).status).toBe(403); // not 429: a refusal doesn't use the slot
    const consent = setup({ write: async () => Promise.reject(new OwnedAccountRefused("consent", "bad")) });
    expect((await consent.sm.submit(await bundle())).status).toBe(403);
    const records = setup({ write: async () => Promise.reject(new OwnedAccountRefused("records", "accounts[11155111] is malformed")) });
    expect(await records.sm.submit(await bundle())).toMatchObject({ status: 502, body: { error: "accounts[11155111] is malformed" } });
    const rpc = setup({ write: async () => Promise.reject(new Error("HTTP request failed: consent rejected")) });
    expect(await rpc.sm.submit(await bundle())).toMatchObject({ status: 502, body: { error: "HTTP request failed: consent rejected" } });
    expect((await rpc.sm.submit(await bundle())).status).toBe(429); // a transient failure keeps the slot
  });

  it("refuses when too many bundles are waiting", async () => {
    const { sm, member } = setup({ maxPending: 1, write: () => new Promise(() => {}) });
    const other = member();
    void sm.submit(await bundle());
    await new Promise((r) => setTimeout(r, 0));
    expect((await sm.submit(await bundle({ key: other }))).status).toBe(503);
  });

  it("sums the fees of its txs and runs afterTx after each one", async () => {
    const { sm, afterTxCalls, member } = setup();
    const other = member();
    await sm.submit(await bundle());
    await sm.submit(await bundle({ key: other }));
    expect(sm.state.fees).toEqual({ txs: 2, totalEth: "0.000002", lastTxEth: "0.000001" });
    expect(sm.feesWei).toBe(2_000_000_000_000n);
    expect(afterTxCalls()).toBe(2);
  });
});

describe("cast-key pre-filter (a flood of bundles endorsed by random keys)", () => {
  it("refuses a non-cast endorser before the queue, with no RPC per bundle, and never fills the queue", async () => {
    const { sm, events, castReads, tick } = setup({ maxPending: 1 });
    const junk = await Promise.all(Array.from({ length: 50 }, () => bundle({ key: privateKeyToAccount(generatePrivateKey()) })));
    const outs = await Promise.all(junk.map((b) => sm.submit(b)));
    expect(outs.every((o) => o.status === 403 && !o.body.listed && /not a cast member/.test(o.body.error))).toBe(true);
    expect(castReads()).toBe(1); // one shared read for the whole burst
    expect(sm.state.refusedNotCast).toBe(50);
    expect(sm.state.pending).toBe(0);
    expect(events).toEqual([]);
    // A real member still gets in at once, from the cached set.
    tick(5_000);
    expect((await sm.submit(await bundle())).status).toBe(200);
    expect(castReads()).toBe(1);
  });

  it("re-reads on a miss at most every castMissRefreshMs, so a new member gets in fast", async () => {
    const { sm, castReads, tick, members } = setup();
    await sm.refreshCast();
    const newcomer = privateKeyToAccount(generatePrivateKey());
    tick(1_000);
    expect((await sm.submit(await bundle({ key: newcomer }))).status).toBe(403);
    expect(castReads()).toBe(1); // a miss within 15 s of the last read: no RPC
    members.add(newcomer.address);
    tick(15_000);
    expect((await sm.submit(await bundle({ key: newcomer }))).status).toBe(200);
    expect(castReads()).toBe(2);
  });

  it("refreshes a stale set; a revoked member drops out", async () => {
    const { sm, castReads, tick, members } = setup();
    expect((await sm.submit(await bundle())).status).toBe(200);
    members.delete(castKey.address);
    tick(60_000);
    expect((await sm.submit(await bundle())).status).toBe(403);
    expect(castReads()).toBe(2);
  });

  it("an ENS read failure keeps the last good set and isn't retried on every request; never read → 502", async () => {
    let fail = false;
    let reads = 0;
    const { sm, tick } = setup({
      castKeys: async () => {
        reads++;
        if (fail) throw new Error("rpc down");
        return [castKey.address];
      },
    });
    await sm.refreshCast();
    fail = true;
    tick(60_000);
    expect((await sm.submit(await bundle())).status).toBe(200); // stale set kept
    expect(sm.state.cast).toMatchObject({ error: "rpc down", keys: [castKey.address] });
    for (let i = 0; i < 20; i++) await sm.submit(await bundle({ key: privateKeyToAccount(generatePrivateKey()) }));
    expect(reads).toBe(2); // the failed read counts as an attempt: no read storm

    const never = setup({ castKeys: async () => Promise.reject(new Error("rpc down")) });
    expect(await never.sm.submit(await bundle())).toMatchObject({ status: 502, body: { retryAfterSeconds: 30 } });
  });
});

describe("one queue for writes and prunes", () => {
  it("never overlaps a write and a prune", async () => {
    const { sm, events, member } = setup();
    const a = await bundle();
    const b = await bundle({ key: member() });
    await Promise.all([sm.submit(a), sm.prune(), sm.submit(b), sm.prune()]);
    // Each write finishes before the next job starts (the prune may go first: submits check offline before queueing).
    expect(events).toHaveLength(5);
    for (const acct of [a.account, b.account]) expect(events[events.indexOf(`write ${acct}`) + 1]).toBe(`wrote ${acct}`);
    expect(events.filter((e) => e.startsWith("prune"))).toEqual([`prune ${SEPOLIA}`]);
  });

  it("prunes every account chain, and calls while one is pending share it", async () => {
    const { sm, events } = setup({ pruneChains: async () => [SEPOLIA, 84532n] });
    const [x, y] = await Promise.all([sm.prune(), sm.prune()]);
    expect(x).toBe(y);
    expect(events).toEqual([`prune ${SEPOLIA}`, "prune 84532"]);
    expect(sm.state.lastPrune).toMatchObject({ chains: [String(SEPOLIA), "84532"], removed: 0 });
    await sm.prune();
    expect(events).toHaveLength(4);
  });

  it("a prune that sends a tx counts its fee and runs afterTx; one that sends none doesn't", async () => {
    let sent = false;
    const { sm, afterTxCalls } = setup({
      prune: async () => (sent ? { hash: `0x${"ab".repeat(32)}` as Hex, feeWei: 5n * 10n ** 14n, kept: [], removed: [] } : { kept: [], removed: [] }),
    });
    await sm.prune();
    expect(sm.state.fees.txs).toBe(0);
    sent = true;
    await sm.prune();
    expect(sm.state.fees).toMatchObject({ txs: 1, totalEth: "0.0005" });
    expect(afterTxCalls()).toBe(1);
  });

  it("a failed prune is recorded and doesn't block the next write", async () => {
    const { sm, events } = setup({ pruneChains: async () => Promise.reject(new Error("rpc down")) });
    await expect(sm.prune()).rejects.toThrow("rpc down");
    expect(sm.state.lastPrune).toMatchObject({ error: "rpc down" });
    expect((await sm.submit(await bundle())).status).toBe(200);
    expect(events).toHaveLength(2);
  });
});

describe("HTTP", () => {
  const servers: { close(): void }[] = [];
  afterEach(() => servers.splice(0).forEach((s) => s.close()));

  async function serve() {
    const { sm } = setup();
    const server = createStageManagerServer({ stage: STAGE, manager: sm, health: () => ({ ok: true }), log: () => {} });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    servers.push(server);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = (body: unknown) =>
      fetch(`${base}/consent`, { method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
    return { base, post };
  }

  it("POST /consent lists a bundle; the wrong stage, a bad shape or bad JSON is a 400; a flood is a 429", async () => {
    const { post } = await serve();
    const b = bundleToJson(await bundle());
    const ok = await post({ stage: STAGE, bundle: b });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ listed: true, account: b.account });
    expect((await post({ stage: "other.understudy.eth", bundle: b })).status).toBe(400);
    expect((await post({ stage: STAGE, bundle: { ...b, expiresAt: 5 } })).status).toBe(400);
    expect((await post("{nope")).status).toBe(400);
    const flood = await post({ stage: STAGE, bundle: bundleToJson(await bundle()) });
    expect(flood.status).toBe(429);
    expect(flood.headers.get("retry-after")).toBe("60");
  });

  it("caps the body; GET /consent is a 405; /health answers", async () => {
    const { base, post } = await serve();
    expect((await post({ stage: STAGE, pad: "x".repeat(9000) })).status).toBe(413);
    expect((await fetch(`${base}/consent`)).status).toBe(405);
    expect(await (await fetch(`${base}/health`)).json()).toEqual({ ok: true });
  });
});

describe("config", () => {
  const key = `0x${"33".repeat(32)}`;
  it("derives the stage; refuses a missing key and consents longer than 2 h", () => {
    const c = readConfig({ ENS_NAMESPACE: "understudy", STAGE_MANAGER_PRIVATE_KEY: key, PORT: "8701" });
    expect(c.stage).toBe(STAGE);
    expect(c.port).toBe(8700); // never the cast's PORT from the shared .env
    expect(c.maxWindowSeconds).toBe(7200n);
    expect(c.pruneIntervalMs).toBe(300_000);
    expect(() => readConfig({ ENS_NAMESPACE: "understudy" })).toThrow(ConfigError);
    expect(() => readConfig({ ENS_NAMESPACE: "understudy", STAGE_MANAGER_PRIVATE_KEY: key, MAX_CONSENT_MINUTES: "121" })).toThrow(ConfigError);
  });
});
