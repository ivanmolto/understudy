/**
 * ENSIP-25 from the chain alone: find a stage name's ERC-8004 registrations, and check the link in both directions.
 *
 * Discovery. The ENSIP-25 key carries the agentId (`agent-registration[<ERC-7930 registry>][<agentId>]`), so a client
 * that only knows the name can't build it. Every key ever written shows up in the stage resolver's `TextUpdated` logs,
 * so we scan them from the resolver's deploy block (found by binary search on `getCode`, which needs an archive RPC).
 * Log ranges: Alchemy's free tier allows 10 blocks per `eth_getLogs`, publicnode 50,000, so the scan takes a separate
 * `logsClient` and walks in chunks.
 *
 * Two-way check. ENSIP-25's own check is the ENS side: the record is non-empty. We also read the registry side: the
 * agent's ERC-8004 registration file (`tokenURI`) must name this ENS name as its `ENS` service and, if it lists
 * registrations, include this one. Only `data:` URIs are read; an off-chain file is reported as not checked.
 */
import { isAddressEqual, type Address, type Client } from "viem";
import { getBlockNumber, getCode, getContractEvents, readContract } from "viem/actions";
import { erc8004IdentityAbi, permissionedResolverAbi } from "./abi.js";
import { agentRegistrationKey } from "./agent.js";
import { decodeInteropAddress, evmAddress, evmChainId } from "./interop.js";
import type { Network } from "./networks.js";
import { findResolver, type ReadOpts } from "./read.js";

export type AgentRegistrationRef = { chainId: number | bigint; registry: Address; agentId: string };
export type Check = { ok: true } | { ok: false; reason: string };

const KEY_PREFIX = "agent-registration[";

// ---------- keys ----------

/** Parse an ENSIP-25 key back into its registry and agentId. Only canonical eip155 keys are accepted. */
export function parseAgentRegistrationKey(key: string): { ok: true; value: AgentRegistrationRef } | { ok: false; reason: string } {
  const m = /^agent-registration\[(0x[0-9a-fA-F]*)\]\[([^[\]]+)\]$/.exec(key);
  if (!m) return { ok: false, reason: "not an agent-registration[<registry>][<agentId>] key" };
  let chainId: bigint | undefined;
  let registry: Address | undefined;
  try {
    const interop = decodeInteropAddress(m[1] as `0x${string}`);
    chainId = evmChainId(interop);
    registry = evmAddress(interop);
  } catch (e) {
    return { ok: false, reason: `registry is not an ERC-7930 address: ${(e as Error).message}` };
  }
  if (chainId === undefined || registry === undefined) return { ok: false, reason: "registry is not an eip155 contract address" };
  const value = { chainId, registry, agentId: m[2]! };
  if (agentRegistrationKey(chainId, registry, value.agentId) !== key) return { ok: false, reason: "key is not in canonical form" };
  return { ok: true, value };
}

// ---------- history range ----------

/** Smallest n in [lo, hi] with pred(n), given pred is monotone (false…false true…true) and pred(hi) holds. */
export async function firstBlockWhere(lo: bigint, hi: bigint, pred: (n: bigint) => Promise<boolean>): Promise<bigint> {
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    if (await pred(mid)) hi = mid;
    else lo = mid + 1n;
  }
  return hi;
}

/** The block a contract was deployed in (first block with code). Needs historical state (an archive RPC). */
export async function findDeployBlock(client: Client, address: Address, opts: ReadOpts = {}): Promise<bigint> {
  const head = opts.blockNumber ?? (await getBlockNumber(client, { cacheTime: 0 }));
  const hasCode = async (blockNumber: bigint) => ((await getCode(client, { address, blockNumber })) ?? "0x") !== "0x";
  if (!(await hasCode(head))) throw new Error(`${address} has no code at block ${head}`);
  return firstBlockWhere(0n, head, hasCode);
}

/**
 * Fetch logs in windows of at most `maxRange` blocks. With `to = "latest"` the last window asks for "latest" itself,
 * so a load-balanced RPC whose nodes lag each other never sees a range past its own head.
 */
export async function getLogsInChunks<T>(
  fetch: (fromBlock: bigint, toBlock: bigint | "latest") => Promise<T[]>,
  logsClient: Client,
  from: bigint,
  to: bigint | "latest",
  maxRange: bigint,
): Promise<T[]> {
  if (maxRange < 1n) throw new Error("maxRange must be at least 1");
  const end = to === "latest" ? await getBlockNumber(logsClient, { cacheTime: 0 }) : to;
  const out: T[] = [];
  for (let start = from; start <= end; start += maxRange) {
    const stop = start + maxRange - 1n;
    out.push(...(await fetch(start, stop >= end ? to : stop)));
  }
  return out;
}

export type LogScanOpts = {
  /** Client for `eth_getLogs` (default: the records client). Use one with a wide range (publicnode: 50,000). */
  logsClient?: Client;
  /** Start of the scan (default: the stage resolver's deploy block, found by binary search). */
  fromBlock?: bigint;
  /** Most blocks per `eth_getLogs` (default 50,000). */
  maxRange?: bigint;
};

export const DEFAULT_LOG_RANGE = 50_000n;

