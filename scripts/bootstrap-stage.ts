/**
 * T3 · Bootstrap the stage (Sepolia only). Safe to re-run: every step reads first and writes only what differs.
 *
 *   pnpm --filter @understudy/scripts bootstrap           # bootstrap, then verify
 *   pnpm --filter @understudy/scripts bootstrap verify    # read-only DoD check
 *
 * Reuses scribe.<ns>.eth, its UserRegistry and its PermissionedResolver from T0 (notes/spike-state.json), and:
 *   1. a UserRegistry under scribe.<ns>.eth for the cast members' own names (owner-only roles);
 *   2. one PermissionedResolver for those member names (owner-only; never the stage's resolver);
 *   3. lead / u1 / u2 .scribe.<ns>.eth, owned by the owner, each with addr(60) = that member's cast key;
 *   4. the ERC-8004 registration (data-URI registration file pointing at the stage name);
 *   5. the stage's owner records: agent-context, agent-endpoint[web], understudy-cast, ENSIP-25, payment-preference,
 *      and the treasury addr (replacing T0's placeholder, the owner key);
 *   6. cast roles for the three member keys (0x10 on exactly the three cast keys) and root ROLE_SET_DATA for the Stage
 *      Manager (notes/DEVIATIONS.md, step 9, option A);
 *   7. the first lead on stage (agent-endpoint[mcp] + understudy-on-stage term 0), only if nobody is on stage.
 * Every tx and role read goes to notes/LOG.md (notes/LOG-fork.md on a local fork). Keys come from .env only.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  formatEther,
  getAddress,
  http,
  isAddressEqual,
  parseEventLogs,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { call, getBalance, getChainId, getCode, getContractEvents, readContract, simulateContract } from "viem/actions";
import { sepolia } from "viem/chains";
import { labelhash } from "viem/ens";
import {
  AGENT_CONTEXT_KEY,
  BASE_SEPOLIA_CHAIN_ID,
  CAST_KEYS,
  NETWORKS,
  ON_STAGE_KEY,
  ROLE,
  ROOT_RESOURCE,
  accountsKey,
  DEFAULT_LOG_RANGE,
  decodeEvmAddrBytes,
  discoverAgentRegistrations,
  findDeployBlock,
  getLogsInChunks,
  dnsEncode,
  encodeAccountList,
  encodeOnStage,
  endpointKey,
  findResolver,
  grantCastRoles,
  grantStageManager,
  keyResource,
  parseEndpoint,
  parseOnStage,
  permissionedResolverAbi,
  proofKey,
  readAddr,
  readData,
  readRoles,
  readText,
  resolvePayment,
  resolveStage,
  revertName,
  sendTx,
  setDataCall,
  setTextCall,
  takeoverTimeline,
  type Logger,
} from "@understudy/ens";
import { erc8004IdentityAbi, resolverInitAbi, userRegistryAbi, verifiableFactoryAbi } from "./lib/abi.js";
import { MEMBERS, ROOT, env, isLocalRpc, notesPath } from "./lib/env.js";
import {
  ALL_ROLES,
  OWNER_SUBNAME_ROLES,
  WEB_URL,
  bootstrapOnStage,
  desiredStageRecords,
  memberName,
  recordCalls,
  registrationUri,
  saltFor,
  type MemberSpec,
} from "./lib/plan.js";

// ---------- setup ----------

const NET = NETWORKS.sepolia;
const LOG_FILE = notesPath("LOG", "md");
const STATE_FILE = notesPath("stage-state", "json");

const log: Logger = (line) => {
  const shown = isLocalRpc()
    ? line.replace(/https:\/\/sepolia\.etherscan\.io\/tx\/(0x[0-9a-fA-F]{64})/g, "local fork tx $1 (not on Sepolia)")
    : line;
  appendFileSync(LOG_FILE, `- ${new Date().toISOString()} [T3] ${shown}\n`);
  console.log(shown);
};
const hex = (n: bigint) => `0x${n.toString(16)}`;
const nowSec = () => Math.floor(Date.now() / 1000);

const client = createPublicClient({ chain: sepolia, transport: http(env.rpc()) });
/** eth_getLogs client: a wide-range RPC on Sepolia; the fork itself on a local run. */
const logsClient = isLocalRpc() ? client : createPublicClient({ chain: sepolia, transport: http(env.logsRpc()) });
const ownerAccount = env.owner();
const owner = createWalletClient({ account: ownerAccount, chain: sepolia, transport: http(env.rpc()) });
const OWNER = ownerAccount.address;

