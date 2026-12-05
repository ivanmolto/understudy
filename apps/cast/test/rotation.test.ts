import type { AddressInfo } from "node:net";
import { createServer } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { Address } from "viem";
import { bundleFromJson, recoverEndorser, verifyConsent, type ConsentBundle, type ConsentCheck } from "@understudy/ens";
import { readConfig } from "../src/config.js";
import { HotWallet } from "../src/hot-wallet.js";
import { Rotation, StageManagerError, stageManagerClient, walletStanding, type RotationDeps } from "../src/rotation.js";

const STAGE = "scribe.understudy.eth";
const SEPOLIA = 11155111n;
const NOW = 1_800_000_000n;
const castKey = privateKeyToAccount(generatePrivateKey());

/** A fake chain + Stage Manager: what was submitted, what is listed, and whether reads lag. */
function setup(over: Partial<RotationDeps> = {}, world: { lagReads?: number; reject?: Error } = {}) {
  const hot = new HotWallet();
  const submitted: ConsentBundle[] = [];
  const listed = new Map<string, ConsentBundle>();
  const sleeps: number[] = [];
  const logs: string[] = [];
  let lag = world.lagReads ?? 0;
  const deps: RotationDeps = {
    hot,
    castKey,
    stage: STAGE,
    recordsChainId: SEPOLIA,
    accountChainId: SEPOLIA,
    submit: async (b) => {
      if (world.reject) throw world.reject;
      submitted.push(b);
      listed.set(b.account, b);
      return { hash: "0xabc" };
    },
    confirm: async (account: Address): Promise<ConsentCheck & { listed: boolean }> => {
      if (lag-- > 0) return { ok: false, listed: false, reason: "absent" };
      const b = listed.get(account);
      if (!b) return { ok: false, listed: false, reason: "proof record absent or empty" };
      const check = await verifyConsent({ recordsChainId: SEPOLIA, name: STAGE, accountChainId: SEPOLIA, account, proof: b, now: NOW });
      return { ...check, listed: true };
    },
    now: () => NOW,
    sleep: async (ms) => void sleeps.push(ms),
    log: (l) => logs.push(l),
    consentSeconds: 7200n,
    rotateMs: 30 * 60_000,
    backoffMs: [15_000, 30_000],
    confirmAttempts: 3,
    confirmEveryMs: 4_000,
    ...over,
  };
  return { r: new Rotation(deps), hot, submitted, listed, sleeps, logs };
}

describe("rotation", () => {
  it("lists a new wallet (its own consent + the cast key's endorsement, 2 h), then signs with it", async () => {
    const { r, hot, submitted } = setup();
    const before = hot.address;
    const out = await r.rotateOnce();
    expect(out).toMatchObject({ ok: true, expiresAt: NOW + 7200n });
    const b = submitted[0]!;
    expect(b.account).not.toBe(before);
    expect(hot.address).toBe(b.account);
    expect(hot.listedUntil).toBe(NOW + 7200n);
    const params = { recordsChainId: SEPOLIA, name: STAGE, accountChainId: SEPOLIA, account: b.account, expiresAt: b.expiresAt };
    expect((await verifyConsent({ ...params, proof: b, now: NOW })).ok).toBe(true);
    expect(await recoverEndorser(params, b.endorsement)).toEqual({ ok: true, value: castKey.address });
  });

  it("keeps the current wallet when the Stage Manager refuses", async () => {
    const { r, hot } = setup({}, { reject: new StageManagerError("HTTP 403: endorser is not a cast member") });
    const before = hot.address;
    expect(await r.rotateOnce()).toMatchObject({ ok: false, error: expect.stringContaining("403") });
    expect(hot.address).toBe(before);
    expect(hot.listedUntil).toBeUndefined();
  });

  it("never trusts the Stage Manager's word: the wallet must be listed and verify on-chain", async () => {
    const liar = setup({ submit: async () => ({ hash: "0xabc" }) });
    const before = liar.hot.address;
    expect(await liar.r.rotateOnce()).toMatchObject({ ok: false, error: expect.stringContaining("not in the list") });
    expect(liar.hot.address).toBe(before);
    expect(liar.sleeps).toEqual([4_000, 4_000]);
  });

  it("waits for a lagging RPC node before switching", async () => {
    const { r, hot, sleeps } = setup({}, { lagReads: 2 });
    expect((await r.rotateOnce()).ok).toBe(true);
    expect(sleeps).toEqual([4_000, 4_000]);
    expect(hot.listedUntil).toBe(NOW + 7200n);
  });

  it("run(): rotates, then sleeps the period; failures back off, honouring Retry-After", async () => {
    let calls = 0;
    const fails = [new StageManagerError("HTTP 502: rpc", undefined), new StageManagerError("HTTP 429: wait", 45_000)];
    const { r, sleeps } = setup({
      submit: async () => {
        const e = fails[calls++];
        if (e) throw e;
        r.stop();
        throw new StageManagerError("stop");
      },
    });
    await r.run();
    expect(sleeps).toEqual([15_000, 45_000, 30_000]);
  });
});

