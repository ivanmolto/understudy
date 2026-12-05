import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { probe } from "../src/chain.js";
import { ConfigError, readConfig } from "../src/config.js";
import { checkPublicUrl, htmlToText, isPublicIp } from "../src/page.js";
import { bearerMatches, createCastServer, type ServerDeps } from "../src/server.js";

const servers: { close(): void }[] = [];
afterEach(() => servers.splice(0).forEach((s) => s.close()));

async function serve(over: Partial<ServerDeps> = {}) {
  const killed: number[] = [];
  const server = createCastServer({
    health: () => ({ ok: true, member: "u1" }),
    mcp: async (b) => ((b as { id?: number }).id === undefined ? undefined : { jsonrpc: "2.0", id: 1, result: {} }),
    killSecret: "s3cret",
    onKill: () => killed.push(1),
    log: () => {},
    ...over,
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push(server);
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, killed };
}

describe("HTTP surface", () => {
  it("/health answers and the probe reads it; a closed port is a failed probe", async () => {
    const { base } = await serve();
    expect(await probe(`${base}/health`, 3000)).toEqual({ ok: true, member: "u1" });
    const freed = createServer();
    await new Promise<void>((r) => freed.listen(0, "127.0.0.1", r));
    const port = (freed.address() as AddressInfo).port;
    await new Promise((r) => freed.close(r));
    expect(await probe(`http://127.0.0.1:${port}/health`, 3000)).toEqual({ ok: false, error: "ECONNREFUSED" });
  });

  it("the probe times out on a member that accepts connections but never answers", async () => {
    const hung = createServer(() => {});
    await new Promise<void>((r) => hung.listen(0, "127.0.0.1", r));
    servers.push({ close: () => { hung.closeAllConnections(); hung.close(); } });
    const t0 = Date.now();
    expect(await probe(`http://127.0.0.1:${(hung.address() as AddressInfo).port}/health`, 1000)).toEqual({ ok: false, error: "timeout after 1s" });
    expect(Date.now() - t0).toBeLessThan(2500);
  });

  it("/mcp: JSON-RPC request → 200, notification → 202, bad JSON → 400, GET → 405", async () => {
    const { base } = await serve();
    const post = (body: string) => fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body });
    expect((await post('{"jsonrpc":"2.0","id":1,"method":"ping"}')).status).toBe(200);
    expect((await post('{"jsonrpc":"2.0","method":"notifications/initialized"}')).status).toBe(202);
    expect((await post("{nope")).status).toBe(400);
    expect((await fetch(`${base}/mcp`)).status).toBe(405);
  });

  it("/kill needs the shared secret, then answers before exiting", async () => {
    const { base, killed } = await serve();
    expect((await fetch(`${base}/kill`, { method: "POST" })).status).toBe(401);
    expect((await fetch(`${base}/kill`, { method: "POST", headers: { authorization: "Bearer wrong" } })).status).toBe(401);
    expect(killed).toEqual([]);
    const ok = await fetch(`${base}/kill`, { method: "POST", headers: { authorization: "Bearer s3cret" } });
    expect(ok.status).toBe(202);
    expect(await ok.json()).toEqual({ killed: true, exitCode: 42 });
    await new Promise((r) => setTimeout(r, 50));
    expect(killed).toEqual([1]);
  });

  it("/kill is disabled without a secret", async () => {
    const { base, killed } = await serve({ killSecret: undefined });
    expect((await fetch(`${base}/kill`, { method: "POST", headers: { authorization: "Bearer " } })).status).toBe(403);
    expect(killed).toEqual([]);
    expect(bearerMatches("Bearer x", undefined)).toBe(false);
  });
});

describe("page fetch guard", () => {
  const dns = (ip: string) => (async () => [{ address: ip, family: 4 }]) as never;
  it("only public https", async () => {
    await expect(checkPublicUrl("http://example.com", dns("93.184.216.34"))).rejects.toThrow("only https");
    await expect(checkPublicUrl("https://u:p@example.com", dns("93.184.216.34"))).rejects.toThrow("credentials");
    await expect(checkPublicUrl("https://internal.test", dns("10.0.0.5"))).rejects.toThrow("non-public");
    await expect(checkPublicUrl("https://127.0.0.1/", dns("1.1.1.1"))).rejects.toThrow("non-public");
    await expect(checkPublicUrl("https://[::1]/", dns("1.1.1.1"))).rejects.toThrow("non-public");
    await expect(checkPublicUrl("https://meta.test", dns("169.254.169.254"))).rejects.toThrow("non-public");
    expect((await checkPublicUrl("https://example.com/a", dns("93.184.216.34"))).hostname).toBe("example.com");
  });
  it("classifies addresses", () => {
    for (const ip of ["10.1.2.3", "172.16.0.1", "192.168.1.1", "100.64.0.1", "0.0.0.0", "::ffff:127.0.0.1", "fd00::1", "fe80::1"]) {
      expect(isPublicIp(ip)).toBe(false);
    }
    for (const ip of ["8.8.8.8", "172.32.0.1", "2606:4700::1111"]) expect(isPublicIp(ip)).toBe(true);
  });
  it("reduces HTML to text", () => {
    expect(htmlToText("<html><head><style>x{}</style><script>bad()</script></head><body><h1>Hi &amp; bye</h1><p>One&#8217;s<br>two</p></body></html>"))
      .toBe("Hi & bye\nOne’s\ntwo");
  });
});

