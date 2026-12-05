/**
 * The role a stage name performs, stored in its ENSIP-26 `agent-context` text record (briefing: "The script lives in
 * ENS"). Every cast member loads the prompt, tools and prices from here at boot; nothing about the role is baked into
 * the cast code. JSON, Understudy's own schema (ENSIP-26 leaves the content free-form):
 *
 *   { "version": 1, "name", "description", "prompt", "promptHash": keccak256(utf8(prompt)),
 *     "tools": [{ "name", "description", "input": { <param>: <type description> },
 *                 "price": { "amount": "<integer base units>", "decimals", "symbol" } }] }
 *
 * The prompt is stored inline (so the role really lives in ENS); `promptHash` lets a runtime or UI check it against
 * a copy. The price names a symbol and amount only: the asset contract and chain come from `payment-preference`
 * (ENSIP-31) and the payee from `addr(coinType)`, never from here. A malformed record is reported, never repaired.
 */
import { keccak256, toBytes, type Hex } from "viem";
import type { Decoded } from "./accounts.js";

export const AGENT_CONTEXT_VERSION = 1;

export type ToolPrice = {
  /** Integer amount in the asset's base units, as a decimal string (e.g. "10000" = 0.01 USDC). */
  amount: string;
  decimals: number;
  symbol: string;
};

export type AgentTool = {
  name: string;
  description: string;
  /** Parameter name → plain-language type. */
  input: Record<string, string>;
  price: ToolPrice;
};

export type AgentContext = {
  version: typeof AGENT_CONTEXT_VERSION;
  name: string;
  description: string;
  prompt: string;
  promptHash: Hex;
  tools: AgentTool[];
};

export const promptHash = (prompt: string): Hex => keccak256(toBytes(prompt));

const isText = (v: unknown, max = 4096): v is string => typeof v === "string" && v.length > 0 && v.length <= max;
const isToolName = (v: unknown): v is string => typeof v === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(v);

function parsePrice(v: unknown): Decoded<ToolPrice> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return { ok: false, reason: "price is not an object" };
  const { amount, decimals, symbol } = v as Record<string, unknown>;
  if (typeof amount !== "string" || !/^(0|[1-9][0-9]{0,30})$/.test(amount)) {
    return { ok: false, reason: "price.amount must be an integer string in base units" };
  }
  if (typeof decimals !== "number" || !Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
    return { ok: false, reason: "price.decimals must be an integer 0..36" };
  }
  if (!isText(symbol, 16)) return { ok: false, reason: "price.symbol must be a short string" };
  return { ok: true, value: { amount, decimals, symbol } };
}

function parseTool(v: unknown, i: number): Decoded<AgentTool> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return { ok: false, reason: `tool ${i} is not an object` };
  const o = v as Record<string, unknown>;
  if (!isToolName(o.name)) return { ok: false, reason: `tool ${i}: name must match [a-z][a-z0-9_]*` };
  if (!isText(o.description)) return { ok: false, reason: `tool ${i}: description must be a non-empty string` };
  if (typeof o.input !== "object" || o.input === null || Array.isArray(o.input)) {
    return { ok: false, reason: `tool ${i}: input must be an object` };
  }
  const input: Record<string, string> = {};
  for (const [k, t] of Object.entries(o.input)) {
    if (!isToolName(k) || !isText(t, 256)) return { ok: false, reason: `tool ${i}: input.${k} is not a parameter description` };
    input[k] = t;
  }
  const price = parsePrice(o.price);
  if (!price.ok) return { ok: false, reason: `tool ${i}: ${price.reason}` };
  return { ok: true, value: { name: o.name, description: o.description, input, price: price.value } };
}

/** Empty record → `value: undefined` (no role published). */
export function parseAgentContext(raw: string): Decoded<AgentContext | undefined> {
  if (raw === "") return { ok: true, value: undefined };
  let j: unknown;
  try {
    j = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "not JSON" };
  }
  if (typeof j !== "object" || j === null || Array.isArray(j)) return { ok: false, reason: "not a JSON object" };
  const o = j as Record<string, unknown>;
  if (o.version !== AGENT_CONTEXT_VERSION) return { ok: false, reason: `unsupported version ${String(o.version)}` };
  if (!isText(o.name, 64)) return { ok: false, reason: "name must be a non-empty string" };
  if (!isText(o.description, 512)) return { ok: false, reason: "description must be a non-empty string" };
  if (!isText(o.prompt, 8192)) return { ok: false, reason: "prompt must be a non-empty string" };
  if (o.promptHash !== promptHash(o.prompt)) return { ok: false, reason: "promptHash does not match the prompt" };
  if (!Array.isArray(o.tools) || o.tools.length === 0) return { ok: false, reason: "tools must be a non-empty array" };
  const tools: AgentTool[] = [];
  for (const [i, t] of o.tools.entries()) {
    const tool = parseTool(t, i);
    if (!tool.ok) return tool;
    tools.push(tool.value);
  }
  if (new Set(tools.map((t) => t.name)).size !== tools.length) return { ok: false, reason: "duplicate tool name" };
  return {
    ok: true,
    value: { version: AGENT_CONTEXT_VERSION, name: o.name, description: o.description, prompt: o.prompt, promptHash: o.promptHash, tools },
  };
}

/** Canonical JSON for `agent-context`; computes `promptHash` and refuses anything the parser would reject. */
export function encodeAgentContext(ctx: Omit<AgentContext, "version" | "promptHash">): string {
  const full: AgentContext = {
    version: AGENT_CONTEXT_VERSION,
    name: ctx.name,
    description: ctx.description,
    prompt: ctx.prompt,
    promptHash: promptHash(ctx.prompt),
    tools: ctx.tools.map((t) => ({ name: t.name, description: t.description, input: { ...t.input }, price: { ...t.price } })),
  };
  const json = JSON.stringify(full);
  const check = parseAgentContext(json);
  if (!check.ok) throw new Error(`invalid agent-context: ${check.reason}`);
  return json;
}
