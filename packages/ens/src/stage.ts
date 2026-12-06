import { encodeFunctionData, getAddress, isAddressEqual, type Address, type Client, type Hex } from "viem";
import { getBlockNumber, readContract } from "viem/actions";
import { namehash } from "viem/ens";
import { permissionedResolverAbi } from "./abi.js";
import {
  ACCOUNTS_CHAINS_KEY,
  accountsKey,
  decodeAccountList,
  decodeAccountsChains,
  encodeAccountList,
  encodeAccountsChains,
  encodeProof,
  nowSeconds,
  proofKey,
  verifyConsent,
  type ConsentCheck,
  type Decoded,
} from "./accounts.js";
import {
  AGENT_CONTEXT_KEY,
  ENDPOINT_PROTOCOLS,
  agentRegistrationKey,
  endpointKey,
  parseEndpoint,
  type Endpoint,
  type EndpointProtocol,
} from "./agent.js";
import { parseAgentContext, type AgentContext } from "./agent-context.js";
import { evmAddress, evmChainId } from "./interop.js";
import { checkRegistrySide, type AgentRegistrationRef, type Check } from "./registrations.js";
import type { Network } from "./networks.js";
import {
  PAYMENT_PREFERENCE_KEY,
  decodeEvmAddrBytes,
  decodePaymentPreference,
  evmCoinType,
  pickEntry,
  type AcceptedLocation,
  type PaymentPreference,
} from "./payment.js";
import { dnsEncode, findResolver, networkOf, readAddr, readData, readText, type ReadOpts } from "./read.js";
import { CAST_KEYS, ROLE, ROOT_RESOURCE, keyResource, type CastKey } from "./roles.js";
import {
  CAST_KEY,
  ON_STAGE_KEY,
  encodeCast,
  encodeOnStage,
  lineUp,
  normalizeReason,
  parseCast,
  parseOnStage,
  type CastEntry,
  type OnStage,
} from "./stage-records.js";
import { recoverEndorser, type ConsentBundle } from "./endorsement.js";
import { sendTx, type Logger, type MainnetGo, type Signer } from "./tx.js";

const hex = (n: bigint) => `0x${n.toString(16)}`;

// ---------- calldata on the stage's PermissionedResolver ----------

export const setTextCall = (name: string, key: string, value: string): Hex =>
  encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setText", args: [dnsEncode(name), key, value] });

export const setDataCall = (name: string, key: string, value: Hex): Hex =>
  encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setData", args: [dnsEncode(name), key, value] });

const multicall = (calls: readonly Hex[]): Hex =>
  encodeFunctionData({ abi: permissionedResolverAbi, functionName: "multicall", args: [calls] });

export const readRoles = (client: Client, resolver: Address, resource: bigint, account: Address, opts: ReadOpts = {}) =>
  readContract(client, {
    address: resolver,
    abi: permissionedResolverAbi,
    functionName: "roles",
    args: [resource, account],
    blockNumber: opts.blockNumber,
  });

// ---------- resolveStage ----------


export type OwnedAccount = { account: Address; check: ConsentCheck };

export type StageView = {
  name: string;
  node: Hex;
  network: Network;
  /** The stage's own PermissionedResolver (one proxy per stage name). */
  resolver: Address;
  blockNumber: bigint;
  /**
   * ENSIP-26 `agent-context`: the role. `json` is set when the text parses as JSON; `role` is the typed role
   * (agent-context.ts), `ok: false` with a reason when it doesn't follow Understudy's schema.
   */
  context: { raw: string; json?: unknown; role: Decoded<AgentContext | undefined> };
  endpoints: Record<EndpointProtocol, Endpoint>;
  onStage: Decoded<OnStage | undefined> & { raw: string };
  cast: Decoded<CastEntry[]> & { raw: string };
  /** Understudies in takeover order, or undefined if either record is malformed. */
  line?: string[];
  /** ENSIP-31. A malformed record is ignored whole (`preference.ok === false`). */
  payment: {
    raw: Hex;
    preference: PaymentPreference;
    /** addr(coinType) for each eip155 chain named in the preference, in record order. */
    payees: { chainId: bigint; coinType: bigint; address?: Address; error?: string }[];
  };
  /** ENSIP-28, per account chain. Only `check.ok` accounts are owned accounts; never payment addresses. */
  ownedAccounts: {
    chainId: bigint;
    list: Decoded<Address[]>;
    accounts: OwnedAccount[];
  }[];
  accountsChains: Decoded<bigint[]>;
  /**
   * ENSIP-25: one entry per registration asked about (`discoverAgentRegistrations` finds them from chain).
   * `ensSide`: the record is non-empty (ENSIP-25's own check). `registrySide`: the ERC-8004 registration file names
   * this ENS name (registrations.ts). `verified` only when both hold.
   */
  registrations: (AgentRegistrationRef & { key: string; value: string; ensSide: boolean; registrySide: Check; verified: boolean })[];
};

