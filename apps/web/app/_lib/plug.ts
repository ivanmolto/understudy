/**
 * "Pull the plug": anyone can kill whoever is on stage, once per cooldown (default 3 min, shared by every visitor).
 * The target is never configured: the endpoint is resolved from ENS (`agent-endpoint[mcp]`) on every press, and the
 * kill goes to `<endpoint>/../kill` with the shared secret, exactly like `pnpm --filter @understudy/cast kill`.
 * The killed member exits with code 42; its supervisor brings it back ~120 s later as an understudy.
 *
 * The cooldown lives in Upstash (SET NX EX), so it holds across serverless instances. It is claimed before the kill
 * and released when the kill provably didn't happen (refused, or nobody answered).
 */
import type { Upstash } from "@understudy/ens";
import type { StageRead } from "./chain";

export const PLUG_COOLDOWN_KEY = "understudy:plug:cooldown";
export const PLUG_LAST_KEY = "understudy:plug:last";
const KILL_TIMEOUT_MS = 5000;

export type PlugPull = { at: number; member: string | null; term: number | null; endpoint: string };

export type PlugState = {
  /** Seconds until the next pull is allowed; 0 = now. */
  retryAfter: number;
  last: PlugPull | null;
};

export type PlugResult = {
  status: number;
  body:
    | { ok: true; killed: PlugPull; cooldownSeconds: number }
    | { ok: false; error: string; retryAfter?: number; local?: boolean };
};

export type PlugDeps = {
  /** A fresh read (never the page's cached one): the kill must go to whoever is on stage at the press. */
  readStage(): Promise<Pick<StageRead, "endpointView" | "onStage">>;
  redis: Upstash | undefined;
  secret: string | undefined;
  cooldownSeconds: number;
  fetch: typeof fetch;
  now(): number;
};

function parsePull(raw: unknown): PlugPull | null {
  if (typeof raw !== "string") return null;
  try {
    const j = JSON.parse(raw) as PlugPull;
    return typeof j.at === "number" && typeof j.endpoint === "string" ? j : null;
  } catch {
    return null;
  }
}

export async function plugState(redis: Upstash): Promise<PlugState> {
  const [ttl, last] = await redis.pipeline([
    ["TTL", PLUG_COOLDOWN_KEY],
    ["GET", PLUG_LAST_KEY],
  ]);
  return { retryAfter: typeof ttl === "number" && ttl > 0 ? ttl : 0, last: parsePull(last) };
}

export async function pullThePlug(d: PlugDeps): Promise<PlugResult> {
  if (!d.secret || !d.redis) {
    return { status: 503, body: { ok: false, error: "Pull the plug is not configured on this deployment (kill secret or Upstash missing)." } };
  }

  const stage = await d.readStage();
  const ep = stage.endpointView;
  if (ep.kind === "empty") return { status: 409, body: { ok: false, error: "agent-endpoint[mcp] is empty: nobody is on stage to kill." } };
  if (ep.kind === "malformed") return { status: 409, body: { ok: false, error: `agent-endpoint[mcp] is malformed (${ep.reason}); not calling it.` } };
  if (ep.kind === "local") {
    const what = ep.where === "loopback" ? "a local run" : "a private address";
    return { status: 409, body: { ok: false, local: true, error: `The stage names ${what} (${ep.url}): not reachable from here.` } };
  }
  // The shared kill secret only ever travels over TLS. parseEndpoint already refuses plain http off loopback; this
  // keeps the guarantee here, where the secret is sent, instead of relying on a check made elsewhere.
  if (new URL(ep.url).protocol !== "https:") {
    return { status: 409, body: { ok: false, error: `agent-endpoint[mcp] is not https (${ep.url}); the kill secret is only sent over https.` } };
  }

  const on = stage.onStage.ok ? stage.onStage.value : undefined;
  const pull: PlugPull = { at: d.now(), member: on?.member ?? null, term: on?.term ?? null, endpoint: ep.url };

  // Claim the cooldown first, so two presses at once can't both kill.
  const claimed = await d.redis.command(["SET", PLUG_COOLDOWN_KEY, JSON.stringify(pull), "NX", "EX", d.cooldownSeconds]);
  if (claimed !== "OK") {
    const ttl = await d.redis.command<number>(["TTL", PLUG_COOLDOWN_KEY]);
    const retryAfter = ttl > 0 ? ttl : d.cooldownSeconds;
    return { status: 429, body: { ok: false, retryAfter, error: `Someone pulled the plug recently. Next pull in ${retryAfter} s.` } };
  }
  const release = () => d.redis!.command(["DEL", PLUG_COOLDOWN_KEY]);

  const killUrl = new URL("kill", ep.url).toString();
  let res: Response;
  try {
    res = await d.fetch(killUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${d.secret}` },
      signal: AbortSignal.timeout(KILL_TIMEOUT_MS),
      cache: "no-store",
    });
  } catch (e) {
    const err = e as Error & { cause?: { code?: string } };
    if (err.name === "TimeoutError") {
      // It may be going down anyway: keep the cooldown rather than invite a second kill.
      await d.redis.command(["SET", PLUG_LAST_KEY, JSON.stringify(pull)]);
      return { status: 504, body: { ok: false, retryAfter: d.cooldownSeconds, error: `No answer from ${killUrl} within ${KILL_TIMEOUT_MS / 1000} s; it may already be going down.` } };
    }
    await release();
    return {
      status: 502,
      body: { ok: false, error: `Nobody answered at ${killUrl} (${err.cause?.code ?? err.message}). If it is down, the understudies take over after 3 missed probes.` },
    };
  }

  if (!res.ok) {
    await release();
    const detail = await res.text().catch(() => "");
    return { status: 502, body: { ok: false, error: `The member refused the kill: HTTP ${res.status}${detail ? ` ${detail.slice(0, 200)}` : ""}` } };
  }

  await d.redis.command(["SET", PLUG_LAST_KEY, JSON.stringify(pull)]);
  return { status: 200, body: { ok: true, killed: pull, cooldownSeconds: d.cooldownSeconds } };
}