describe("wallet standing (a Stage Manager outage shows in the member's log before answers start failing)", () => {
  const ROTATE = 30 * 60_000;
  it("escalates from fine, to under one rotation period left, to lapsed", () => {
    expect(walletStanding(undefined, NOW, ROTATE)).toMatch(/^🚨 not listed yet/);
    expect(walletStanding(NOW + 7200n, NOW, ROTATE)).toBe("current wallet valid 7200s more");
    expect(walletStanding(NOW + 1800n, NOW, ROTATE)).toMatch(/1800s more ⚠️ less than one rotation period left/);
    expect(walletStanding(NOW, NOW, ROTATE)).toMatch(/^🚨 the current wallet's consent has lapsed/);
  });

  it("run() logs it on every failed rotation", async () => {
    const { r, logs } = setup({
      submit: async () => {
        r.stop();
        throw new StageManagerError("no answer in 120s");
      },
    });
    await r.run();
    expect(logs[0]).toMatch(/rotation failed \(1 in a row\): Stage Manager: no answer in 120s; 🚨 not listed yet/);
  });
});

describe("Stage Manager client", () => {
  const servers: { close(): void }[] = [];
  afterEach(() => servers.splice(0).forEach((s) => s.close()));

  it("posts {stage, bundle} as JSON; a 200 is the answer; a 429 carries Retry-After", async () => {
    const seen: unknown[] = [];
    let status = 200;
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const c of req) body += c;
      seen.push({ path: req.url, body: JSON.parse(body) });
      res.writeHead(status, { "content-type": "application/json", ...(status === 429 ? { "retry-after": "42" } : {}) });
      res.end(JSON.stringify(status === 200 ? { listed: true, hash: "0x01" } : { listed: false, error: "slow down" }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    servers.push(server);
    const submit = stageManagerClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, STAGE);
    const hot = privateKeyToAccount(generatePrivateKey());
    const { makeConsentBundle } = await import("@understudy/ens");
    const b = await makeConsentBundle(hot, castKey, { recordsChainId: SEPOLIA, name: STAGE, accountChainId: SEPOLIA, expiresAt: BigInt(Math.floor(Date.now() / 1000)) + 600n });
    expect(await submit(b)).toEqual({ hash: "0x01", already: undefined });
    const sent = seen[0] as { path: string; body: { stage: string; bundle: unknown } };
    expect(sent.path).toBe("/consent");
    expect(sent.body.stage).toBe(STAGE);
    expect(bundleFromJson(sent.body.bundle)).toEqual({ ok: true, value: { ...b, accountChainId: SEPOLIA } });
    status = 429;
    await expect(submit(b)).rejects.toMatchObject({ message: "HTTP 429: slow down", retryAfterMs: 42_000 });
  });
});

describe("rotation config", () => {
  const base = { ENS_NAMESPACE: "understudy", CAST_MEMBER: "u1", CAST_U1_PRIVATE_KEY: `0x${"11".repeat(32)}` };
  it("30 min / 2 h by default; refuses > 2 h, a consent shorter than two periods, and a non-https Stage Manager", () => {
    const c = readConfig({ ...base, STAGE_MANAGER_URL: "http://localhost:8700" });
    expect(c.rotateMs).toBe(30 * 60_000);
    expect(c.consentSeconds).toBe(7200n);
    expect(c.stageManagerUrl).toBe("http://localhost:8700/");
    expect(readConfig(base).stageManagerUrl).toBeUndefined();
    expect(() => readConfig({ ...base, HOT_WALLET_CONSENT_MINUTES: "121" })).toThrow("≤ 120");
    expect(() => readConfig({ ...base, HOT_WALLET_ROTATE_MINUTES: "61" })).toThrow("twice");
    expect(() => readConfig({ ...base, STAGE_MANAGER_URL: "http://sm.example.com" })).toThrow("https");
  });
});
