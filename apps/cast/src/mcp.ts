/**
 * A minimal stateless MCP server over Streamable HTTP (JSON responses, no sessions): initialize, ping, tools/list,
 * tools/call. The tools and their prices come from the role in `agent-context`; this runtime implements tool kinds
 * by name (`brief`) and lists only the role's tools it can perform.
 *
 * Paid calls follow x402 v2's MCP transport: no `_meta["x402/payment"]` → a tool result with `isError: true` carrying
 * PaymentRequired; with a payment → match it against the offer, facilitator /verify, run the tool, /settle, then
 * answer with the signed result and `_meta["x402/payment-response"]`. A tool that fails after /verify is not settled
 * (the client is not charged). A failed /settle with no tx is retried once while the payment window allows.
 * Every successful answer is `{payload, signedBy, sig}` by the current hot wallet.
 */
import type { AgentContext, AgentTool, Decoded, ResponsePayment, SignedResponse } from "@understudy/ens";
import {
  PAYMENT_META,
  PAYMENT_RESPONSE_META,
  PAYMENT_WINDOW_SECONDS,
  SETTLE_TIMEOUT_MS,
  X402_VERSION,
  matchesOffer,
  type Facilitator,
  type PaymentPayload,
  type PaymentRequired,
  type PaymentRequirements,
  type SettleResponse,
} from "./x402.js";

export const MCP_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"] as const;

type JsonRpcId = string | number | null;
type JsonRpcRequest = { jsonrpc: "2.0"; id?: JsonRpcId; method: string; params?: Record<string, unknown> };
export type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: JsonRpcId; result: unknown }
  | { jsonrpc: "2.0"; id: JsonRpcId; error: { code: number; message: string } };

export type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: unknown;
  isError?: boolean;
  _meta?: Record<string, unknown>;
};

/** A tool kind this runtime can perform. `run` returns the result object that gets signed. */
export type ToolImpl = (args: Record<string, string>) => Promise<unknown>;

export type McpDeps = {
  serverInfo: { name: string; version: string };
  role: AgentContext;
  impls: Record<string, ToolImpl>;
  offer(tool: AgentTool): Promise<Decoded<PaymentRequirements>>;
  facilitator: Facilitator;
  sign(tool: string, args: Record<string, string>, result: unknown, payment: ResponsePayment | null): Promise<SignedResponse>;
  log(line: string): void;
  /**
   * Why this member can't give a verifiable answer right now (its hot wallet isn't listed under ENSIP-28 yet, or its
   * consent lapsed), or undefined when it can. While set, every tools/call is refused BEFORE payment is verified, so
   * a client is never charged for an answer it would reject.
   */
  notReady?(): string | undefined;
  /** Pause before the one settlement retry (default SETTLE_RETRY_DELAY_MS). */
  settleRetryDelayMs?: number;
  /** Clock for the payment-window budget (default Date.now). */
  now?(): number;
};

/**
 * The public facilitator sometimes reports `invalid_exact_evm_transaction_failed` with no tx hash and moves no money
 * (notes/FAILURES.md, T6). /settle is retried ONCE after this pause. A retry can never charge twice: the EIP-3009
 * nonce is single-use, so if the first attempt did land, the second is refused on-chain.
 */
export const SETTLE_RETRY_DELAY_MS = 2_000;

const text = (s: string) => [{ type: "text" as const, text: s }];
const toolError = (message: string): ToolResult => ({ isError: true, content: text(message) });

export function inputSchema(tool: AgentTool) {
  return {
    type: "object",
    properties: Object.fromEntries(Object.entries(tool.input).map(([k, d]) => [k, { type: "string", description: d }])),
    required: Object.keys(tool.input),
    additionalProperties: false,
  };
}

