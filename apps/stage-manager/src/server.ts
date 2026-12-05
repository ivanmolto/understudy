/**
 * HTTP surface of the Stage Manager:
 *   POST /consent  { stage, bundle: ConsentBundleJson }  → the outcome of StageManager.submit (200 once listed on-chain)
 *   GET  /health   who it is, its root roles at boot, queue depth, last write and last prune
 * No auth: what a bundle proves (the hot wallet's ENSIP-28 consent, a cast key's endorsement checked on-chain) is the
 * authorisation. The body is capped and parsed strictly; the stage must be the one this instance manages.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { bundleFromJson } from "@understudy/ens";
import type { StageManager } from "./manager.js";

const MAX_BODY = 8 * 1024;

export type ServerDeps = {
  stage: string;
  manager: Pick<StageManager, "submit">;
  health(): Record<string, unknown>;
  log(line: string): void;
};

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "cache-control": "no-store", "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw Object.assign(new Error(`body over ${MAX_BODY} bytes`), { status: 413 });
    chunks.push(c as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw Object.assign(new Error("body is not JSON"), { status: 400 });
  }
}

export function createStageManagerServer(d: ServerDeps): Server {
  return createServer(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    try {
      if (path === "/health" && req.method === "GET") return send(res, 200, d.health());
      if (path === "/consent") {
        if (req.method !== "POST") return send(res, 405, { error: "POST a consent bundle to /consent" }, { allow: "POST" });
        const body = (await readJson(req)) as { stage?: unknown; bundle?: unknown } | null;
        if (body?.stage !== d.stage) return send(res, 400, { listed: false, error: `this Stage Manager manages ${d.stage} only` });
        const bundle = bundleFromJson(body.bundle);
        if (!bundle.ok) return send(res, 400, { listed: false, error: bundle.reason });
        const out = await d.manager.submit(bundle.value);
        const retry = out.body.listed ? undefined : out.body.retryAfterSeconds;
        return send(res, out.status, out.body, retry === undefined ? {} : { "retry-after": String(retry) });
      }
      return send(res, 404, { error: "not found" });
    } catch (e) {
      const status = (e as { status?: number }).status ?? 500;
      if (status === 500) d.log(`💥 ${req.method} ${path}: ${(e as Error).stack ?? e}`);
      return send(res, status, { error: (e as Error).message });
    }
  });
}