const PARENT = `${env.namespace()}.eth`;
const STAGE = `scribe.${PARENT}`;
const STAGE_LABEL = "scribe";

type SpikeState = { userRegistry: Address; resolver: Address };
type StageState = { castRegistry?: Address; membersResolver?: Address; agentId?: string };

const spike: SpikeState = (() => {
  const f = resolve(ROOT, "notes/spike-state.json");
  if (!existsSync(f)) throw new Error("notes/spike-state.json is missing: T3 reuses T0's stage (run T0 first)");
  const s = JSON.parse(readFileSync(f, "utf8")) as Partial<SpikeState>;
  if (!s.userRegistry || !s.resolver) throw new Error("notes/spike-state.json lacks userRegistry/resolver");
  return { userRegistry: getAddress(s.userRegistry), resolver: getAddress(s.resolver) };
})();
const state: StageState = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, "utf8")) : {};
const save = () => writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);

const members: MemberSpec[] = MEMBERS.map((m) => ({ label: m.label, priority: m.priority, key: env.member(m.keyVar).address }));
const LEAD = memberName(STAGE, members[0]!.label);
const SM = env.stageManager().address;

const send = (to: Address, data: Hex, label: string, abi?: Parameters<typeof sendTx>[2]["abi"]) =>
  sendTx(client, owner, { to, data, label, abi }, { log });

const hasCode = async (a: Address) => ((await getCode(client, { address: a })) ?? "0x") !== "0x";

// ---------- preflight ----------

async function preflight() {
  const chainId = await getChainId(client);
  if (chainId !== NET.chainId) throw new Error(`bootstrap runs on Sepolia only; RPC is chain ${chainId} (mainnet is T9, with Ivan's go)`);
  log(`T3 bootstrap of ${STAGE} on ${isLocalRpc() ? "a local Sepolia fork" : "Sepolia"} — owner ${OWNER}`);

  const all: [string, Address][] = [
    ["owner", OWNER],
    ...members.map((m) => [m.label, m.key] as [string, Address]),
    ["stage manager", SM],
    ["spike A", env.spikeA()],
    ["spike B", env.spikeB()],
  ];
  if (isAddressEqual(env.treasury(), OWNER)) throw new Error("TREASURY_ADDRESS is the owner key (T0's placeholder): set the real treasury");
  // The treasury is the payee: it must not be a key that writes records (a cast, Stage Manager or spike key).
  all.push(["treasury", env.treasury()]);
  for (const [i, [n, a]] of all.entries()) {
    const dup = all.findIndex(([, b]) => isAddressEqual(a, b));
    if (dup !== i) throw new Error(`${n} and ${all[dup]![0]} are the same address: each role needs its own key`);
  }

  const found = await findResolver(client, STAGE);
  if (!isAddressEqual(found, spike.resolver)) {
    throw new Error(`${STAGE} resolves via ${found}, not T0's resolver ${spike.resolver}: stop and report`);
  }
  const scribe = await readContract(client, {
    address: spike.userRegistry, abi: userRegistryAbi, functionName: "getState", args: [BigInt(labelhash(STAGE_LABEL))],
  });
  if (!isAddressEqual(scribe.latestOwner, OWNER)) throw new Error(`${STAGE} is owned by ${scribe.latestOwner}, not the owner key`);
  if (scribe.expiry <= BigInt(nowSec())) throw new Error(`${STAGE} has expired`);
  log(`preflight: ${STAGE} owner ✓, expiry ${scribe.expiry}, resolver ${found} (T0's), owner balance ${formatEther(await getBalance(client, { address: OWNER }))} ETH`);
  for (const m of members) log(`cast member ${memberName(STAGE, m.label)} (priority ${m.priority}) key ${m.key}`);
  log(`stage manager ${SM}; treasury ${env.treasury()}`);
  return { scribeExpiry: scribe.expiry };
}

