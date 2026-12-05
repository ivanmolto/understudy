/** HTTP surface of a cast member: GET /health, POST /mcp, POST /kill. */
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { JsonRpcResponse } from "./mcp.js";

export const KILL_EXIT_CODE = 42;
const MAX_BODY = 256 * 1024;

export type ServerDeps = {
  health(): Record<string, unknown>;
  mcp(body: unknown): Promise<JsonRpcResponse | undefined>;
  killSecret: string | undefined;
  /** Called after the /kill answer is flushed. Production: process.exit(42); the supervisor restarts us in 120 s. */
  onKill(): void;
  log(line: string): void;
};

/** Constant-time compare of `Authorization: Bearer <secret>` (hashed first, so lengths never leak). */
export function bearerMatches(header: string | undefined, secret: string | undefined): boolean {
  if (!secret || !header?.startsWith("Bearer ")) return false;
  const h = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(h(header.slice(7)), h(secret));
}

function send(res: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "cache-control": "no-store", ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers });
  res.end(body === undefined ? undefined : JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw Object.assign(new Error("body too large"), { status: 413 });
    chunks.push(c as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw Object.assign(new Error("body is not JSON"), { status: 400 });
  }
}

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "content-type, mcp-protocol-version, authorization",
  "access-control-allow-methods": "GET, POST, OPTIONS",
};

export function createCastServer(d: ServerDeps): Server {
  return createServer(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    try {
      if (req.method === "OPTIONS") return send(res, 204, undefined, CORS);
      if (path === "/health" && req.method === "GET") return send(res, 200, d.health(), CORS);
      if (path === "/mcp") {
        if (req.method !== "POST") return send(res, 405, { error: "POST JSON-RPC to /mcp" }, { allow: "POST", ...CORS });
        const out = await d.mcp(await readJson(req));
        return out === undefined ? send(res, 202, undefined, CORS) : send(res, 200, out, CORS);
      }
      if (path === "/kill" && req.method === "POST") {
        if (!d.killSecret) return send(res, 403, { error: "kill is disabled on this member (no CAST_KILL_SECRET)" });
        if (!bearerMatches(req.headers.authorization, d.killSecret)) return send(res, 401, { error: "bad kill secret" });
        d.log(`💀 /kill accepted from ${req.socket.remoteAddress ?? "?"}: exiting with ${KILL_EXIT_CODE}`);
        res.on("finish", () => d.onKill());
        return send(res, 202, { killed: true, exitCode: KILL_EXIT_CODE });
      }
      return send(res, 404, { error: "not found" });
    } catch (e) {
      const err = e as Error & { status?: number };
      return send(res, err.status ?? 500, { error: err.message });
    }
  });
}
