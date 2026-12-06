/**
 * Server-side reads for understudy.show: the stage from ENS (UniversalResolverV2, one block), the takeover timeline from
 * the stage resolver's `TextUpdated` logs, and the Audience call log from Upstash. Each read fails on its own, so one
 * slow RPC never blanks the whole page.
 */
import { unstable_cache } from "next/cache";
import { createPublicClient, http, type PublicClient } from "viem";
import { getBlockNumber } from "viem/actions";
import { sepolia } from "viem/chains";
import {
  CAST_KEY,
  NETWORKS,
  ON_STAGE_KEY,
  endpointKey,
  findDeployBlock,
  findResolver,
  lineUp,
  parseCast,
  parseEndpoint,
  parseOnStage,
  readCallLog,
  readText,
  summarizeCallLog,
  takeoverTimeline,
  upstash,
  type CastEntry,
  type Decoded,
  type Endpoint,
  type OnStage,
  type Upstash,
} from "@understudy/ens";
import { webConfig, type WebConfig } from "./config";
import { memoBy } from "./memo";
import { audienceStats, callRows, endpointView, timelineRows, unreachableLabel, type AudienceStats, type CallRow, type EndpointView, type TimelineRow } from "./views";

export const network = NETWORKS.sepolia;

let clients: { client: PublicClient; logsClient: PublicClient; key: string } | undefined;
export function sepoliaClients(cfg: WebConfig = webConfig()) {
  const key = `${cfg.rpcUrl}|${cfg.logsRpcUrl}`;
  if (clients?.key !== key) {
    clients = {
      key,
      client: createPublicClient({ chain: sepolia, transport: http(cfg.rpcUrl, { timeout: 10_000 }) }) as PublicClient,
      logsClient: createPublicClient({ chain: sepolia, transport: http(cfg.logsRpcUrl, { timeout: 15_000 }) }) as PublicClient,
    };
  }
  return clients;
}

export function redisFor(cfg: WebConfig): Upstash | undefined {
  return cfg.upstash ? upstash(cfg.upstash) : undefined;
}

/** How long the page reuses a stage read or a health probe. Short next to the cast's 10 s probe and 12 s blocks. */
const PAGE_TTL_MS = 5_000;

export type StageRead = {
  blockNumber: string;
  onStage: Decoded<OnStage | undefined> & { raw: string };
  endpoint: Endpoint;
  endpointView: EndpointView;
  cast: Decoded<CastEntry[]>;
  /** Understudies in takeover order (derived the same way the cast derives it). */
  line?: string[];
};

/** The three cast records at one block, the way every member reads them. */
export async function readStageRecords(client: PublicClient, stage: string): Promise<StageRead> {
  const blockNumber = await getBlockNumber(client, { cacheTime: 0 });
  const at = { blockNumber };
  const [onStageRaw, endpointRaw, castRaw] = await Promise.all([
    readText(client, stage, ON_STAGE_KEY, at),
    readText(client, stage, endpointKey("mcp"), at),
    readText(client, stage, CAST_KEY, at),
  ]);
  const onStage = { ...parseOnStage(onStageRaw), raw: onStageRaw };
  const endpoint = parseEndpoint(endpointRaw);
  const cast = parseCast(castRaw);
  return {
    blockNumber: blockNumber.toString(),
    onStage,
    endpoint,
    endpointView: endpointView(endpoint),
    cast,
    line: onStage.ok && cast.ok ? lineUp(cast.value, onStage.value?.member) : undefined,
  };
}

const stageMemo = memoBy(PAGE_TTL_MS, (stage) => readStageRecords(sepoliaClients().client, stage));
/** The page's stage read, shared across visitors for 5 s. "Pull the plug" reads fresh with `readStageRecords`. */
export function readStage(cfg: WebConfig = webConfig()): Promise<StageRead> {
  return stageMemo(cfg.stage);
}

export type Health = { state: "up"; member?: string; ms: number } | { state: "down"; error: string } | { state: "not-probed"; why: string };

const healthMemo = memoBy(PAGE_TTL_MS, (url) => probeHealth({ kind: "public", url }));
/** The page's health probe, one per endpoint per 5 s however many visitors are watching. */
export function readHealth(view: EndpointView): Promise<Health> {
  return view.kind === "public" ? healthMemo(view.url) : probeHealth(view);
}

/** GET <endpoint>/health from the server, 3 s timeout. Loopback and private endpoints are never called. */
export async function probeHealth(view: EndpointView): Promise<Health> {
  if (view.kind === "local") return { state: "not-probed", why: unreachableLabel(view.where) };
  if (view.kind !== "public") return { state: "not-probed", why: "no endpoint to probe" };
  const t = Date.now();
  try {
    const res = await fetch(new URL("health", view.url), { signal: AbortSignal.timeout(3000), cache: "no-store", headers: { accept: "application/json" } });
    if (!res.ok) return { state: "down", error: `HTTP ${res.status}` };
    const j = (await res.json().catch(() => ({}))) as { member?: unknown };
    return { state: "up", member: typeof j.member === "string" ? j.member : undefined, ms: Date.now() - t };
  } catch (e) {
    const err = e as Error & { cause?: { code?: string } };
    return { state: "down", error: err.name === "TimeoutError" ? "no answer in 3 s" : (err.cause?.code ?? err.message) };
  }
}

/**
 * The stage resolver's deploy block, where the timeline scan starts. Found by bisection over archive state (~24 reads),
 * so it is cached across requests and instances, keyed by the resolver address (a new resolver means a new scan).
 */
const deployBlockOf = unstable_cache(
  async (rpcUrl: string, resolver: string) => {
    void rpcUrl; // part of the cache key only
    const { client } = sepoliaClients();
    return (await findDeployBlock(client, resolver as `0x${string}`)).toString();
  },
  ["understudy-stage-resolver-deploy-block"],
  { revalidate: false },
);

const timelineMemo = memoBy(10_000, async (stage) => {
  const cfg = webConfig();
  const { client, logsClient } = sepoliaClients(cfg);
  const resolver = await findResolver(client, stage);
  const fromBlock = BigInt(await deployBlockOf(cfg.rpcUrl, resolver.toLowerCase()));
  return timelineRows(await takeoverTimeline(client, stage, { logsClient, fromBlock }));
});
export function readTimeline(cfg: WebConfig = webConfig()): Promise<TimelineRow[]> {
  return timelineMemo(cfg.stage);
}

export type AudienceRead = { rows: CallRow[]; stats: AudienceStats; skipped: number };

/** Newest `show` calls for the log, and stats over the newest `window` calls. */
export async function readAudience(cfg: WebConfig, show = 30, window = 180): Promise<AudienceRead | undefined> {
  const redis = redisFor(cfg);
  if (!redis) return undefined;
  const { entries, skipped } = await readCallLog(redis, Math.max(show, window));
  return {
    rows: callRows(entries.slice(0, show), cfg.usdcBaseSepolia),
    stats: audienceStats(summarizeCallLog(entries.slice(0, window)), cfg.usdcBaseSepolia),
    skipped,
  };
}

/** Settles a read into `{ ok, value }` / `{ ok: false, error }` so each section renders its own failure. */
export async function settle<T>(p: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  try {
    return { ok: true, value: await p };
  } catch (e) {
    return { ok: false, error: (e as Error).message.split("\n")[0] ?? "error" };
  }
}
