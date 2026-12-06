/**
 * Server-side reads behind /cast, /pay and /resolve. All from the chain (UniversalResolverV2, the stage resolver's
 * roles and logs, the payment chain's token) plus, for attribution only, the Audience's call log. Nothing here is
 * configured except where to look: the RPCs, the stage name, and the asset the Audience pays in (to show which
 * `payment-preference` entry a sender picks).
 */
import { createPublicClient, erc20Abi, getAddress, http, isAddressEqual, type Address, type PublicClient } from "viem";
import { getCode, readContract } from "viem/actions";
import { baseSepolia } from "viem/chains";
import { normalize } from "viem/ens";
import {
  CALL_LOG_DEFAULT_MAX,
  CAST_KEYS,
  ROLE,
  ROOT_RESOURCE,
  decodeEvmAddrBytes,
  discoverAgentRegistrations,
  findResolver,
  keyResource,
  ownedAccountsTimeline,
  readAddr,
  readRoles,
  resolveStage,
  type AgentRegistrationRef,
  type OwnedAccountsEntry,
  type StageView,
} from "@understudy/ens";
import { clientsFor, deployBlockOf, readCallLogShared, redisFor, stageFor } from "./chain";
import { webConfig, type NetKey } from "./config";
import { takeBudget } from "./budget";
import { explainNameError } from "./records-view";
import { memoBy } from "./memo";

/** Discovery scans at most this many blocks of a resolver's logs (40 × 50,000 on publicnode). Older resolvers are skipped. */
const MAX_DISCOVERY_BLOCKS = 2_000_000n;

/** /cast and /pay read the whole capped log (CALL_LOG_DEFAULT_MAX), through the same shared read. */
const LEDGER_CALLS = CALL_LOG_DEFAULT_MAX;

export type Discovery =
  | { ok: true; fromBlock: bigint; skipped: { key: string; reason: string }[] }
  | { ok: false; reason: string };

export type NameRead = { view: StageView; discovery: Discovery };

/** Fresh /resolve lookups of names other than the stage, per network per minute, across instances. */
export const RESOLVE_LOOKUPS_PER_MINUTE = 20;

/**
 * `resolveStage` for any name, with its ENSIP-25 registrations discovered from its resolver's logs first (the key
 * carries the agentId, so a client that only knows the name has to find it). Discovery failing doesn't fail the read.
 * A name other than the stage spends the lookup budget, and its resolver's age is checked with one read before the
 * deploy-block bisection, so an old resolver costs 3 reads instead of ~24 plus 40 log windows.
 */
async function readName(net: NetKey, name: string): Promise<NameRead> {
  const { client, logsClient } = clientsFor(net);
  if (name !== stageFor(webConfig(), net)) {
    const b = await takeBudget(redisFor(webConfig()), `resolve:${net}`, RESOLVE_LOOKUPS_PER_MINUTE);
    if (!b.ok) throw new Error(`Busy: ${RESOLVE_LOOKUPS_PER_MINUTE} names were looked up in the last minute. Try again in ${b.retryAfter} s.`);
  }
  let registrations: AgentRegistrationRef[] = [];
  let discovery: Discovery;
  try {
    const resolver = await findResolver(client, name);
    const head = await client.getBlockNumber({ cacheTime: 0 });
    const oldest = head > MAX_DISCOVERY_BLOCKS ? head - MAX_DISCOVERY_BLOCKS : 0n;
    const tooOld = oldest > 0n && ((await getCode(client, { address: resolver, blockNumber: oldest })) ?? "0x") !== "0x";
    if (tooOld) {
      discovery = { ok: false, reason: `the resolver ${resolver} is older than ${MAX_DISCOVERY_BLOCKS} blocks, the most this page scans` };
    } else {
      const fromBlock = await deployBlockOf(net, resolver);
      const found = await discoverAgentRegistrations(client, name, { logsClient, fromBlock });
      registrations = found.registrations;
      discovery = { ok: true, fromBlock, skipped: found.skipped };
    }
  } catch (e) {
    discovery = { ok: false, reason: (e as Error).message.split("\n")[0] ?? "error" };
  }
  const view = await resolveStage(client, name, { agentRegistrations: registrations });
  return { view, discovery };
}

const nameMemo = memoBy(10_000, (k) => {
  const i = k.indexOf("|");
  return readName(k.slice(0, i) === "mainnet" ? "mainnet" : "sepolia", k.slice(i + 1));
});

export function readNameView(net: NetKey, name: string): Promise<NameRead> {
  return nameMemo(`${net}|${name}`);
}

export function readStageView(net: NetKey): Promise<NameRead> {
  return readNameView(net, stageFor(webConfig(), net));
}

/** ENS-normalized name from a visitor's input, or why it isn't one. */
export function normalizeInput(raw: string | string[] | undefined): { ok: true; name: string } | { ok: false; reason: string } | undefined {
  const v = (Array.isArray(raw) ? raw[0] : raw)?.trim();
  if (!v) return undefined;
  if (v.length > 255) return { ok: false, reason: "name is too long" };
  try {
    const name = normalize(v);
    if (!name.includes(".")) return { ok: false, reason: "give a full name, e.g. scribe.understudy.eth" };
    return { ok: true, name };
  } catch (e) {
    return { ok: false, reason: explainNameError((e as Error).message) };
  }
}

// ---------- /cast ----------

export type KeyRoles = { key: string; bitmap: bigint };

export type MemberRow = {
  member: string;
  priority: number;
  /** addr(60) of the member name: its cast key. */
  castKey?: Address;
  castKeyError?: string;
  /** Roles of the cast key on the stage resolver: each cast record, then root. */
  roles: KeyRoles[];
  rolesError?: string;
};

