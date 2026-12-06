import { describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { RESPONSE_KIND, recoverResponseSigner, signResponse, type AgentContext, type SignedResponse } from "@understudy/ens";
import { createMcp, type McpDeps, type ToolResult } from "../src/mcp.js";
import { matchesOffer, type Facilitator, type PaymentPayload, type PaymentRequirements } from "../src/x402.js";

const hot = privateKeyToAccount(generatePrivateKey());
const OFFER: PaymentRequirements = {
  scheme: "exact",
  network: "eip155:84532",
  amount: "10000",
  asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  payTo: "0x4aAF000000000000000000000000000000000B64",
  maxTimeoutSeconds: 60,
  extra: { name: "USDC", version: "2" },
};
const ROLE: AgentContext = {
  version: 1,
  name: "Scribe",
  description: "Briefs a page.",
  prompt: "p",
  promptHash: "0x00",
  tools: [
    { name: "brief", description: "Brief one page.", input: { url: "https URL" }, price: { amount: "10000", decimals: 6, symbol: "USDC" } },
    { name: "translate", description: "Not implemented here.", input: { text: "t" }, price: { amount: "1", decimals: 6, symbol: "USDC" } },
  ],
};
const payment = (over: Partial<PaymentRequirements> = {}): PaymentPayload => ({
  x402Version: 2,
  accepted: { ...OFFER, ...over },
  payload: { signature: "0x", authorization: {} },
});

function setup(over: { facilitator?: Partial<Facilitator>; run?: () => Promise<unknown>; offerOk?: boolean; now?: () => number; notReady?: () => string | undefined } = {}) {
  const calls: string[] = [];
  const facilitator: Facilitator = {
    supported: async () => new Set(["eip155:84532"]),
    verify: async () => (calls.push("verify"), { isValid: true, payer: "0xpayer" }),
    settle: async () => (calls.push("settle"), { success: true, transaction: "0xsettled", network: "eip155:84532", payer: "0xpayer" }),
    ...over.facilitator,
  };
  const deps: McpDeps = {
    serverInfo: { name: "Scribe (u1)", version: "test" },
    role: ROLE,
    impls: { brief: async () => (calls.push("run"), over.run ? over.run() : { brief: { title: "T" } }) },
    offer: async () => (over.offerOk === false ? { ok: false, reason: "payment-preference is malformed" } : { ok: true, value: OFFER }),
    facilitator,
    sign: (tool, args, result, paid) =>
      signResponse(hot, { kind: RESPONSE_KIND, stage: "s", member: "u1", term: 1, onStage: true, tool, args, result, payment: paid, signedAt: 1 }),
    log: () => {},
    settleRetryDelayMs: 0,
    now: over.now,
    notReady: over.notReady,
  };
  const handle = createMcp(deps);
  const call = async (params: Record<string, unknown>) => {
    const r = await handle({ jsonrpc: "2.0", id: 7, method: "tools/call", params });
    return (r as { result: ToolResult }).result;
  };
  return { handle, call, calls };
}

describe("MCP surface", () => {
  it("initialize, tools/list from the role (only implemented tools), notifications get no reply", async () => {
    const { handle } = setup();
    const init = (await handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })) as { result: { protocolVersion: string } };
    expect(init.result.protocolVersion).toBe("2025-06-18");
    const list = (await handle({ jsonrpc: "2.0", id: 2, method: "tools/list" })) as { result: { tools: { name: string; inputSchema: unknown }[] } };
    expect(list.result.tools.map((t) => t.name)).toEqual(["brief"]);
    expect(list.result.tools[0]!.inputSchema).toEqual({
      type: "object",
      properties: { url: { type: "string", description: "https URL" } },
      required: ["url"],
      additionalProperties: false,
    });
    expect(await handle({ jsonrpc: "2.0", method: "notifications/initialized" })).toBeUndefined();
    expect(await handle({ jsonrpc: "2.0", id: 3, method: "nope" })).toMatchObject({ error: { code: -32601 } });
    expect(await handle([1, 2])).toMatchObject({ error: { code: -32600 } });
  });
});