export function createMcp(d: McpDeps) {
  const tools = d.role.tools.filter((t) => d.impls[t.name]);

  function paymentRequired(tool: AgentTool, offer: PaymentRequirements, error: string): ToolResult {
    const pr: PaymentRequired = {
      x402Version: X402_VERSION,
      error,
      resource: { url: `mcp://tool/${tool.name}`, description: tool.description, mimeType: "application/json" },
      accepts: [offer],
    };
    return { isError: true, structuredContent: pr, content: text(JSON.stringify(pr)) };
  }

  async function callTool(params: Record<string, unknown>): Promise<ToolResult> {
    const name = params.name;
    const tool = tools.find((t) => t.name === name);
    if (!tool) return toolError(`unknown tool ${String(name)}`);
    const rawArgs = (params.arguments ?? {}) as Record<string, unknown>;
    const args: Record<string, string> = {};
    for (const k of Object.keys(tool.input)) {
      if (typeof rawArgs[k] !== "string" || rawArgs[k] === "") return toolError(`argument ${k} must be a non-empty string`);
      args[k] = rawArgs[k];
    }
    for (const k of Object.keys(rawArgs)) if (!(k in tool.input)) return toolError(`unknown argument ${k}`);
    const run = d.impls[tool.name]!;
    const notReady = d.notReady?.();
    if (notReady) return toolError(`not ready, nothing was charged: ${notReady}`);

    if (BigInt(tool.price.amount) === 0n) {
      const signed = await d.sign(tool.name, args, await run(args), null);
      return { content: text(JSON.stringify(signed)), structuredContent: signed };
    }

    const offer = await d.offer(tool);
    if (!offer.ok) {
      d.log(`⚠️ ${tool.name}: cannot take payment: ${offer.reason}`);
      return toolError(`payment is unavailable: ${offer.reason}`);
    }
    const meta = (params._meta ?? {}) as Record<string, unknown>;
    const payment = meta[PAYMENT_META] as PaymentPayload | undefined;
    if (!payment || typeof payment !== "object") return paymentRequired(tool, offer.value, "Payment required to access this resource");
    const mismatch = matchesOffer(payment, offer.value);
    if (mismatch) return paymentRequired(tool, offer.value, `Payment does not match the offer: ${mismatch}`);

    const now = d.now ?? Date.now;
    const startedAt = now();
    const verified = await d.facilitator.verify(payment, offer.value);
    if (!verified.isValid) {
      return paymentRequired(tool, offer.value, `Payment invalid: ${verified.invalidReason ?? "unknown"}${verified.invalidMessage ? ` (${verified.invalidMessage})` : ""}`);
    }

    let result: unknown;
    try {
      result = await run(args);
    } catch (e) {
      d.log(`${tool.name} failed (payment from ${verified.payer ?? "?"} not settled): ${(e as Error).message}`);
      return toolError(`${tool.name} failed, nothing was charged: ${(e as Error).message}`);
    }

    const settle = async (): Promise<SettleResponse> => {
      try {
        return await d.facilitator.settle(payment, offer.value);
      } catch (e) {
        return { success: false, errorReason: (e as Error).message, transaction: "", network: offer.value.network };
      }
    };
    let settled = await settle();
    if (!settled.success && !settled.transaction) {
      // No tx was reported, so nothing is pending: retry once, but only while the client's authorization window
      // still covers a whole second attempt (test/budget.test.ts keeps the first one inside it).
      const delay = d.settleRetryDelayMs ?? SETTLE_RETRY_DELAY_MS;
      const room = PAYMENT_WINDOW_SECONDS * 1000 - (now() - startedAt) - delay - SETTLE_TIMEOUT_MS;
      if (room > 0) {
        d.log(`⚠️ settlement failed for ${tool.name} (${settled.errorReason ?? "unknown"}); retrying once in ${delay / 1000}s`);
        await new Promise((r) => setTimeout(r, delay));
        settled = await settle();
        if (settled.success) d.log(`settlement retry for ${tool.name} succeeded`);
      } else {
        d.log(`⚠️ settlement failed for ${tool.name} (${settled.errorReason ?? "unknown"}); no time left in the payment window to retry`);
      }
    }
    if (!settled.success) {
      d.log(`⚠️ settlement failed for ${tool.name}: ${settled.errorReason ?? "unknown"}`);
      // Spec: after a failed settlement, return only the payment error, never the tool's content.
      return paymentRequired(tool, offer.value, `Settlement failed: ${settled.errorReason ?? "unknown"}`);
    }
    const paid: ResponsePayment = { transaction: settled.transaction, network: settled.network, payer: settled.payer ?? verified.payer ?? "" };
    d.log(`💸 ${tool.name} paid by ${paid.payer} → ${offer.value.payTo} on ${paid.network}: ${paid.transaction}`);
    const signed = await d.sign(tool.name, args, result, paid);
    return { content: text(JSON.stringify(signed)), structuredContent: signed, _meta: { [PAYMENT_RESPONSE_META]: settled } };
  }

  async function dispatch(req: JsonRpcRequest): Promise<unknown> {
    switch (req.method) {
      case "initialize": {
        const asked = req.params?.protocolVersion;
        const protocolVersion = MCP_PROTOCOL_VERSIONS.find((v) => v === asked) ?? MCP_PROTOCOL_VERSIONS[0];
        return {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: d.serverInfo,
          instructions: d.role.description,
        };
      }
      case "ping":
        return {};
      case "tools/list":
        return {
          tools: tools.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: inputSchema(t),
            _meta: { price: t.price },
          })),
        };
      case "tools/call":
        return callTool(req.params ?? {});
      default:
        throw Object.assign(new Error(`method not found: ${req.method}`), { code: -32601 });
    }
  }

  /** One JSON-RPC message in; a response, or undefined for a notification (HTTP 202). */
  return async function handle(body: unknown): Promise<JsonRpcResponse | undefined> {
    if (typeof body !== "object" || body === null || Array.isArray(body) || (body as { jsonrpc?: unknown }).jsonrpc !== "2.0") {
      return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request (one JSON-RPC 2.0 message per POST)" } };
    }
    const req = body as JsonRpcRequest;
    if (typeof req.method !== "string") return { jsonrpc: "2.0", id: req.id ?? null, error: { code: -32600, message: "missing method" } };
    if (req.id === undefined) return undefined; // notification (e.g. notifications/initialized)
    try {
      return { jsonrpc: "2.0", id: req.id, result: await dispatch(req) };
    } catch (e) {
      const err = e as Error & { code?: number };
      d.log(`⚠️ ${req.method} failed: ${err.message}`);
      return { jsonrpc: "2.0", id: req.id, error: { code: err.code ?? -32603, message: err.message } };
    }
  };
}