/** Every `TextUpdated` on the stage's resolver whose key is in `keys` (all keys when omitted), oldest first. */
export async function stageTextLogs(client: Client, name: string, opts: LogScanOpts & { keys?: string[]; toBlock?: bigint }) {
  const resolver = await findResolver(client, name);
  const fromBlock = opts.fromBlock ?? (await findDeployBlock(client, resolver));
  const logsClient = opts.logsClient ?? client;
  const logs = await getLogsInChunks(
    (f, t) =>
      getContractEvents(logsClient, {
        address: resolver,
        abi: permissionedResolverAbi,
        eventName: "TextUpdated",
        args: opts.keys ? { keyHash: opts.keys } : undefined,
        fromBlock: f,
        toBlock: t,
        strict: true,
      }),
    logsClient,
    fromBlock,
    opts.toBlock ?? "latest",
    opts.maxRange ?? DEFAULT_LOG_RANGE,
  );
  return { resolver, fromBlock, logs };
}

/**
 * The ERC-8004 registrations a stage name has ever published, from its resolver's logs: one per distinct
 * `agent-registration[...]` key. Includes keys since cleared (`resolveStage` reads each value and reports it).
 * Keys that don't parse are returned in `skipped` with a reason, never guessed at.
 */
export async function discoverAgentRegistrations(client: Client, name: string, opts: LogScanOpts = {}) {
  const { fromBlock, logs } = await stageTextLogs(client, name, opts);
  const keys = [...new Set(logs.map((l) => l.args.key).filter((k) => k.startsWith(KEY_PREFIX)))];
  const registrations: (AgentRegistrationRef & { key: string })[] = [];
  const skipped: { key: string; reason: string }[] = [];
  for (const key of keys) {
    const p = parseAgentRegistrationKey(key);
    if (p.ok) registrations.push({ ...p.value, key });
    else skipped.push({ key, reason: p.reason });
  }
  return { registrations, skipped, fromBlock };
}

// ---------- registry side ----------

/** Decode a `data:` URI holding JSON (base64 or percent-encoded). */
function decodeJsonDataUri(uri: string): { ok: true; json: unknown } | { ok: false; reason: string } {
  const m = /^data:([^,]*),(.*)$/s.exec(uri);
  if (!m) return { ok: false, reason: "not a data: URI" };
  const params = m[1]!.split(";").map((s) => s.trim().toLowerCase());
  if (params[0] !== "application/json") return { ok: false, reason: `media type ${params[0] || "(none)"}, expected application/json` };
  let text: string;
  try {
    text = params.includes("base64") ? Buffer.from(m[2]!, "base64").toString("utf8") : decodeURIComponent(m[2]!);
  } catch {
    return { ok: false, reason: "data: URI does not decode" };
  }
  try {
    return { ok: true, json: JSON.parse(text) };
  } catch {
    return { ok: false, reason: "registration file is not JSON" };
  }
}

/**
 * The registry side of ENSIP-25, from the registration file alone (pure): it must name `name` as its `ENS` service,
 * and if it lists `registrations`, one of them must be this agentId in this registry (CAIP-10 `eip155:<chain>:<addr>`).
 * `services` is the current ERC-8004 field; older files call it `endpoints`.
 */
export function checkRegistrationFile(uri: string, name: string, ref: AgentRegistrationRef): Check {
  if (!uri.startsWith("data:")) {
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(uri)?.[1] ?? "no scheme";
    return { ok: false, reason: `registration file is off-chain (${scheme}): not checked` };
  }
  const d = decodeJsonDataUri(uri);
  if (!d.ok) return d;
  if (typeof d.json !== "object" || d.json === null || Array.isArray(d.json)) return { ok: false, reason: "registration file is not a JSON object" };
  const file = d.json as Record<string, unknown>;
  const services = file.services ?? file.endpoints;
  if (!Array.isArray(services)) return { ok: false, reason: "registration file has no services list" };
  const namesIt = services.some((s) => {
    const o = (typeof s === "object" && s !== null ? s : {}) as Record<string, unknown>;
    return typeof o.name === "string" && o.name.toLowerCase() === "ens" && typeof o.endpoint === "string" && o.endpoint.toLowerCase() === name.toLowerCase();
  });
  if (!namesIt) return { ok: false, reason: `registration file does not name ${name} as its ENS service` };
  if (file.registrations !== undefined) {
    if (!Array.isArray(file.registrations)) return { ok: false, reason: "registration file's registrations is not a list" };
    const want = `eip155:${BigInt(ref.chainId)}:`;
    const listed = file.registrations.some((r) => {
      const o = (typeof r === "object" && r !== null ? r : {}) as Record<string, unknown>;
      const reg = typeof o.agentRegistry === "string" ? o.agentRegistry : "";
      const addr = reg.toLowerCase().startsWith(want) ? reg.slice(want.length) : "";
      return String(o.agentId) === ref.agentId && /^0x[0-9a-fA-F]{40}$/.test(addr) && isAddressEqual(addr as Address, ref.registry);
    });
    if (!listed) return { ok: false, reason: `registration file does not list agent ${ref.agentId} in ${ref.registry}` };
  }
  return { ok: true };
}

/** Read the agent's registration file from its ERC-8004 registry (same chain as `client` only) and check it. */
export async function checkRegistrySide(
  client: Client,
  network: Network,
  name: string,
  ref: AgentRegistrationRef,
  opts: ReadOpts = {},
): Promise<Check> {
  if (BigInt(ref.chainId) !== BigInt(network.chainId)) {
    return { ok: false, reason: `registry is on chain ${ref.chainId}; only ${network.chainId} is read here: not checked` };
  }
  let uri: string;
  try {
    uri = await readContract(client, {
      address: ref.registry,
      abi: erc8004IdentityAbi,
      functionName: "tokenURI",
      args: [BigInt(ref.agentId)],
      blockNumber: opts.blockNumber,
    });
  } catch {
    return { ok: false, reason: `tokenURI(${ref.agentId}) failed in ${ref.registry}: no such agent?` };
  }
  return checkRegistrationFile(uri, name, ref);
}