/** Owned-account list + per-account verification for one chain. */
async function readOwnedAccounts(
  client: Client,
  name: string,
  network: Network,
  chainId: bigint,
  opts: ReadOpts & { now?: bigint; accountClient?: Client },
): Promise<StageView["ownedAccounts"][number]> {
  const list = decodeAccountList(await readData(client, name, accountsKey(chainId), opts));
  if (!list.ok) return { chainId, list, accounts: [] };
  const accounts = await Promise.all(
    [...new Set(list.value)].map(async (account) => {
      const proof = await readData(client, name, proofKey(chainId, account), opts);
      const check = await verifyConsent({
        recordsChainId: network.chainId,
        name,
        accountChainId: chainId,
        account,
        proof,
        now: opts.now,
        accountClient: opts.accountClient,
        // Same block as the records only when the account client IS the records client (same chain).
        accountBlockNumber: opts.accountClient === client ? opts.blockNumber : undefined,
      });
      return { account, check };
    }),
  );
  return { chainId, list, accounts };
}

/**
 * Everything a client, the cast or the web app needs about a stage name, read through UniversalResolverV2 at one
 * block. Nothing is hard-coded: role, endpoints, payee, accepted assets and valid signers all come from here.
 */
export async function resolveStage(
  client: Client,
  name: string,
  opts: ReadOpts & {
    /** ENSIP-25 entries to check (e.g. the ERC-8004 registration made in T3). */
    agentRegistrations?: readonly AgentRegistrationRef[];
    /** Account chains to read besides those in `accounts-chains` (default: the records chain). */
    accountChainIds?: readonly bigint[];
    now?: bigint;
  } = {},
): Promise<StageView> {
  const network = await networkOf(client);
  // Uncached: viem caches the block number for a polling interval, which would hide a write just mined.
  const blockNumber = opts.blockNumber ?? (await getBlockNumber(client, { cacheTime: 0 }));
  const at = { blockNumber };
  const text = (key: string) => readText(client, name, key, at);

  const [resolver, contextRaw, endpointRaw, onStageRaw, castRaw, paymentRaw, accountsChainsRaw] = await Promise.all([
    findResolver(client, name, at),
    text(AGENT_CONTEXT_KEY),
    Promise.all(ENDPOINT_PROTOCOLS.map((p) => text(endpointKey(p)))),
    text(ON_STAGE_KEY),
    text(CAST_KEY),
    readData(client, name, PAYMENT_PREFERENCE_KEY, at),
    readData(client, name, ACCOUNTS_CHAINS_KEY, at),
  ]);

  let json: unknown;
  try {
    json = contextRaw ? JSON.parse(contextRaw) : undefined;
  } catch {
    json = undefined;
  }
  const endpoints = Object.fromEntries(
    ENDPOINT_PROTOCOLS.map((p, i) => [p, parseEndpoint(endpointRaw[i] ?? "")]),
  ) as Record<EndpointProtocol, Endpoint>;
  const onStage = { ...parseOnStage(onStageRaw), raw: onStageRaw };
  const cast = { ...parseCast(castRaw), raw: castRaw };
  const line = onStage.ok && cast.ok ? lineUp(cast.value, onStage.value?.member) : undefined;

  const preference = decodePaymentPreference(paymentRaw);
  const payChains = preference.ok
    ? [...new Set(preference.entries.map(evmChainId).filter((c): c is bigint => c !== undefined))]
    : [];
  const payees = await Promise.all(
    payChains.map(async (chainId) => {
      const coinType = evmCoinType(chainId);
      try {
        return { chainId, coinType, address: decodeEvmAddrBytes(await readAddr(client, name, coinType, at)) };
      } catch (e) {
        return { chainId, coinType, error: (e as Error).message };
      }
    }),
  );

  const accountsChains = decodeAccountsChains(accountsChainsRaw);
  const chainIds = new Set<bigint>(opts.accountChainIds ?? [BigInt(network.chainId)]);
  if (accountsChains.ok) for (const c of accountsChains.value) chainIds.add(c);
  const ownedAccounts = await Promise.all(
    [...chainIds].map((c) =>
      readOwnedAccounts(client, name, network, c, {
        ...at,
        now: opts.now,
        // ERC-1271 needs a client on the account's chain; the records client only serves its own chain.
        accountClient: c === BigInt(network.chainId) ? client : undefined,
      }),
    ),
  );

  const registrations = await Promise.all(
    (opts.agentRegistrations ?? []).map(async (r) => {
      const key = agentRegistrationKey(r.chainId, r.registry, r.agentId);
      const [value, registrySide] = await Promise.all([text(key), checkRegistrySide(client, network, name, r, at)]);
      const ensSide = value !== "";
      return { ...r, key, value, ensSide, registrySide, verified: ensSide && registrySide.ok };
    }),
  );

  return {
    name,
    node: namehash(name),
    network,
    resolver,
    blockNumber,
    context: { raw: contextRaw, json, role: parseAgentContext(contextRaw) },
    endpoints,
    onStage,
    cast,
    line,
    payment: { raw: paymentRaw, preference, payees },
    ownedAccounts,
    accountsChains,
    registrations,
  };
}