describe("config", () => {
  const base = {
    ENS_NAMESPACE: "understudy",
    CAST_MEMBER: "u1",
    CAST_U1_PRIVATE_KEY: `0x${"11".repeat(32)}`,
  };
  it("derives names and URLs; picks the member's key", () => {
    const c = readConfig({ ...base, PORT: "8702" });
    expect(c.stage).toBe("scribe.understudy.eth");
    expect(c.member).toBe("u1.scribe.understudy.eth");
    expect(c.publicUrl).toBe("http://localhost:8702/mcp");
    expect(c.auditionStepMs).toBe(30_000);
    expect(readConfig({ ...base, CAST_PRIVATE_KEY: `0x${"22".repeat(32)}` }).castKey.address).not.toBe(c.castKey.address);
  });
  it("refuses a step shorter than two Sepolia blocks unless the race test asks for it", () => {
    expect(() => readConfig({ ...base, AUDITION_STEP_SECONDS: "0" })).toThrow(ConfigError);
    expect(readConfig({ ...base, AUDITION_STEP_SECONDS: "0", AUDITION_RACE_TEST: "1" }).auditionStepMs).toBe(0);
  });
  it("refuses a non-https public URL off loopback and a missing key", () => {
    expect(() => readConfig({ ...base, CAST_PUBLIC_URL: "http://u1.example.com/mcp" })).toThrow("https");
    expect(() => readConfig({ ...base, CAST_U1_PRIVATE_KEY: "" })).toThrow("CAST_U1_PRIVATE_KEY");
  });
});

describe("supervisor (bin/run.sh)", () => {
  const RUN = resolve(dirname(fileURLToPath(import.meta.url)), "../bin/run.sh");

  /** A fake member: the first run exits with `first`, later runs log and sleep. */
  function fakeEntry(first: number) {
    const dir = mkdtempSync(join(tmpdir(), "cast-sup-"));
    const entry = join(dir, "fake.mjs");
    writeFileSync(
      entry,
      `import { existsSync, writeFileSync } from "node:fs";
       const mark = ${JSON.stringify(join(dir, "ran"))};
       if (!existsSync(mark)) { writeFileSync(mark, "1"); console.log("first run"); process.exit(${first}); }
       console.log("second run at " + Date.now()); setInterval(() => {}, 1000);`,
    );
    return entry;
  }

  function start(entry: string, delay: string) {
    const child = spawn("bash", [RUN], { env: { ...process.env, CAST_ENTRY: entry, CAST_RESTART_DELAY_SECONDS: delay, CAST_MEMBER: "t" } });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    return { child, out: () => out };
  }

  const until = async (f: () => boolean, ms: number) => {
    const t0 = Date.now();
    while (!f() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 50));
    return f();
  };

  it("exit 42 → waits the delay, restarts; SIGTERM stops it", async () => {
    const { child, out } = start(fakeEntry(42), "2");
    const t0 = Date.now();
    expect(await until(() => out().includes("second run"), 8000)).toBe(true);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1900);
    expect(out()).toContain("restarting in 2s");
    child.kill("SIGTERM");
    const code = await new Promise((r) => child.on("exit", r));
    expect(code).toBe(0);
  }, 15_000);

  it("crashes in a row back off 1 s, 2 s, 4 s …", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cast-sup-"));
    const entry = join(dir, "crash.mjs");
    writeFileSync(entry, `console.log("run"); process.exit(1);`);
    const { child, out } = start(entry, "60");
    expect(await until(() => out().includes("restarting in 4s"), 8000)).toBe(true);
    const lines = out().split("\n").filter((l) => l.includes("restarting in"));
    expect(lines.slice(0, 3).map((l) => l.replace(/.*restarting in /, ""))).toEqual(["1s", "2s", "4s"]);
    child.kill("SIGTERM");
    expect(await new Promise((r) => child.on("exit", r))).toBe(0);
  }, 15_000);

  it("a first crash restarts after 1 s; exit 78 stops the supervisor", async () => {
    const crash = start(fakeEntry(1), "60");
    const t0 = Date.now();
    expect(await until(() => crash.out().includes("second run"), 5000)).toBe(true);
    expect(Date.now() - t0).toBeLessThan(4000);
    crash.child.kill("SIGTERM");
    await new Promise((r) => crash.child.on("exit", r));

    const cfg = start(fakeEntry(78), "60");
    const code = await new Promise((r) => cfg.child.on("exit", r));
    expect(code).toBe(78);
    expect(cfg.out()).not.toContain("second run");
  }, 15_000);
});
