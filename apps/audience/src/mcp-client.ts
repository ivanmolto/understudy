/**
 * MCP client for the cast's stateless Streamable HTTP server (apps/cast/src/mcp.ts): one JSON-RPC message per POST,
 * a JSON answer, no session. Only `tools/call` is needed.
 */

export const MCP_PROTOCOL_VERSION = "2025-11-25";

export type ToolResult = {
  content?: { type: string; text?: string }[];
  structuredContent?: unknown;
  isError?: boolean;
  _meta?: Record<string, unknown>;
};

/** A transport or protocol failure (no tool result came back). */
export class McpCallError extends Error {
  override name = "McpCallError";
}

let nextId = 1;

export async function callTool(
  endpoint: string,
  name: string,
  args: Record<string, string>,
  opts: { meta?: Record<string, unknown>; timeoutMs: number; fetchImpl?: typeof fetch },
): Promise<ToolResult> {
  const id = nextId++;
  let res: Response;
  try {
    res = await (opts.fetchImpl ?? fetch)(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": MCP_PROTOCOL_VERSION,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name, arguments: args, ...(opts.meta ? { _meta: opts.meta } : {}) },
      }),
      signal: AbortSignal.timeout(opts.timeoutMs),
      redirect: "error",
    });
  } catch (e) {
    const err = e as Error & { cause?: { code?: string; message?: string } };
    if (err.name === "TimeoutError") throw new McpCallError(`no answer within ${opts.timeoutMs / 1000}s`);
    throw new McpCallError(err.cause?.code ?? err.cause?.message ?? err.message.split("\n")[0] ?? "fetch failed");
  }
  if (!res.ok) throw new McpCallError(`HTTP ${res.status}`);
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new McpCallError("answer is not JSON");
  }
  if (typeof body !== "object" || body === null) throw new McpCallError("answer is not a JSON-RPC message");
  const msg = body as { id?: unknown; result?: unknown; error?: { message?: unknown } };
  if (msg.id !== id) throw new McpCallError("answer is for another request id");
  if (msg.error) throw new McpCallError(`JSON-RPC error: ${String(msg.error.message ?? "unknown")}`);
  if (typeof msg.result !== "object" || msg.result === null) throw new McpCallError("tools/call returned no result");
  return msg.result as ToolResult;
}

/** The first text block of a tool result (where errors are explained). */
export const resultText = (r: ToolResult) => r.content?.find((c) => c.type === "text")?.text ?? "";
