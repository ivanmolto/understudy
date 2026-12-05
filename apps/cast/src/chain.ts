/** ENS effects for the watcher: a cheap stage read (3 records at one block), the probe, and the takeover write. */
import { createPublicClient, createWalletClient, http, type Address, type PublicClient } from "viem";
import { getBlockNumber } from "viem/actions";
import { sepolia } from "viem/chains";
import {
  CAST_KEY,
  ON_STAGE_KEY,
  ROLE,
  endpointKey,
  evmCoinType,
  findResolver,
  keyResource,
  parseCast,
  parseEndpoint,
  parseOnStage,
  readAddr,
  readRoles,
  readText,
  decodeEvmAddrBytes,
  takeStage,
  type Logger,
} from "@understudy/ens";
import type { Probe, StageRead } from "./audition.js";
import type { CastConfig } from "./config.js";

export function clients(cfg: CastConfig) {
  const client = createPublicClient({ chain: sepolia, transport: http(cfg.rpcUrl) }) as PublicClient;
  const signer = createWalletClient({ account: cfg.castKey, chain: sepolia, transport: http(cfg.rpcUrl) });
  return { client, signer };
}

/** on-stage, endpoint and cast at one block (uncached block number: a just-mined write must show). */
export async function readStage(client: PublicClient, stage: string): Promise<StageRead> {
  const blockNumber = await getBlockNumber(client, { cacheTime: 0 });
  const at = { blockNumber };
  const [onStage, endpoint, cast] = await Promise.all([
    readText(client, stage, ON_STAGE_KEY, at),
    readText(client, stage, endpointKey("mcp"), at),
    readText(client, stage, CAST_KEY, at),
  ]);
  return { onStage: parseOnStage(onStage), endpoint: parseEndpoint(endpoint), cast: parseCast(cast), blockNumber };
}

/** GET <endpoint>/health with a hard timeout. Any 2xx is an answer. */
export async function probe(url: string, timeoutMs: number, fetchImpl: typeof fetch = fetch): Promise<Probe> {
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: "application/json" } });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    let member: string | undefined;
    try {
      const j = (await res.json()) as { member?: unknown };
      if (typeof j.member === "string") member = j.member;
    } catch {
      /* a 2xx is an answer even without a JSON body */
    }
    return { ok: true, member };
  } catch (e) {
    const err = e as Error & { cause?: { code?: string; message?: string } };
    if (err.name === "TimeoutError") return { ok: false, error: `timeout after ${timeoutMs / 1000}s` };
    return { ok: false, error: err.cause?.code ?? err.cause?.message ?? err.message.split("\n")[0] ?? "fetch failed" };
  }
}

export function takeover(cfg: CastConfig, client: PublicClient, signer: ReturnType<typeof clients>["signer"], log: Logger) {
  return (expectedTerm: number, reason: string) =>
    takeStage({ client, signer, name: cfg.stage, member: cfg.member, url: cfg.publicUrl, expectedTerm, reason, log });
}

/**
 * Refuse to run as a member the chain doesn't recognise (fail closed, before serving anything):
 * the member name's addr(60) must be this key (the takeover timeline checks senders against it), the member must be
 * in `understudy-cast`, and the key must hold ROLE_SET_TEXT on `understudy-on-stage` on the stage's resolver.
 */
export async function bootChecks(cfg: CastConfig, client: PublicClient, log: Logger): Promise<string[]> {
  const problems: string[] = [];
  const me: Address = cfg.castKey.address;
  const addr = decodeEvmAddrBytes(await readAddr(client, cfg.member, evmCoinType(1)));
  if (!addr) problems.push(`${cfg.member} has no addr(60)`);
  else if (addr.toLowerCase() !== me.toLowerCase()) problems.push(`${cfg.member} addr(60) is ${addr}, not this key ${me}`);

  const cast = parseCast(await readText(client, cfg.stage, CAST_KEY));
  if (!cast.ok) problems.push(`understudy-cast is malformed: ${cast.reason}`);
  else if (!cast.value.some((c) => c.member === cfg.member)) problems.push(`${cfg.member} is not in understudy-cast`);

  const resolver = await findResolver(client, cfg.stage);
  const roles = await readRoles(client, resolver, keyResource(ON_STAGE_KEY), me);
  log(`roles(${ON_STAGE_KEY}, ${me}) = 0x${roles.toString(16)}`);
  if ((roles & ROLE.SET_TEXT) === 0n) problems.push(`${me} holds no ROLE_SET_TEXT on ${ON_STAGE_KEY} (revoked or never granted)`);
  return problems;
}