describe("x402 over MCP", () => {
  it("no payment → isError with PaymentRequired in structuredContent and content[0].text", async () => {
    const { call, calls } = setup();
    const r = await call({ name: "brief", arguments: { url: "https://example.com" } });
    expect(r.isError).toBe(true);
    expect(r.structuredContent).toMatchObject({ x402Version: 2, accepts: [OFFER], resource: { url: "mcp://tool/brief" } });
    expect(JSON.parse(r.content[0]!.text)).toEqual(r.structuredContent);
    expect(calls).toEqual([]);
  });

  it("a payment to another payee or for less is refused before the facilitator", async () => {
    const { call, calls } = setup();
    const r1 = await call({ name: "brief", arguments: { url: "https://e.com" }, _meta: { "x402/payment": payment({ payTo: "0x0000000000000000000000000000000000000bad" }) } });
    expect((r1.structuredContent as { error: string }).error).toContain("stage's payee");
    const r2 = await call({ name: "brief", arguments: { url: "https://e.com" }, _meta: { "x402/payment": payment({ amount: "1" }) } });
    expect((r2.structuredContent as { error: string }).error).toContain("amount");
    expect(calls).toEqual([]);
  });

  it("invalid payment → PaymentRequired with the facilitator's reason; tool not run", async () => {
    const { call, calls } = setup({ facilitator: { verify: async () => ({ isValid: false, invalidReason: "insufficient_funds" }) } });
    const r = await call({ name: "brief", arguments: { url: "https://e.com" }, _meta: { "x402/payment": payment() } });
    expect((r.structuredContent as { error: string }).error).toContain("insufficient_funds");
    expect(calls).toEqual([]);
  });

  it("paid call: verify → run → settle → signed answer with the settlement in payload and _meta", async () => {
    const { call, calls } = setup();
    const r = await call({ name: "brief", arguments: { url: "https://e.com" }, _meta: { "x402/payment": payment() } });
    expect(calls).toEqual(["verify", "run", "settle"]);
    expect(r.isError).toBeUndefined();
    const signed = r.structuredContent as SignedResponse;
    expect(signed.payload.payment).toEqual({ transaction: "0xsettled", network: "eip155:84532", payer: "0xpayer" });
    expect(signed.payload.result).toEqual({ brief: { title: "T" } });
    expect(await recoverResponseSigner(JSON.parse(r.content[0]!.text))).toEqual({ ok: true, value: hot.address });
    expect(r._meta?.["x402/payment-response"]).toMatchObject({ success: true, transaction: "0xsettled" });
  });

  it("tool failure after verify → not settled, nobody charged", async () => {
    const { call, calls } = setup({ run: async () => Promise.reject(new Error("page answered HTTP 404")) });
    const r = await call({ name: "brief", arguments: { url: "https://e.com" }, _meta: { "x402/payment": payment() } });
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toContain("nothing was charged");
    expect(calls).toEqual(["verify", "run"]);
  });

  it("settlement failure → only the payment error, never the tool's content", async () => {
    const { call } = setup({ facilitator: { settle: async () => ({ success: false, errorReason: "nonce_used", transaction: "", network: "eip155:84532" }) } });
    const r = await call({ name: "brief", arguments: { url: "https://e.com" }, _meta: { "x402/payment": payment() } });
    expect(r.isError).toBe(true);
    expect((r.structuredContent as { error: string }).error).toContain("Settlement failed: nonce_used");
    expect(JSON.stringify(r)).not.toContain('"title":"T"');
  });

  it("a failed settlement with no tx is retried once; the retry's success answers normally", async () => {
    let n = 0;
    const settle: Facilitator["settle"] = async () =>
      ++n === 1
        ? { success: false, errorReason: "invalid_exact_evm_transaction_failed", transaction: "", network: "eip155:84532" }
        : { success: true, transaction: "0xretried", network: "eip155:84532", payer: "0xpayer" };
    const { call } = setup({ facilitator: { settle } });
    const r = await call({ name: "brief", arguments: { url: "https://e.com" }, _meta: { "x402/payment": payment() } });
    expect(n).toBe(2);
    expect(r.isError).toBeUndefined();
    expect((r.structuredContent as SignedResponse).payload.payment?.transaction).toBe("0xretried");
  });

  it("settle is retried at most once, never when a tx is pending, never past the payment window", async () => {
    const fail = (transaction = "") => ({ success: false, errorReason: "boom", transaction, network: "eip155:84532" });
    let n = 0;
    await setup({ facilitator: { settle: async () => (n++, fail()) } }).call({ name: "brief", arguments: { url: "https://e.com" }, _meta: { "x402/payment": payment() } });
    expect(n).toBe(2);
    n = 0;
    const thrown = await setup({ facilitator: { settle: async () => (n++, Promise.reject(new Error("timeout"))) } }).call({
      name: "brief",
      arguments: { url: "https://e.com" },
      _meta: { "x402/payment": payment() },
    });
    expect(n).toBe(2);
    expect((thrown.structuredContent as { error: string }).error).toContain("Settlement failed: timeout");
    n = 0;
    await setup({ facilitator: { settle: async () => (n++, fail("0xpending")) } }).call({ name: "brief", arguments: { url: "https://e.com" }, _meta: { "x402/payment": payment() } });
    expect(n).toBe(1);
    // The tool ran long: 250 s since verify leaves no room for a 60 s settle inside the 300 s window.
    n = 0;
    let t = 0;
    const slow = setup({ now: () => t, run: async () => ((t = 250_000), { brief: { title: "T" } }), facilitator: { settle: async () => (n++, fail()) } });
    await slow.call({ name: "brief", arguments: { url: "https://e.com" }, _meta: { "x402/payment": payment() } });
    expect(n).toBe(1);
  });

  it("hot wallet not listed yet → refused before the facilitator: nobody is charged for an answer they'd reject", async () => {
    let reason: string | undefined = "hot wallet 0xabc is not listed under ENSIP-28 yet";
    const { call, calls } = setup({ notReady: () => reason });
    const r = await call({ name: "brief", arguments: { url: "https://e.com" }, _meta: { "x402/payment": payment() } });
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toBe("not ready, nothing was charged: hot wallet 0xabc is not listed under ENSIP-28 yet");
    expect(calls).toEqual([]);
    reason = undefined;
    await call({ name: "brief", arguments: { url: "https://e.com" }, _meta: { "x402/payment": payment() } });
    expect(calls).toEqual(["verify", "run", "settle"]);
  });

  it("no usable offer from ENS (malformed payment-preference) → surfaced, no charge", async () => {
    const { call, calls } = setup({ offerOk: false });
    const r = await call({ name: "brief", arguments: { url: "https://e.com" }, _meta: { "x402/payment": payment() } });
    expect(r).toMatchObject({ isError: true });
    expect(r.content[0]!.text).toContain("payment is unavailable: payment-preference is malformed");
    expect(calls).toEqual([]);
  });

  it("arguments are checked against the role's input", async () => {
    const { call } = setup();
    expect((await call({ name: "brief", arguments: {} })).content[0]!.text).toContain("url must be");
    expect((await call({ name: "brief", arguments: { url: "x", extra: "y" } })).content[0]!.text).toContain("unknown argument");
    expect((await call({ name: "translate", arguments: { text: "t" } })).content[0]!.text).toContain("unknown tool");
  });

  it("matchesOffer is case-insensitive on addresses and strict on version", () => {
    expect(matchesOffer(payment({ payTo: OFFER.payTo.toLowerCase() as `0x${string}` }), OFFER)).toBeUndefined();
    expect(matchesOffer({ ...payment(), x402Version: 1 }, OFFER)).toContain("x402Version");
    expect(matchesOffer(payment({ network: "eip155:8453" }), OFFER)).toContain("eip155:8453");
  });
});