/** The address in a StageView's owned accounts that is verified, if any; for checking response signatures. */
export function isVerifiedSigner(view: StageView, signer: Address, accountChainId?: bigint): boolean {
  return view.ownedAccounts.some(
    (c) =>
      (accountChainId === undefined || c.chainId === accountChainId) &&
      c.accounts.some((a) => a.check.ok && isAddressEqual(a.account, signer)),
  );
}

// ---------- pay by name (ENSIP-31 → addr) ----------

export type PaymentTarget = { chainId: bigint; token?: Address; payTo: Address };

/**
 * Pay by name: read `payment-preference`, take the earliest entry for the asset the sender chose, then resolve
 * `addr(coinType)` for that entry's chain. Throws with a reason if the record is malformed or has no usable entry.
 * Never returns an ENSIP-28 owned account.
 */
export async function resolvePayment(
  client: Client,
  name: string,
  accepted: readonly AcceptedLocation[],
  opts: ReadOpts = {},
): Promise<PaymentTarget> {
  const pref = decodePaymentPreference(await readData(client, name, PAYMENT_PREFERENCE_KEY, opts));
  if (!pref.ok) throw new Error(`payment-preference of ${name} is malformed and ignored: ${pref.reason}`);
  const entry = pickEntry(pref, accepted);
  if (!entry) throw new Error(`payment-preference of ${name} has no entry for the accepted asset`);
  const chainId = evmChainId(entry)!;
  const payTo = decodeEvmAddrBytes(await readAddr(client, name, evmCoinType(chainId), opts));
  if (!payTo) throw new Error(`${name} has no addr for chain ${chainId}`);
  return { chainId, token: evmAddress(entry), payTo };
}

// ---------- the cast: take the stage ----------

export type TakeStageResult =
  | { outcome: "stood-down"; why: string; current?: OnStage }
  | { outcome: "won" | "lost"; hash: Hex; blockNumber: bigint; wrote: OnStage; after?: OnStage };

/**
 * The takeover write. Re-reads `understudy-on-stage` first and stands down unless its term still equals
 * `expectedTerm` (the term the audition started from). Then one multicall writes `agent-endpoint[mcp]` and
 * `understudy-on-stage{member, term+1, since, reason}`. After it is mined, re-reads at the latest block (never
 * earlier than the receipt's): `won` only if the record names this member at the new term, else `lost` (the term
 * check is off-chain, so the last writer wins). The cast keeps watching after a win: a rival mined later still wins.
 */