// ---------- 1–3: member names ----------

async function castRegistry(): Promise<Address> {
  const salt = saltFor("UserRegistry", STAGE);
  const predicted = await readContract(client, {
    address: NET.verifiableFactory, abi: verifiableFactoryAbi, functionName: "predictProxyAddress", args: [OWNER, salt],
  });
  if (!(await hasCode(predicted))) {
    const init = encodeFunctionData({ abi: userRegistryAbi, functionName: "initialize", args: [[{ account: OWNER, roleBitmap: ALL_ROLES }]] });
    await send(
      NET.verifiableFactory,
      encodeFunctionData({ abi: verifiableFactoryAbi, functionName: "deployProxy", args: [NET.userRegistryImpl, salt, init] }),
      `deploy UserRegistry for the cast names under ${STAGE}`,
      verifiableFactoryAbi,
    );
  }
  state.castRegistry = predicted;
  save();
  const current = await readContract(client, { address: spike.userRegistry, abi: userRegistryAbi, functionName: "getSubregistry", args: [STAGE_LABEL] });
  if (!isAddressEqual(current, zeroAddress) && !isAddressEqual(current, predicted)) {
    throw new Error(`${STAGE} already has subregistry ${current}, not the cast registry ${predicted}: stop and report, not replacing it`);
  }
  if (isAddressEqual(current, zeroAddress)) {
    await send(
      spike.userRegistry,
      encodeFunctionData({ abi: userRegistryAbi, functionName: "setSubregistry", args: [BigInt(labelhash(STAGE_LABEL)), predicted] }),
      `setSubregistry ${STAGE} → ${predicted}`,
      userRegistryAbi,
    );
  }
  log(`cast registry: ${predicted} (subregistry of ${STAGE})`);
  return predicted;
}

async function membersResolver(): Promise<Address> {
  const salt = saltFor("PermissionedResolver", `members.${STAGE}`);
  const predicted = await readContract(client, {
    address: NET.verifiableFactory, abi: verifiableFactoryAbi, functionName: "predictProxyAddress", args: [OWNER, salt],
  });
  if (!(await hasCode(predicted))) {
    const init = encodeFunctionData({ abi: resolverInitAbi, functionName: "initialize", args: [[{ account: OWNER, roleBitmap: ALL_ROLES }], []] });
    await send(
      NET.verifiableFactory,
      encodeFunctionData({ abi: verifiableFactoryAbi, functionName: "deployProxy", args: [NET.permissionedResolverImpl, salt, init] }),
      `deploy PermissionedResolver for the cast member names`,
      verifiableFactoryAbi,
    );
  }
  state.membersResolver = predicted;
  save();
  log(`members' resolver: ${predicted} (owner-only; the stage keeps its own resolver ${spike.resolver})`);
  return predicted;
}

async function memberNames(registry: Address, resolver: Address, expiry: bigint) {
  for (const m of members) {
    const name = memberName(STAGE, m.label);
    const id = BigInt(labelhash(m.label));
    const st = await readContract(client, { address: registry, abi: userRegistryAbi, functionName: "getState", args: [id] });
    if (st.expiry <= BigInt(nowSec())) {
      await send(
        registry,
        encodeFunctionData({
          abi: userRegistryAbi,
          functionName: "register",
          args: [m.label, OWNER, zeroAddress, resolver, OWNER_SUBNAME_ROLES, expiry],
        }),
        `register ${name}`,
        userRegistryAbi,
      );
    } else if (!isAddressEqual(st.latestOwner, OWNER)) {
      throw new Error(`${name} is owned by ${st.latestOwner}, not the owner key: stop and report`);
    }
    const current = await readContract(client, { address: registry, abi: userRegistryAbi, functionName: "getResolver", args: [m.label] });
    if (!isAddressEqual(current, resolver)) {
      await send(
        registry,
        encodeFunctionData({ abi: userRegistryAbi, functionName: "setResolver", args: [id, resolver] }),
        `setResolver ${name}`,
        userRegistryAbi,
      );
    }
  }

  // addr(60) of each member name = its cast key (the takeover timeline checks senders against it).
  const calls: Hex[] = [];
  for (const m of members) {
    const name = memberName(STAGE, m.label);
    const current = decodeEvmAddrBytes(await readAddr(client, name, 60n));
    if (current && isAddressEqual(current, m.key)) continue;
    calls.push(
      encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setAddress", args: [dnsEncode(name), 60n, m.key.toLowerCase() as Hex] }),
    );
    log(`addr(60) of ${name}: ${current ?? "(unset)"} → ${m.key}`);
  }
  if (calls.length) {
    await send(
      resolver,
      encodeFunctionData({ abi: permissionedResolverAbi, functionName: "multicall", args: [calls] }),
      `set addr(60) of ${calls.length} cast member name(s) to their cast keys`,
    );
  }
}