export type WriterRow = { address: Address; writes: number; rootBitmap?: bigint; error?: string };

export type CastRead = {
  view: StageView;
  members: MemberRow[];
  /** Every write to accounts[<chainId>] (rotations and prunes), oldest first, per account chain. */
  history: { chainId: bigint; entries: OwnedAccountsEntry[] }[];
  historyError?: string;
  /** Who wrote the owned-accounts records, with their root roles read on-chain (the Stage Manager holds ROLE_SET_DATA). */
  writers: WriterRow[];
};

async function readCast(net: NetKey): Promise<CastRead> {
  const { client, logsClient } = clientsFor(net);
  const stage = stageFor(webConfig(), net);
  const { view } = await readStageView(net);
  const at = { blockNumber: view.blockNumber };
  const resources = [...CAST_KEYS.map((k) => ({ key: k as string, resource: keyResource(k) })), { key: "root", resource: ROOT_RESOURCE }];
  const rolesOf = (account: Address) =>
    Promise.all(resources.map(async (r) => ({ key: r.key, bitmap: await readRoles(client, view.resolver, r.resource, account, at) })));

  const members = await Promise.all(
    (view.cast.ok ? view.cast.value : []).map(async ({ member, priority }): Promise<MemberRow> => {
      let castKey: Address | undefined;
      try {
        castKey = decodeEvmAddrBytes(await readAddr(client, member, 60n, at));
      } catch (e) {
        return { member, priority, roles: [], castKeyError: (e as Error).message.split("\n")[0] };
      }
      if (!castKey) return { member, priority, roles: [], castKeyError: "no addr" };
      try {
        return { member, priority, castKey, roles: await rolesOf(castKey) };
      } catch (e) {
        return { member, priority, castKey, roles: [], rolesError: (e as Error).message.split("\n")[0] };
      }
    }),
  );

  let history: CastRead["history"] = [];
  let historyError: string | undefined;
  try {
    const fromBlock = await deployBlockOf(net, view.resolver);
    history = await Promise.all(
      view.ownedAccounts.map(async (c) => ({
        chainId: c.chainId,
        entries: await ownedAccountsTimeline(client, stage, { accountChainId: c.chainId, logsClient, fromBlock }),
      })),
    );
  } catch (e) {
    historyError = (e as Error).message.split("\n")[0];
  }

  const counts = new Map<Address, number>();
  for (const h of history) for (const e of h.entries) counts.set(e.sender, (counts.get(e.sender) ?? 0) + 1);
  const writers = await Promise.all(
    [...counts].map(async ([address, writes]): Promise<WriterRow> => {
      try {
        return { address, writes, rootBitmap: await readRoles(client, view.resolver, ROOT_RESOURCE, address, at) };
      } catch (e) {
        return { address, writes, error: (e as Error).message.split("\n")[0] };
      }
    }),
  );
  return { view, members, history, historyError, writers };
}

const castMemo = memoBy(15_000, (net) => readCast(net === "mainnet" ? "mainnet" : "sepolia"));
export const readCastView = (net: NetKey) => castMemo(net);

/**
 * Which member each hot wallet signed for, from the Audience log: only answers whose member was PROVEN from ENS (the
 * cast key's endorsement of the wallet is that member's addr). ENSIP-28 alone doesn't say whose a wallet is.
 */
export async function readSignerMembers(): Promise<Map<string, { member: string; at: number }>> {
  const out = new Map<string, { member: string; at: number }>();
  if (!redisFor(webConfig())) return out;
  const { entries } = await readCallLogShared(LEDGER_CALLS);
  for (const e of entries) {
    if (!e.signer || !e.member) continue;
    const k = e.signer.toLowerCase();
    if (!out.has(k)) out.set(k, { member: e.member, at: e.at });
  }
  return out;
}

export const hasRole = (bitmap: bigint, role: bigint) => (bitmap & role) !== 0n;
export { ROLE };

// ---------- /pay ----------

export type LedgerRow = { at: number; member: string | null; amount: string; asset: string; network: string; payTo: string; tx: string; confirmed: boolean };

/** Paid calls from the Audience log, newest first (only those with a settlement the member reported). */
export async function readLedger(): Promise<{ rows: LedgerRow[]; calls: number } | undefined> {
  if (!redisFor(webConfig())) return undefined;
  const { entries } = await readCallLogShared(LEDGER_CALLS);
  const rows = entries
    .filter((e) => e.payment)
    .map((e) => ({
      at: e.at,
      member: e.member ?? null,
      amount: e.payment!.amount,
      asset: e.payment!.asset,
      network: e.payment!.network,
      payTo: e.payment!.payTo,
      tx: e.payment!.transaction,
      confirmed: e.paid,
    }));
  return { rows, calls: entries.length };
}

let baseSepoliaClient: PublicClient | undefined;
/** ERC-20 balance on Base Sepolia (the token and holder both come from ENS). */
export async function readBaseSepoliaBalance(token: Address, holder: Address): Promise<bigint> {
  baseSepoliaClient ??= createPublicClient({ chain: baseSepolia, transport: http(webConfig().baseSepoliaRpcUrl, { timeout: 8000 }) }) as PublicClient;
  return readContract(baseSepoliaClient, { address: token, abi: erc20Abi, functionName: "balanceOf", args: [holder] });
}

export const sameAddress = (a: string, b: string) => {
  try {
    return isAddressEqual(getAddress(a), getAddress(b));
  } catch {
    return false;
  }
};