export async function takeStage(args: {
  client: Client;
  signer: Signer;
  name: string;
  /** This member's ENS name, as listed in `understudy-cast`. */
  member: string;
  /** This member's MCP URL, written to `agent-endpoint[mcp]`. */
  url: string;
  expectedTerm: number;
  reason: string;
  log?: Logger;
  /** Mainnet only (T9's one takeover by hand): Ivan's go-gate. Without it a mainnet takeover is refused. */
  mainnetGo?: MainnetGo;
  /**
   * `since` for the record (unix seconds). Default: now. T9 fixes it when planning so the calldata Ivan approves is
   * the calldata sent; it must not be in the future.
   */
  since?: number;
}): Promise<TakeStageResult> {
  const { client, signer, name, member } = args;
  const endpoint = parseEndpoint(args.url);
  if (!endpoint.ok || !endpoint.url) throw new Error(`not a valid endpoint URL: ${args.url}`);
  if (args.since !== undefined && (!Number.isSafeInteger(args.since) || args.since < 0 || BigInt(args.since) > nowSeconds())) {
    throw new Error(`since ${args.since} is not a past unix time`);
  }

  const current = parseOnStage(await readText(client, name, ON_STAGE_KEY));
  if (!current.ok) return { outcome: "stood-down", why: `understudy-on-stage is malformed: ${current.reason}` };
  if (!current.value) return { outcome: "stood-down", why: "nobody on stage: the owner's bootstrap writes term 0" };
  if (current.value.term !== args.expectedTerm) {
    return { outcome: "stood-down", why: `term moved to ${current.value.term}`, current: current.value };
  }

  const wrote: OnStage = {
    member,
    term: args.expectedTerm + 1,
    since: args.since ?? Number(nowSeconds()),
    reason: normalizeReason(args.reason),
  };
  const resolver = await findResolver(client, name);
  const receipt = await sendTx(
    client,
    signer,
    {
      to: resolver,
      data: multicall([
        setTextCall(name, endpointKey("mcp"), endpoint.url),
        setTextCall(name, ON_STAGE_KEY, encodeOnStage(wrote)),
      ]),
      label: `takeStage ${member} term ${wrote.term} on ${name}`,
    },
    { log: args.log, mainnetGo: args.mainnetGo },
  );
  // Read at the latest block (never before the receipt's): if a rival's write landed after ours, we must see it.
  const latest = await getBlockNumber(client, { cacheTime: 0 });
  const readAt = latest > receipt.blockNumber ? latest : receipt.blockNumber;
  const after = parseOnStage(await readText(client, name, ON_STAGE_KEY, { blockNumber: readAt }));
  const afterValue = after.ok ? after.value : undefined;
  const won = afterValue?.member === member && afterValue.term === wrote.term;
  return {
    outcome: won ? "won" : "lost",
    hash: receipt.transactionHash,
    blockNumber: receipt.blockNumber,
    wrote,
    after: afterValue,
  };
}

// ---------- owner: cast roles ----------

type RoleRow = { key: CastKey; before: bigint; after: bigint };

async function castRoleRows(client: Client, resolver: Address, member: Address, log?: Logger, tag = "") {
  const rows = await Promise.all(
    CAST_KEYS.map(async (key) => ({ key, bitmap: await readRoles(client, resolver, keyResource(key), member) })),
  );
  for (const r of rows) log?.(`roles(${r.key}, ${member}) ${tag}: ${hex(r.bitmap)}`);
  const root = await readRoles(client, resolver, ROOT_RESOURCE, member);
  log?.(`roles(ROOT, ${member}) ${tag}: ${hex(root)}`);
  return { rows, root };
}

/**
 * Owner grants a cast member ROLE_SET_TEXT via grantSetterRoles on exactly the three CAST_KEYS (one multicall),
 * logging roles before and after. Afterwards the member must hold exactly 0x10 on each and 0x0 at root.
 */