// ---------- 4: ERC-8004 ----------

async function erc8004(): Promise<bigint> {
  const registry = NET.erc8004Identity;
  const uriFor = (agentId: bigint) =>
    registrationUri({ stageName: STAGE, chainId: NET.chainId, registry, agentId, webUrl: WEB_URL });

  let agentId: bigint;
  if (state.agentId) {
    agentId = BigInt(state.agentId);
    const holder = await readContract(client, { address: registry, abi: erc8004IdentityAbi, functionName: "ownerOf", args: [agentId] });
    if (!isAddressEqual(holder, OWNER)) throw new Error(`ERC-8004 agent ${agentId} is held by ${holder}, not the owner: stop and report`);
  } else {
    // Predict the id so the registration file can name it; checked against the event, fixed with setAgentURI if off.
    const { result: predicted } = await simulateContract(client, {
      account: OWNER, address: registry, abi: erc8004IdentityAbi, functionName: "register", args: [uriFor(0n)],
    });
    const receipt = await send(
      registry,
      encodeFunctionData({ abi: erc8004IdentityAbi, functionName: "register", args: [uriFor(predicted)] }),
      `ERC-8004 register ${STAGE} (expected agentId ${predicted})`,
      erc8004IdentityAbi,
    );
    const [ev] = parseEventLogs({ abi: erc8004IdentityAbi, eventName: "Registered", logs: receipt.logs }).filter((l) =>
      isAddressEqual(l.address, registry),
    );
    if (!ev) throw new Error("ERC-8004 register: no Registered event in the receipt");
    agentId = ev.args.agentId;
    state.agentId = agentId.toString();
    save();
    log(`ERC-8004: agentId ${agentId} in ${registry} (Sepolia)`);
  }
  const want = uriFor(agentId);
  const have = await readContract(client, { address: registry, abi: erc8004IdentityAbi, functionName: "tokenURI", args: [agentId] });
  if (have !== want) {
    await send(
      registry,
      encodeFunctionData({ abi: erc8004IdentityAbi, functionName: "setAgentURI", args: [agentId, want] }),
      `ERC-8004 setAgentURI ${agentId} (registration file names agentId ${agentId})`,
      erc8004IdentityAbi,
    );
  }
  return agentId;
}

// ---------- 5: owner records on the stage name ----------

async function stageRecords(agentId: bigint) {
  const desired = desiredStageRecords({
    stageName: STAGE,
    members,
    treasury: env.treasury(),
    paymentChainId: BASE_SEPOLIA_CHAIN_ID,
    paymentToken: env.usdcBaseSepolia(),
    agent: { chainId: NET.chainId, registry: NET.erc8004Identity, agentId },
    webUrl: WEB_URL,
  });
  const texts = new Map(await Promise.all(desired.texts.map(async ([k]) => [k, await readText(client, STAGE, k)] as const)));
  const data = new Map(await Promise.all(desired.data.map(async ([k]) => [k, await readData(client, STAGE, k)] as const)));
  const addrs = new Map(await Promise.all(desired.addrs.map(async ([c]) => [c, await readAddr(client, STAGE, c)] as const)));
  const { calls, changes } = recordCalls(STAGE, desired, {
    text: (k) => texts.get(k) ?? "",
    data: (k) => data.get(k) ?? "0x",
    addr: (c) => addrs.get(c) ?? "0x",
  });
  for (const c of changes) log(`owner record on ${STAGE}: ${c}`);
  if (!calls.length) {
    log(`owner records on ${STAGE}: already as designed`);
    return;
  }
  await send(
    spike.resolver,
    encodeFunctionData({ abi: permissionedResolverAbi, functionName: "multicall", args: [calls] }),
    `owner records on ${STAGE} (${calls.length} change(s))`,
  );
}

