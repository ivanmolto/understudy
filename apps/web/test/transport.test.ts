import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createPublicClient, HttpRequestError } from "viem";
import { getBlockNumber } from "viem/actions";
import { sepolia } from "viem/chains";
import { readErrorText } from "../app/_lib/errors";
import { recordsTransport } from "../app/_lib/transport";

type Reply = { status: number; body: unknown };
const servers: Server[] = [];

/** A local JSON-RPC stub that answers every request with `reply` and counts the hits. */
async function stub(reply: Reply): Promise<{ url: string; hits: () => number }> {
  let hits = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      hits++;
      res.writeHead(reply.status, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.body));
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v2/secret-key`, hits: () => hits };
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});

const ok = (result: string): Reply => ({ status: 200, body: { jsonrpc: "2.0", id: 0, result } });

describe("recordsTransport", () => {
  it("answers from the second RPC when the first keeps returning HTTP errors", async () => {
    const down = await stub({ status: 503, body: "busy" });
    const up = await stub(ok("0x2a"));
    const client = createPublicClient({ chain: sepolia, transport: recordsTransport(down.url, up.url) });
    expect(await getBlockNumber(client, { cacheTime: 0 })).toBe(42n);
    expect(down.hits()).toBe(2); // one try plus one quick retry
    expect(up.hits()).toBe(1);
  });

  it("never asks the second RPC when the first answers", async () => {
    const first = await stub(ok("0x1"));
    const second = await stub(ok("0x2"));
    const client = createPublicClient({ chain: sepolia, transport: recordsTransport(first.url, second.url) });
    expect(await getBlockNumber(client, { cacheTime: 0 })).toBe(1n);
    expect(second.hits()).toBe(0);
  });

  it("throws a revert from the first RPC without retrying it on the second", async () => {
    const reverts = await stub({ status: 200, body: { jsonrpc: "2.0", id: 0, error: { code: 3, message: "execution reverted", data: "0x" } } });
    const second = await stub(ok("0x"));
    const client = createPublicClient({ chain: sepolia, transport: recordsTransport(reverts.url, second.url) });
    await expect(client.call({ to: "0x0000000000000000000000000000000000000001", data: "0x" })).rejects.toThrow(/revert/i);
    expect(second.hits()).toBe(0);
  });

  it("uses one RPC alone when no second one is set, or it is the same URL", async () => {
    const only = await stub(ok("0x7"));
    for (const backup of [undefined, only.url]) {
      const client = createPublicClient({ chain: sepolia, transport: recordsTransport(only.url, backup) });
      expect(await getBlockNumber(client, { cacheTime: 0 })).toBe(7n);
    }
  });
});

describe("readErrorText", () => {
  it("adds the HTTP status and host, never the URL's path (it can hold an API key)", async () => {
    const a = await stub({ status: 429, body: "slow down" });
    const b = await stub({ status: 503, body: "busy" });
    const client = createPublicClient({ chain: sepolia, transport: recordsTransport(a.url, b.url) });
    const e = await getBlockNumber(client, { cacheTime: 0 }).catch((x: unknown) => x);
    const text = readErrorText(e);
    expect(text).toMatch(/^HTTP request failed\. \(HTTP 503 from 127\.0\.0\.1:\d+\)$/);
    expect(text).not.toContain("secret-key");
  });

  it("names the network error code when there is no HTTP status", () => {
    const cause = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) });
    const e = new HttpRequestError({ url: "https://rpc.example/v2/secret-key", cause });
    expect(readErrorText(e)).toBe("HTTP request failed. (UND_ERR_SOCKET from rpc.example)");
  });

  it("keeps the first line of other errors and hides any URL in it", () => {
    expect(readErrorText(new Error("boom at https://rpc.example/v2/secret-key\nmore"))).toBe("boom at <url>");
    expect(readErrorText("plain")).toBe("plain");
  });
});