export async function grantCastRoles(args: {
  client: Client;
  owner: Signer;
  name: string;
  member: Address;
  log?: Logger;
  /** Mainnet only (T9): Ivan's go-gate. Without it the grant is refused on mainnet. */
  mainnetGo?: MainnetGo;
}): Promise<RoleRow[]> {
  const { client, owner, name, log, mainnetGo } = args;
  const member = getAddress(args.member);
  const resolver = await findResolver(client, name);
  const before = await castRoleRows(client, resolver, member, log, "before grant");
  if (before.root !== 0n) throw new Error(`${member} holds root roles ${hex(before.root)} on ${name}: stop and report`);
  const calls = before.rows
    .filter((r) => (r.bitmap & ROLE.SET_TEXT) === 0n)
    .map((r) =>
      encodeFunctionData({
        abi: permissionedResolverAbi,
        functionName: "grantSetterRoles",
        args: [setTextCall(name, r.key, ""), member],
      }),
    );
  if (calls.length) {
    await sendTx(client, owner, { to: resolver, data: multicall(calls), label: `grantCastRoles ${member} (${calls.length} keys)` }, { log, mainnetGo });
  }
  const after = await castRoleRows(client, resolver, member, log, "after grant");
  const rows = before.rows.map((r, i) => ({ key: r.key, before: r.bitmap, after: after.rows[i]!.bitmap }));
  for (const r of rows) {
    if (r.after !== ROLE.SET_TEXT) throw new Error(`${member} holds ${hex(r.after)} on ${r.key}, expected 0x10`);
  }
  if (after.root !== 0n) throw new Error(`${member} holds root roles after grant`);
  return rows;
}

/**
 * Owner removes a cast member (e.g. a key leaked), in one multicall: revokes every bit the key holds on the three
 * CAST_KEYS and drops `memberName` from `understudy-cast`. Logs roles before and after. Its next write reverts; the
 * others are unaffected. Dropping it from the cast matters as much as the revoke: the understudies derive their line
 * from `understudy-cast` (a revoked member left in it would keep its place, and every failover would wait out its
 * failed audition), and they treat an on-stage member that is no longer in the cast as down without probing it, so a
 * revoked member on stage is replaced within one detection cycle even if its server (maybe the leaked key's new owner)
 * keeps answering. Revoking does not unlist the hot wallets it already listed under ENSIP-28 (they lapse in ≤ 2 h).
 */
export async function revokeMember(args: {
  client: Client;
  owner: Signer;
  name: string;
  member: Address;
  /** The member's ENS name as listed in `understudy-cast` (e.g. u1.scribe.<ns>.eth). */
  memberName: string;
  log?: Logger;
  /** Mainnet only: Ivan's go-gate. Without it the revoke is refused on mainnet. */
  mainnetGo?: MainnetGo;
}): Promise<{ rows: RoleRow[]; cast: { before: string[]; after: string[] } }> {
  const { client, owner, name, memberName, log, mainnetGo } = args;
  const member = getAddress(args.member);
  const resolver = await findResolver(client, name);
  const before = await castRoleRows(client, resolver, member, log, "before revoke");
  if (before.root !== 0n) throw new Error(`${member} holds root roles ${hex(before.root)} on ${name}: stop and report`);
  const castBefore = parseCast(await readText(client, name, CAST_KEY));
  if (!castBefore.ok) throw new Error(`understudy-cast of ${name} is malformed (${castBefore.reason}): fix it before revoking`);
  const remaining = castBefore.value.filter((c) => c.member !== memberName);
  log?.(`understudy-cast before revoke: ${castBefore.value.map((c) => `${c.priority}:${c.member}`).join(" ") || "(empty)"}`);
  if (remaining.length === castBefore.value.length) log?.(`${memberName} is not in understudy-cast: roles only`);
  else if (remaining.length === 0) log?.(`⚠️ ${memberName} was the last cast member: nobody is left to take over`);

  const calls = before.rows
    .filter((r) => r.bitmap !== 0n)
    .map((r) =>
      encodeFunctionData({
        abi: permissionedResolverAbi,
        functionName: "revokeRoles",
        args: [keyResource(r.key), r.bitmap, member],
      }),
    );
  if (remaining.length !== castBefore.value.length) calls.push(setTextCall(name, CAST_KEY, encodeCast(remaining)));
  if (calls.length) {
    await sendTx(
      client,
      owner,
      { to: resolver, data: multicall(calls), label: `revokeMember ${memberName} ${member} (${calls.length} calls)` },
      { log, mainnetGo },
    );
  }
  const after = await castRoleRows(client, resolver, member, log, "after revoke");
  const rows = before.rows.map((r, i) => ({ key: r.key, before: r.bitmap, after: after.rows[i]!.bitmap }));
  for (const r of rows) if (r.after !== 0n) throw new Error(`${member} still holds ${hex(r.after)} on ${r.key}`);
  const castAfter = parseCast(await readText(client, name, CAST_KEY));
  if (!castAfter.ok) throw new Error(`understudy-cast is malformed after the revoke: ${castAfter.reason}`);
  if (castAfter.value.some((c) => c.member === memberName)) throw new Error(`${memberName} is still in understudy-cast`);
  log?.(`understudy-cast after revoke: ${castAfter.value.map((c) => `${c.priority}:${c.member}`).join(" ") || "(empty)"}`);
  return {
    rows,
    cast: { before: castBefore.value.map((c) => c.member), after: castAfter.value.map((c) => c.member) },
  };
}