// ---------- 6: roles ----------

async function roles() {
  for (const m of members) {
    await grantCastRoles({ client, owner, name: STAGE, member: m.key, log });
  }
  await grantStageManager({ client, owner, name: STAGE, stageManager: SM, log });
}

// ---------- 7: first lead on stage ----------

async function firstLead() {
  const raw = await readText(client, STAGE, ON_STAGE_KEY);
  const current = parseOnStage(raw);
  if (!current.ok) throw new Error(`understudy-on-stage is malformed (${current.reason}): stop and report, not overwriting`);
  if (current.value) {
    log(`on stage already: ${current.value.member} term ${current.value.term} — leaving it (the cast owns this record now)`);
    return;
  }
  const url = env.leadUrl();
  const endpoint = parseEndpoint(url);
  if (!endpoint.ok || !endpoint.url) throw new Error(`BOOTSTRAP_LEAD_URL is not a valid endpoint: ${endpoint.ok ? "empty" : endpoint.reason}`);
  const record = encodeOnStage(bootstrapOnStage(LEAD, nowSec()));
  await send(
    spike.resolver,
    encodeFunctionData({
      abi: permissionedResolverAbi,
      functionName: "multicall",
      args: [[setTextCall(STAGE, endpointKey("mcp"), endpoint.url), setTextCall(STAGE, ON_STAGE_KEY, record)]],
    }),
    `put the first lead on stage: ${LEAD} at ${endpoint.url}, term 0`,
  );
}

// ---------- verify (the DoD) ----------

type Check = { ok: boolean; what: string; detail: string };