/**
 * Owner grants the Stage Manager root ROLE_SET_DATA (0x1000000), never the data admin role
 * (notes/DEVIATIONS.md, step 9 decision A). Logs roles(0, sm) before and after; after must be exactly 0x1000000.
 * Takes no mainnet go-gate on purpose: the Stage Manager gets no role on mainnet (records only), so it is refused there.
 */
export async function grantStageManager(args: {
  client: Client;
  owner: Signer;
  name: string;
  stageManager: Address;
  log?: Logger;
}): Promise<{ before: bigint; after: bigint }> {
  const { client, owner, name, log } = args;
  const sm = getAddress(args.stageManager);
  const resolver = await findResolver(client, name);
  const before = await readRoles(client, resolver, ROOT_RESOURCE, sm);
  log?.(`roles(ROOT, ${sm}) before grantStageManager: ${hex(before)}`);
  if (before !== 0n && before !== ROLE.SET_DATA) throw new Error(`Stage Manager already holds ${hex(before)} at root: stop and report`);
  if (before === 0n) {
    await sendTx(
      client,
      owner,
      {
        to: resolver,
        data: encodeFunctionData({ abi: permissionedResolverAbi, functionName: "grantRootRoles", args: [ROLE.SET_DATA, sm] }),
        label: `grantRootRoles(SET_DATA) to Stage Manager ${sm}`,
      },
      { log },
    );
  }
  const after = await readRoles(client, resolver, ROOT_RESOURCE, sm);
  log?.(`roles(ROOT, ${sm}) after grantStageManager: ${hex(after)}`);
  if (after !== ROLE.SET_DATA) throw new Error(`Stage Manager holds ${hex(after)} at root, expected 0x1000000`);
  return { before, after };
}

// ---------- Stage Manager: ENSIP-28 owned accounts ----------

/**
 * Stage Manager: verify a member's consent bundle, then in one multicall write the proof key, append the wallet to
 * `accounts[<chainId>]` and keep `accounts-chains` current. Checks, in order (nothing is written if one fails):
 *   1. consent window ≤ `maxWindowSeconds`;
 *   2. ENSIP-28 consent (EIP-712, expiry, node, chainId) signed by the hot wallet itself;
 *   3. the cast endorsement recovers to a key that holds ROLE_SET_TEXT on `understudy-on-stage` on this stage's
 *      resolver right now (read on-chain), so only a current cast member can get a wallet listed;
 *   4. the records it extends are well-formed (malformed is surfaced, never overwritten).
 * **Not safe to run concurrently.** It reads the list, changes it and writes it back, and so does pruneExpiredAccounts:
 * two at once can drop each other's change (a prune wiping a wallet just added) and collide on the signer's nonce.
 * The Stage Manager runs both through ONE `createSerialQueue()`, and only one Stage Manager instance runs per stage.
 * Takes no mainnet go-gate: the Stage Manager doesn't run on mainnet (records only), so it is refused there.
 */
/** Why writeOwnedAccount refused, before any tx: the caller's consent, the endorser, or the stage's own records. */
export type OwnedAccountRefusalKind = "consent" | "endorser" | "records";