async function verify(): Promise<boolean> {
  const checks: Check[] = [];
  const check = (ok: boolean, what: string, detail = "") => {
    checks.push({ ok, what, detail });
    log(`${ok ? "✅" : "❌"} ${what}${detail ? ` — ${detail}` : ""}`);
  };
  // ENSIP-25 from chain alone: the agentId comes from the stage resolver's logs, not from notes/ (apps don't have it).
  const found = await discoverAgentRegistrations(client, STAGE, { logsClient });
  log(`discovered from logs since block ${found.fromBlock}: ${found.registrations.map((r) => r.key).join(", ") || "(none)"}`);
  for (const s of found.skipped) check(false, "agent-registration key parses", `${s.key}: ${s.reason}`);
  const ours = found.registrations.filter((r) => BigInt(r.chainId) === BigInt(NET.chainId) && isAddressEqual(r.registry, NET.erc8004Identity));
  check(
    ours.length === 1 && (state.agentId === undefined || ours[0]!.agentId === state.agentId),
    "ERC-8004 agentId discovered from the resolver's TextUpdated logs",
    `${ours.map((r) => r.agentId).join(", ") || "none"}${state.agentId ? ` (state file: ${state.agentId})` : ""}`,
  );
  if (ours.length !== 1) return false;
  const agentId = BigInt(ours[0]!.agentId);

  // resolveStage returns everything.
  const view = await resolveStage(client, STAGE, { agentRegistrations: found.registrations });
  log(`resolveStage(${STAGE}) at block ${view.blockNumber}`);
  check(isAddressEqual(view.resolver, spike.resolver), "stage resolver is T0's PermissionedResolver", view.resolver);
  const role = view.context.role;
  check(role.ok && role.value !== undefined, "agent-context: the role parses", role.ok ? `${role.value?.name}, tools ${role.value?.tools.map((t) => `${t.name} @ ${t.price.amount}/${10 ** t.price.decimals} ${t.price.symbol}`).join(", ")}` : role.reason);
  check(view.endpoints.web.ok && view.endpoints.web.url === WEB_URL, "agent-endpoint[web]", JSON.stringify(view.endpoints.web));
  check(view.endpoints.mcp.ok && view.endpoints.mcp.url !== undefined, "agent-endpoint[mcp] set", JSON.stringify(view.endpoints.mcp));
  check(view.onStage.ok && view.onStage.value !== undefined, "understudy-on-stage", view.onStage.raw);
  const castNames = view.cast.ok ? view.cast.value.map((c) => c.member) : [];
  const wantNames = members.map((m) => memberName(STAGE, m.label));
  check(view.cast.ok && JSON.stringify(castNames) === JSON.stringify(wantNames), "understudy-cast (priority order)", view.cast.raw);
  check(view.line !== undefined, "line of understudies derives", JSON.stringify(view.line));
  const payee = view.payment.payees.find((p) => p.chainId === BigInt(BASE_SEPOLIA_CHAIN_ID));
  check(view.payment.preference.ok, "payment-preference (ENSIP-31) decodes", view.payment.raw);
  check(payee?.address !== undefined && isAddressEqual(payee.address, env.treasury()), "addr(Base Sepolia) = treasury", payee?.address ?? payee?.error ?? "none");
  const pay = await resolvePayment(client, STAGE, [{ chainId: BigInt(BASE_SEPOLIA_CHAIN_ID), token: env.usdcBaseSepolia() }]);
  check(
    isAddressEqual(pay.payTo, env.treasury()) && pay.token !== undefined && isAddressEqual(pay.token, env.usdcBaseSepolia()),
    "pay by name: USDC on Base Sepolia → treasury",
    `${pay.token} on ${pay.chainId} → ${pay.payTo}`,
  );
  const reg = view.registrations.find((r) => r.agentId === agentId.toString());
  check(reg?.ensSide === true, "ENSIP-25 ENS side: agent-registration record set", `${reg?.key} = ${JSON.stringify(reg?.value)}`);
  check(reg?.registrySide.ok === true, "ENSIP-25 registry side: ERC-8004 registration file names the stage", reg && !reg.registrySide.ok ? reg.registrySide.reason : STAGE);
  check(reg?.verified === true, "ENSIP-25 verified both ways");
  const holder = await readContract(client, { address: NET.erc8004Identity, abi: erc8004IdentityAbi, functionName: "ownerOf", args: [agentId] });
  check(isAddressEqual(holder, OWNER), `ERC-8004 agent ${agentId} held by the owner`, holder);
  log(`ENSIP-28 owned accounts (filled by the Stage Manager in T5): ${view.ownedAccounts.map((c) => `chain ${c.chainId}: ${c.list.ok ? c.list.value.length : "malformed"}`).join(", ")}`);

  // The takeover timeline (T8a) through the logs RPC: the owner's term-0 write is there, unflagged.
  const timeline = await takeoverTimeline(client, STAGE, { logsClient, fromBlock: found.fromBlock });
  const term0 = timeline.find((e) => e.record.ok && e.record.value?.term === 0 && e.record.value.member === LEAD);
  check(
    term0 !== undefined && isAddressEqual(term0.sender, OWNER) && term0.flags.length === 0,
    "takeover timeline shows the bootstrap (term 0, sent by the owner)",
    `${timeline.length} on-stage write(s); term 0 in tx ${term0?.txHash ?? "none"}`,
  );

  // Member names resolve to their cast keys.
  for (const m of members) {
    const name = memberName(STAGE, m.label);
    const a = decodeEvmAddrBytes(await readAddr(client, name, 60n));
    check(a !== undefined && isAddressEqual(a, m.key), `${name} addr(60) = its cast key`, a ?? "(unset)");
  }

  // The members' resolver: found from chain (each member name), and nobody but the owner holds any role on it.
  // Every holder ever granted shows up in its EACRolesChanged logs; each one's current bitmap is read back.
  const membersRes = await findResolver(client, memberName(STAGE, members[0]!.label));
  for (const m of members.slice(1)) {
    const r2 = await findResolver(client, memberName(STAGE, m.label));
    check(isAddressEqual(r2, membersRes), `${memberName(STAGE, m.label)} shares the members' resolver`, r2);
  }
  check(
    !isAddressEqual(membersRes, spike.resolver) && (state.membersResolver === undefined || isAddressEqual(membersRes, state.membersResolver)),
    "member names use their own resolver, not the stage's",
    membersRes,
  );
  const roleLogs = await getLogsInChunks(
    (fromBlock, toBlock) =>
      getContractEvents(logsClient, { address: membersRes, abi: permissionedResolverAbi, eventName: "EACRolesChanged", fromBlock, toBlock, strict: true }),
    logsClient,
    await findDeployBlock(client, membersRes),
    "latest",
    DEFAULT_LOG_RANGE,
  );
  const pairs = [...new Map(roleLogs.map((l) => [`${l.args.resource}:${l.args.account}`, l.args] as const)).values()];
  const holders = await Promise.all(pairs.map(async (p) => ({ ...p, now: await readRoles(client, membersRes, p.resource, p.account) })));
  const others = holders.filter((h) => h.now !== 0n && !isAddressEqual(h.account, OWNER));
  check(
    others.length === 0 && holders.some((h) => h.now !== 0n && isAddressEqual(h.account, OWNER)),
    "only the owner holds roles on the members' resolver",
    others.length
      ? others.map((h) => `${h.account} ${hex(h.now)} on ${hex(h.resource)}`).join("; ")
      : `${roleLogs.length} role change(s) seen; owner holds ${holders.filter((h) => isAddressEqual(h.account, OWNER)).map((h) => hex(h.now)).join(", ")}`,
  );
  // Belt and braces (doesn't rely on logs): every other key we know holds nothing at root there.
  for (const [who, a] of [...members.map((m) => [m.label, m.key] as [string, Address]), ["stage manager", SM] as [string, Address]]) {
    const got = await readRoles(client, membersRes, ROOT_RESOURCE, a);
    if (got !== 0n) check(false, `${who} holds no root role on the members' resolver`, hex(got));
  }

  // Role bitmaps on the stage resolver, read on-chain.
  const r = (resource: bigint, a: Address) => readRoles(client, spike.resolver, resource, a);
  const resources: [string, bigint][] = [...CAST_KEYS.map((k) => [k, keyResource(k)] as [string, bigint]), ["ROOT", ROOT_RESOURCE]];
  const expect = async (who: string, a: Address, want: (k: string) => bigint) => {
    for (const [k, res] of resources) {
      const got = await r(res, a);
      log(`roles(${k}, ${a}) [${who}] = ${hex(got)}`);
      if (got !== want(k)) check(false, `${who} roles on ${k}`, `${hex(got)}, expected ${hex(want(k))}`);
    }
    const all = await Promise.all(resources.map(([, res]) => r(res, a)));
    if (all.every((got, i) => got === want(resources[i]![0]))) {
      check(true, `${who} role bitmap`, resources.map(([k], i) => `${k}=${hex(all[i]!)}`).join(" "));
    }
  };
  for (const m of members) await expect(`member ${m.label}`, m.key, (k) => (k === "ROOT" ? 0n : ROLE.SET_TEXT));
  await expect("stage manager", SM, (k) => (k === "ROOT" ? ROLE.SET_DATA : 0n));
  await expect("spike A", env.spikeA(), () => 0n);
  await expect("spike B", env.spikeB(), () => 0n);

  // Registry roles: nobody but the owner holds anything on the stage name or the member names.
  const stageToken = await readContract(client, { address: spike.userRegistry, abi: userRegistryAbi, functionName: "getState", args: [BigInt(labelhash(STAGE_LABEL))] });
  const outsiders: [string, Address][] = [...members.map((m) => [m.label, m.key] as [string, Address]), ["stage manager", SM], ["spike A", env.spikeA()], ["spike B", env.spikeB()]];
  for (const [who, a] of outsiders) {
    const onStage = await readContract(client, { address: spike.userRegistry, abi: userRegistryAbi, functionName: "roles", args: [stageToken.resource, a] });
    check(onStage === 0n, `${who} holds no registry role on ${STAGE}`, hex(onStage));
  }
  if (state.castRegistry) {
    for (const m of members) {
      const t = await readContract(client, { address: state.castRegistry, abi: userRegistryAbi, functionName: "getState", args: [BigInt(labelhash(m.label))] });
      const got = await readContract(client, { address: state.castRegistry, abi: userRegistryAbi, functionName: "roles", args: [t.resource, m.key] });
      check(got === 0n && isAddressEqual(t.latestOwner, OWNER), `${m.label} key holds no registry role on its own name (owner holds it)`, hex(got));
    }
  }

  // What the Stage Manager's root ROLE_SET_DATA can and can't do (DEVIATIONS step 9: still to show on Sepolia).
  const probe = privateKeyToAccount(generatePrivateKey()).address; // a fresh address, only used inside eth_calls
  const simulate = async (from: Address, data: Hex, allowed: boolean, what: string) => {
    try {
      await call(client, { account: from, to: spike.resolver, data });
      check(allowed, `${allowed ? "✓" : "✗"} ${what}`, allowed ? "allowed (eth_call)" : "UNEXPECTEDLY allowed");
    } catch (e) {
      const why = revertName(e);
      check(!allowed, `${allowed ? "✓" : "✗"} ${what}`, `${allowed ? "UNEXPECTEDLY refused" : "refused"}: ${why}`);
    }
  };
  const sepoliaId = BigInt(NET.chainId);
  await simulate(SM, setDataCall(STAGE, accountsKey(sepoliaId), encodeAccountList([probe])), true, `Stage Manager setData ${accountsKey(sepoliaId)}`);
  await simulate(SM, setDataCall(STAGE, proofKey(sepoliaId, probe), "0x01"), true, "Stage Manager setData on a never-written proof key");
  await simulate(SM, setTextCall(STAGE, ON_STAGE_KEY, "{}"), false, "Stage Manager setText understudy-on-stage");
  await simulate(
    SM,
    encodeFunctionData({ abi: permissionedResolverAbi, functionName: "grantSetterRoles", args: [setTextCall(STAGE, ON_STAGE_KEY, ""), SM] }),
    false,
    "Stage Manager grants itself a text key",
  );
  await simulate(
    SM,
    encodeFunctionData({ abi: permissionedResolverAbi, functionName: "grantRootRoles", args: [ROLE.SET_DATA, probe] }),
    false,
    "Stage Manager grants root SET_DATA to another account",
  );
  const lead = members[0]!.key;
  await simulate(lead, setTextCall(STAGE, ON_STAGE_KEY, "{}"), true, "lead setText understudy-on-stage");
  await simulate(lead, setTextCall(STAGE, AGENT_CONTEXT_KEY, "{}"), false, "lead setText agent-context");
  await simulate(lead, setDataCall(STAGE, accountsKey(sepoliaId), "0x"), false, `lead setData ${accountsKey(sepoliaId)}`);

  const failed = checks.filter((c) => !c.ok);
  log(failed.length ? `T3 DoD: ${failed.length} check(s) FAILED` : `T3 DoD: all ${checks.length} checks pass`);
  return failed.length === 0;
}

// ---------- main ----------

async function main() {
  const mode = process.argv[2] ?? "run";
  if (mode !== "run" && mode !== "verify") throw new Error(`unknown mode ${mode} (run | verify)`);
  if (mode === "run") {
    const { scribeExpiry } = await preflight();
    const registry = await castRegistry();
    const resolver = await membersResolver();
    await memberNames(registry, resolver, scribeExpiry);
    const agentId = await erc8004();
    await stageRecords(agentId);
    await roles();
    await firstLead();
  }
  const ok = await verify();
  process.exitCode = ok ? 0 : 1;
}

main().catch((e) => {
  log(`bootstrap stopped: ${(e as Error).message}`);
  process.exitCode = 1;
});