/** writeOwnedAccount's refusals (nothing was sent). Anything else it throws (RPC, a reverted tx) may pass on a retry. */
export class OwnedAccountRefused extends Error {
  override name = "OwnedAccountRefused";
  constructor(
    readonly kind: OwnedAccountRefusalKind,
    message: string,
  ) {
    super(message);
  }
}

/** By name and shape, not `instanceof`: the apps may load a second copy of this package (source vs dist). */
export const isOwnedAccountRefused = (e: unknown): e is OwnedAccountRefused =>
  e instanceof Error && e.name === "OwnedAccountRefused" && typeof (e as { kind?: unknown }).kind === "string";

/** A cast member's role on `understudy-on-stage` (the role writeOwnedAccount requires of an endorser). */
export const readCastRole = (client: Client, resolver: Address, account: Address, opts: ReadOpts = {}) =>
  readRoles(client, resolver, keyResource(ON_STAGE_KEY), account, opts);

/**
 * The cast keys of a stage, from ENS: every member in `understudy-cast` whose `addr` holds ROLE_SET_TEXT on
 * `understudy-on-stage`. The Stage Manager uses it as a cheap pre-filter (writeOwnedAccount re-reads the endorser's
 * role at write time). Throws if `understudy-cast` is malformed; members without an addr are skipped.
 */
export async function readCastKeys(client: Client, name: string, opts: ReadOpts = {}): Promise<Address[]> {
  const cast = parseCast(await readText(client, name, CAST_KEY, opts));
  if (!cast.ok) throw new Error(`${CAST_KEY} is malformed: ${cast.reason}`);
  const resolver = await findResolver(client, name, opts);
  const keys = await Promise.all(
    cast.value.map(async ({ member }) => {
      let key: Address | undefined;
      try {
        key = decodeEvmAddrBytes(await readAddr(client, member, 60n, opts));
      } catch {
        return undefined; // no resolver or a malformed addr: not a usable cast key
      }
      if (!key) return undefined;
      return ((await readCastRole(client, resolver, key, opts)) & ROLE.SET_TEXT) !== 0n ? key : undefined;
    }),
  );
  return keys.filter((k): k is Address => k !== undefined);
}

const feeOf = (r: { gasUsed: bigint; effectiveGasPrice: bigint }) => r.gasUsed * r.effectiveGasPrice;

export async function writeOwnedAccount(args: {
  client: Client;
  stageManager: Signer;
  name: string;
  bundle: ConsentBundle;
  /** Refuse consents longer than this (the cast uses 2 h). Default 2 h. */
  maxWindowSeconds?: bigint;
  now?: bigint;
  log?: Logger;
}): Promise<{ hash: Hex; accounts: Address[]; endorsedBy: Address; feeWei: bigint }> {
  const { client, name, log } = args;
  const bundle = { ...args.bundle, accountChainId: BigInt(args.bundle.accountChainId) };
  const network = await networkOf(client);
  const account = getAddress(bundle.account);
  const now = args.now ?? nowSeconds();
  const maxWindow = args.maxWindowSeconds ?? 2n * 3600n;
  if (bundle.expiresAt - now > maxWindow) {
    throw new OwnedAccountRefused("consent", `consent for ${account} runs past the ${maxWindow}s window`);
  }
  const check = await verifyConsent({
    recordsChainId: network.chainId,
    name,
    accountChainId: bundle.accountChainId,
    account,
    proof: bundle,
    now,
    accountClient: bundle.accountChainId === BigInt(network.chainId) ? client : undefined,
  });
  if (!check.ok) throw new OwnedAccountRefused("consent", `consent for ${account} rejected: ${check.reason}`);

  const endorser = await recoverEndorser(
    { recordsChainId: network.chainId, name, accountChainId: bundle.accountChainId, account, expiresAt: bundle.expiresAt },
    bundle.endorsement,
  );
  if (!endorser.ok) throw new OwnedAccountRefused("endorser", `consent for ${account} rejected: ${endorser.reason}`);
  const resolver = await findResolver(client, name);
  const castRole = await readCastRole(client, resolver, endorser.value);
  log?.(`endorsement of ${account} by ${endorser.value}: roles(${ON_STAGE_KEY}, ${endorser.value}) = ${hex(castRole)}`);
  if ((castRole & ROLE.SET_TEXT) === 0n) {
    throw new OwnedAccountRefused("endorser", `consent for ${account} rejected: endorser ${endorser.value} is not a cast member of ${name}`);
  }

  const [listRaw, chainsRaw] = await Promise.all([
    readData(client, name, accountsKey(bundle.accountChainId)),
    readData(client, name, ACCOUNTS_CHAINS_KEY),
  ]);
  const list = decodeAccountList(listRaw);
  if (!list.ok) throw new OwnedAccountRefused("records", `${accountsKey(bundle.accountChainId)} is malformed: ${list.reason}`);
  const chains = decodeAccountsChains(chainsRaw);
  if (!chains.ok) throw new OwnedAccountRefused("records", `${ACCOUNTS_CHAINS_KEY} is malformed: ${chains.reason}`);

  const proof = encodeProof({ expiresAt: bundle.expiresAt, signature: bundle.signature });
  const calls: Hex[] = [setDataCall(name, proofKey(bundle.accountChainId, account), proof)];
  const accounts = list.value.some((a) => isAddressEqual(a, account)) ? list.value : [...list.value, account];
  if (accounts !== list.value) calls.push(setDataCall(name, accountsKey(bundle.accountChainId), encodeAccountList(accounts)));
  if (!chains.value.includes(bundle.accountChainId)) {
    calls.push(setDataCall(name, ACCOUNTS_CHAINS_KEY, encodeAccountsChains([...chains.value, bundle.accountChainId])));
  }
  const receipt = await sendTx(
    client,
    args.stageManager,
    {
      to: resolver,
      data: multicall(calls),
      label: `writeOwnedAccount ${account} (expires ${bundle.expiresAt}, endorsed by ${endorser.value})`,
    },
    { log },
  );
  return { hash: receipt.transactionHash, accounts, endorsedBy: endorser.value, feeWei: feeOf(receipt) };
}

/**
 * Stage Manager: drop every listed account on `accountChainId` whose proof no longer verifies (lapsed, absent or
 * invalid), rewriting the list and clearing the dropped proof keys in one multicall. No tx if nothing lapsed.
 * **Not safe to run concurrently** with itself or writeOwnedAccount: run it through the Stage Manager's one
 * `createSerialQueue()` (see writeOwnedAccount). Refused on mainnet (no go-gate).
 */
export async function pruneExpiredAccounts(args: {
  client: Client;
  stageManager: Signer;
  name: string;
  accountChainId: bigint;
  now?: bigint;
  log?: Logger;
}): Promise<{ hash?: Hex; feeWei?: bigint; kept: Address[]; removed: { account: Address; reason: string }[] }> {
  const { client, name, accountChainId, log } = args;
  const network = await networkOf(client);
  const owned = await readOwnedAccounts(client, name, network, accountChainId, {
    now: args.now,
    accountClient: accountChainId === BigInt(network.chainId) ? client : undefined,
  });
  if (!owned.list.ok) throw new Error(`${accountsKey(accountChainId)} is malformed: ${owned.list.reason}`);
  const kept = owned.accounts.filter((a) => a.check.ok).map((a) => a.account);
  const removed = owned.accounts.flatMap((a) => (a.check.ok ? [] : [{ account: a.account, reason: a.check.reason }]));
  // Duplicates in the list are collapsed too.
  if (removed.length === 0 && kept.length === owned.list.value.length) return { kept, removed };
  const calls = [
    setDataCall(name, accountsKey(accountChainId), encodeAccountList(kept)),
    ...removed.map((r) => setDataCall(name, proofKey(accountChainId, r.account), "0x")),
  ];
  const resolver = await findResolver(client, name);
  const receipt = await sendTx(
    client,
    args.stageManager,
    { to: resolver, data: multicall(calls), label: `pruneExpiredAccounts: ${removed.length} removed, ${kept.length} kept` },
    { log },
  );
  return { hash: receipt.transactionHash, feeWei: feeOf(receipt), kept, removed };
}
