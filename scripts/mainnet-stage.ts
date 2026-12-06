/**
 * T9 · Mainnet, records only. **Nothing reaches mainnet without Ivan's explicit "go".**
 *
 *   pnpm --filter @understudy/scripts mainnet plan setup [--deal]     # rehearse on the anvil fork; write the plan
 *   pnpm --filter @understudy/scripts mainnet send setup --go <hash>  # mainnet: only the approved plan's txs, in order
 *   pnpm --filter @understudy/scripts mainnet plan takeover [--url <https url>]
 *   pnpm --filter @understudy/scripts mainnet send takeover --go <hash>
 *   pnpm --filter @understudy/scripts mainnet verify [--fork]
 *   … send <phase> --go <hash> --fork   # dress rehearsal of the send against a fresh fork (no state written)
 *
 * How the go works. `plan` runs the whole phase against an anvil fork of mainnet (MAINNET_FORK_RPC_URL, loopback only)
 * and records every tx it sends there: sender, target, value, calldata and the decoded call. They go to
 * notes/mainnet-plan-<phase>.{json,md} with a hash of the (from, to, value, data) list. Ivan reads the plan and says
 * "go"; only then does `send … --go <hash>` run the same steps on mainnet, and its gate lets a tx through only if it is
 * byte-identical to the next unused entry of that plan. Anything else (a changed agentId, a new on-stage member, a
 * price change) is refused before broadcast and the phase must be planned again. `--deal` gives the owner ETH and
 * USDC on the fork only, to rehearse before it is funded.
 *
 * Setup: register <ns>.eth (commit → wait → register, fee in USDC), a UserRegistry for it, scribe.<ns>.eth with its
 * own PermissionedResolver, the cast members' names (own registry + owner-only resolver, addr(60) = cast key), the
 * ERC-8004 registration on mainnet, the owner records (agent-context, agent-endpoint[web], understudy-cast, ENSIP-25,
 * payment-preference = USDC on Base, addr(Base) = treasury), the cast roles (0x10 on exactly the three cast keys),
 * and term 0: the member on the Sepolia stage when the plan was made, at its URL. The Stage Manager gets no role.
 * Takeover: the owner sends the first in line a little ETH, and that member's key writes the takeover multicall.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  createPublicClient,
  createWalletClient,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  formatEther,
  formatGwei,
  formatUnits,
  getAddress,
  http,
  isAddressEqual,
  keccak256,
  parseEther,
  parseEventLogs,
  toHex,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
} from "viem";
import { generatePrivateKey, type PrivateKeyAccount } from "viem/accounts";
import {
  getBalance,
  getBlock,
  getBlockNumber,
  getChainId,
  getCode,
  getGasPrice,
  readContract,
  sendTransaction,
  simulateContract,
  waitForTransactionReceipt,
} from "viem/actions";
import { mainnet, sepolia } from "viem/chains";
import { labelhash } from "viem/ens";
import {
  CAST_KEYS,
  MainnetNotApproved,
  NETWORKS,
  ON_STAGE_KEY,
  ROLE,
  ROOT_RESOURCE,
  decodeEvmAddrBytes,
  discoverAgentRegistrations,
  dnsEncode,
  encodeOnStage,
  endpointKey,
  findResolver,
  grantCastRoles,
  keyResource,
  parseEndpoint,
  parseOnStage,
  permissionedResolverAbi,
  readAddr,
  readData,
  readRoles,
  readText,
  resolvePayment,
  resolveStage,
  sendTx,
  setTextCall,
  takeStage,
  takeoverTimeline,
  txUrl,
  type Logger,
  type MainnetGo,
  type OnStage,
} from "@understudy/ens";
import { erc8004IdentityAbi, ethRegistrarAbi, ethRegistryAbi, resolverInitAbi, userRegistryAbi, verifiableFactoryAbi } from "./lib/abi.js";
import { MEMBERS, ROOT, env, isLocalRpc, keyFrom, mainnetEnv } from "./lib/env.js";
import { ALL_ROLES, OWNER_SUBNAME_ROLES, WEB_URL, desiredStageRecords, memberName, recordCalls, registrationUri, saltFor } from "./lib/plan.js";

// ---------- arguments ----------

type Mode = "plan" | "send" | "verify";
type Phase = "setup" | "takeover";
const argv = process.argv.slice(2);
const mode = argv[0] as Mode;
if (!["plan", "send", "verify"].includes(mode)) throw new Error("usage: mainnet plan|send <setup|takeover> [--go <hash>] [--deal] | verify [--fork]");
const phase = (mode === "verify" ? "setup" : argv[1]) as Phase;
if (!["setup", "takeover"].includes(phase)) throw new Error("phase must be setup or takeover");
const opt = (n: string) => {
  const i = argv.indexOf(n);
  return i >= 0 ? argv[i + 1] : undefined;
};
/** plan always runs on the fork; send/verify do with --fork (a dress rehearsal of the real send against a fresh fork). */
const onFork = mode === "plan" || argv.includes("--fork");
/** A real mainnet send: the only run that may record chain facts in notes/mainnet-state.json. */
const realSend = mode === "send" && !onFork;
const RPC = onFork ? mainnetEnv.forkRpc() : mainnetEnv.rpc();
if (onFork && !isLocalRpc(RPC)) throw new Error(`the fork RPC must be loopback, got ${RPC}`);
if (!onFork && isLocalRpc(RPC)) throw new Error("MAINNET_RPC_URL is a loopback URL: real sends go to mainnet, rehearsals use MAINNET_FORK_RPC_URL");
if (argv.includes("--deal") && !onFork) throw new Error("--deal is for the fork only");

// ---------- setup ----------

const NET = NETWORKS.mainnet;
const LOG_FILE = resolve(ROOT, "notes", onFork ? "LOG-fork.md" : "LOG.md");
const STATE_FILE = resolve(ROOT, "notes/mainnet-state.json");
const planFile = (ext: "json" | "md") => resolve(ROOT, `notes/mainnet-plan-${phase}.${ext}`);

const log: Logger = (line) => {
  const shown = onFork ? line.replace(/https:\/\/etherscan\.io\/tx\/(0x[0-9a-fA-F]{64})/g, "local fork tx $1 (not on mainnet)") : line;
  appendFileSync(LOG_FILE, `- ${new Date().toISOString()} [T9${onFork ? " fork" : ""}] ${shown}\n`);
  console.log(shown);
};
const hex = (n: bigint) => `0x${n.toString(16)}`;
const nowSec = () => Math.floor(Date.now() / 1000);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const client = createPublicClient({ chain: mainnet, transport: http(RPC) });
const logsClient = onFork ? client : createPublicClient({ chain: mainnet, transport: http(mainnetEnv.logsRpc()) });
const sepoliaClient = createPublicClient({ chain: sepolia, transport: http(env.rpc()) });
const sepoliaLogs = createPublicClient({ chain: sepolia, transport: http(env.logsRpc()) });
const rawRpc = (method: string, params: unknown[] = []) =>
  (client as unknown as { request: (a: { method: string; params: unknown[] }) => Promise<unknown> }).request({ method, params });

const ownerAccount = mainnetEnv.owner();
const signerFor = (a: PrivateKeyAccount) => createWalletClient({ account: a, chain: mainnet, transport: http(RPC) });
const owner = signerFor(ownerAccount);
const OWNER = ownerAccount.address;

const LABEL = mainnetEnv.namespace();
const PARENT = `${LABEL}.eth`;
const STAGE_LABEL = "scribe";
const STAGE = `${STAGE_LABEL}.${PARENT}`;
const SEPOLIA_STAGE = process.env.STAGE_NAME || `scribe.${env.namespace()}.eth`;
const DURATION = BigInt(mainnetEnv.registerDays()) * 86400n;
const PAYMENT_CHAIN_ID = 8453;

const members = MEMBERS.map((m) => ({ label: m.label, priority: m.priority, account: keyFrom(m.keyVar) }));
const memberSpecs = members.map((m) => ({ label: m.label, priority: m.priority, key: m.account.address }));

// ---------- state (shared by the fork and mainnet: the plan's secret and fixed values must be the ones sent) ----------

type State = {
  secret?: Hex;
  /** Expiry given to scribe and the member names: ≤ the parent's, fixed when planning so the calldata matches. */
  subnameExpiry?: string;
  /** Term 0 on mainnet: the Sepolia stage when the setup was planned. */
  firstLead?: { label: string; url: string; since: number };
  takeover?: { label: string; url: string; since: number; expectedTerm: number; fund: string };
  /** Written only by real sends. */
  agentId?: string;
  resolverDeployBlock?: string;
};
const state: State = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, "utf8")) : {};
/** Plan parameters are saved in plan mode; chain facts (agentId, deploy block) only from real sends. */
const save = (what: "params" | "chain") => {
  if (what === "chain" && !realSend) return;
  const onDisk: State = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, "utf8")) : {};
  const out: State =
    what === "params"
      ? { ...onDisk, secret: state.secret, subnameExpiry: state.subnameExpiry, firstLead: state.firstLead, takeover: state.takeover }
      : { ...onDisk, agentId: state.agentId, resolverDeployBlock: state.resolverDeployBlock };
  writeFileSync(STATE_FILE, `${JSON.stringify(out, null, 2)}\n`, { mode: 0o600 });
};
/** In plan mode, fork-only facts live here and never reach the state file. */
let forkAgentId: bigint | undefined;
let forkDeployBlock: bigint | undefined;

// ---------- the go-gate ----------

type PlannedTx = { from: Address; to: Address; value: string; data: Hex; label: string; decoded: string[] };
const recorded: PlannedTx[] = [];
const canon = (t: Pick<PlannedTx, "from" | "to" | "value" | "data">) => ({
  from: t.from.toLowerCase(),
  to: t.to.toLowerCase(),
  value: t.value,
  data: t.data.toLowerCase(),
});
const planHash = (txs: PlannedTx[]) => keccak256(toHex(JSON.stringify(txs.map(canon))));

let approved: PlannedTx[] | undefined;
let cursor = 0;
if (mode === "send") {
  const go = opt("--go");
  if (!go) throw new Error("send needs --go <plan hash>: the hash Ivan approved");
  if (!existsSync(planFile("json"))) throw new Error(`no plan at ${planFile("json")}: run plan ${phase} first`);
  const plan = JSON.parse(readFileSync(planFile("json"), "utf8")) as { hash: Hex; txs: PlannedTx[] };
  if (planHash(plan.txs) !== plan.hash) throw new Error("the plan file's hash does not match its txs: it was edited");
  if (plan.hash.toLowerCase() !== go.toLowerCase()) throw new Error(`--go ${go} is not the hash of the current plan (${plan.hash})`);
  approved = plan.txs;
}

async function gasGuard() {
  if (onFork) return;
  const gp = await getGasPrice(client);
  const max = mainnetEnv.maxGwei();
  if (Number(formatGwei(gp)) > max) throw new Error(`gas price ${formatGwei(gp)} gwei is above MAINNET_MAX_GWEI ${max}: waiting is cheaper`);
}

async function goGate(tx: PlannedTx): Promise<boolean> {
  if (mode === "plan") {
    recorded.push(tx);
    return true;
  }
  if (mode !== "send" || !approved) return false;
  await gasGuard();
  const want = JSON.stringify(canon(tx));
  const i = approved.findIndex((t, j) => j >= cursor && JSON.stringify(canon(t)) === want);
  if (i < 0) {
    log(`⛔ not in the approved plan, NOT sent: ${tx.label}`);
    for (const l of tx.decoded) console.log(`    ${l}`);
    return false;
  }
  if (i > cursor) log(`plan entries ${cursor + 1}–${i} were already on chain; continuing at entry ${i + 1}`);
  cursor = i + 1;
  log(`plan entry ${i + 1}/${approved.length} matches: ${tx.label}`);
  return true;
}
const mainnetGo: MainnetGo = (p) => goGate({ from: p.from, to: p.to, value: "0", data: p.data, label: p.label, decoded: p.decoded });

const send = (to: Address, data: Hex, label: string, abi?: Parameters<typeof sendTx>[2]["abi"]) =>
  sendTx(client, owner, { to, data, label, abi }, { log, mainnetGo });

async function sendValue(to: Address, value: bigint, label: string) {
  const tx: PlannedTx = { from: OWNER, to, value: value.toString(), data: "0x", label, decoded: [`transfer ${formatEther(value)} ETH to ${to}`] };
  if (!(await goGate(tx))) throw new MainnetNotApproved(label, "not in the approved plan");
  const hash = await sendTransaction(owner, { account: ownerAccount, chain: mainnet, to, value });
  const r = await waitForTransactionReceipt(client, { hash });
  if (r.status !== "success") throw new Error(`${label}: reverted ${hash}`);
  log(`✅ ${label} — ${OWNER} — ${txUrl(NET, hash)}`);
}

const hasCode = async (a: Address) => ((await getCode(client, { address: a })) ?? "0x") !== "0x";
const predict = (salt: bigint) =>
  readContract(client, { address: NET.verifiableFactory, abi: verifiableFactoryAbi, functionName: "predictProxyAddress", args: [OWNER, salt] });

// ---------- preflight ----------

async function preflight() {
  const chainId = await getChainId(client);
  if (chainId !== 1) throw new Error(`expected chain 1, RPC is ${chainId}`);
  if (onFork) {
    const v = String(await rawRpc("web3_clientVersion"));
    if (!v.toLowerCase().startsWith("anvil")) throw new Error(`the fork RPC is not anvil (${v}): refusing to rehearse there`);
  }
  log(`T9 ${mode} ${phase} for ${STAGE} on ${onFork ? `an anvil fork of mainnet (block ${await getBlockNumber(client)})` : "MAINNET"} — owner ${OWNER}`);
  if (await hasCode(OWNER)) throw new Error("the mainnet owner has code (EIP-7702?): ENSv2 mints names as ERC-1155 to plain EOAs only");
  const treasury = mainnetEnv.treasury();
  const all: [string, Address][] = [["owner", OWNER], ...memberSpecs.map((m) => [m.label, m.key] as [string, Address]), ["stage manager", env.stageManager().address], ["treasury", treasury]];
  for (const [i, [n, a]] of all.entries()) {
    const dup = all.findIndex(([, b]) => isAddressEqual(a, b));
    if (dup !== i) throw new Error(`${n} and ${all[dup]![0]} are the same address`);
  }
  const usdc = mainnetEnv.registrationToken();
  const [eth, bal, sym] = await Promise.all([
    getBalance(client, { address: OWNER }),
    readContract(client, { address: usdc, abi: erc20Abi, functionName: "balanceOf", args: [OWNER] }),
    readContract(client, { address: usdc, abi: erc20Abi, functionName: "symbol" }),
  ]);
  log(`owner balance ${formatEther(eth)} ETH, ${formatUnits(bal, 6)} ${sym}; gas ${formatGwei(await getGasPrice(client))} gwei; treasury (Base) ${treasury}`);
}

/** Fork only: give the owner ETH and USDC so the plan can be rehearsed before Ivan funds it. */
async function deal() {
  await rawRpc("anvil_setBalance", [OWNER, toHex(parseEther("1"))]);
  const usdc = mainnetEnv.registrationToken();
  // FiatToken v2: balances mapping at slot 9.
  const slot = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [OWNER, 9n]));
  await rawRpc("anvil_setStorageAt", [usdc, slot, toHex(100_000_000n, { size: 32 })]);
  const bal = await readContract(client, { address: usdc, abi: erc20Abi, functionName: "balanceOf", args: [OWNER] });
  if (bal !== 100_000_000n) throw new Error("could not deal USDC on the fork");
  log("fork only: dealt the owner 1 ETH and 100 USDC");
}

// ---------- setup 1: register <ns>.eth ----------

async function registerName() {
  const id = BigInt(labelhash(LABEL));
  const st = await readContract(client, { address: NET.ethRegistry, abi: ethRegistryAbi, functionName: "getState", args: [id] });
  if (isAddressEqual(st.latestOwner, OWNER) && st.expiry > BigInt(nowSec())) {
    log(`${PARENT} already registered to the owner (expiry ${new Date(Number(st.expiry) * 1000).toISOString()})`);
    return st.expiry;
  }
  const avail = await readContract(client, { address: NET.ethRegistrar, abi: ethRegistrarAbi, functionName: "isAvailable", args: [LABEL] });
  if (!avail) throw new Error(`${PARENT} is not available on mainnet: stop and report`);
  const token = mainnetEnv.registrationToken();
  const [base, premium] = await readContract(client, { address: NET.ethRegistrar, abi: ethRegistrarAbi, functionName: "getRegisterPrice", args: [LABEL, DURATION, token] });
  const total = base + premium;
  log(`${PARENT}: ${DURATION / 86400n} days for ${formatUnits(total, 6)} USDC (base ${base}, premium ${premium})`);
  const bal = await readContract(client, { address: token, abi: erc20Abi, functionName: "balanceOf", args: [OWNER] });
  if (bal < total) throw new Error(`owner holds ${formatUnits(bal, 6)} USDC, needs ${formatUnits(total, 6)}: fund it`);
  const allowance = await readContract(client, { address: token, abi: erc20Abi, functionName: "allowance", args: [OWNER, NET.ethRegistrar] });
  if (allowance < total) {
    await send(token, encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [NET.ethRegistrar, total] }), `approve ${formatUnits(total, 6)} USDC to the ETHRegistrar`, erc20Abi);
  }
  const secret = state.secret!;
  const commitment = await readContract(client, {
    address: NET.ethRegistrar, abi: ethRegistrarAbi, functionName: "makeCommitment",
    args: [LABEL, OWNER, secret, zeroAddress, zeroAddress, DURATION, zeroHash],
  });
  const [minAge, maxAge] = await Promise.all([
    readContract(client, { address: NET.ethRegistrar, abi: ethRegistrarAbi, functionName: "MIN_COMMITMENT_AGE" }),
    readContract(client, { address: NET.ethRegistrar, abi: ethRegistrarAbi, functionName: "MAX_COMMITMENT_AGE" }),
  ]);
  let at = await readContract(client, { address: NET.ethRegistrar, abi: ethRegistrarAbi, functionName: "commitmentAt", args: [commitment] });
  const head = async () => (await getBlock(client, { blockTag: "latest" })).timestamp;
  if (at !== 0n && (await head()) > at + maxAge) throw new Error("the commitment is older than MAX_COMMITMENT_AGE: plan again with a new secret");
  if (at === 0n) {
    await send(NET.ethRegistrar, encodeFunctionData({ abi: ethRegistrarAbi, functionName: "commit", args: [commitment] }), `commit ${PARENT}`, ethRegistrarAbi);
    at = await readContract(client, { address: NET.ethRegistrar, abi: ethRegistrarAbi, functionName: "commitmentAt", args: [commitment] });
  }
  for (;;) {
    const t = await head();
    if (t >= at + minAge + 5n) break;
    if (onFork) {
      await rawRpc("evm_increaseTime", [Number(at + minAge + 5n - t)]);
      await rawRpc("evm_mine");
      continue;
    }
    console.log(`waiting for the commitment to age: ${at + minAge + 5n - t}s`);
    await sleep(10_000);
  }
  await send(
    NET.ethRegistrar,
    encodeFunctionData({ abi: ethRegistrarAbi, functionName: "register", args: [LABEL, OWNER, secret, zeroAddress, zeroAddress, DURATION, token, zeroHash] }),
    `register ${PARENT} (${DURATION / 86400n} days)`,
    ethRegistrarAbi,
  );
  const after = await readContract(client, { address: NET.ethRegistry, abi: ethRegistryAbi, functionName: "getState", args: [id] });
  if (!isAddressEqual(after.latestOwner, OWNER)) throw new Error(`${PARENT} owner is ${after.latestOwner} after register`);
  log(`${PARENT} owner ${after.latestOwner}, expiry ${new Date(Number(after.expiry) * 1000).toISOString()}`);
  return after.expiry;
}

// ---------- setup 2: <ns>.eth's registry, scribe.<ns>.eth and its own resolver ----------

async function deployProxy(impl: Address, salt: bigint, init: Hex, label: string) {
  const predicted = await predict(salt);
  if (!(await hasCode(predicted))) {
    const r = await send(NET.verifiableFactory, encodeFunctionData({ abi: verifiableFactoryAbi, functionName: "deployProxy", args: [impl, salt, init] }), label, verifiableFactoryAbi);
    return { address: predicted, block: r.blockNumber };
  }
  return { address: predicted, block: undefined };
}

async function stageName(parentExpiry: bigint) {
  const expiry = BigInt(state.subnameExpiry!);
  if (expiry > parentExpiry) throw new Error(`planned subname expiry ${expiry} is after ${PARENT}'s ${parentExpiry}: plan again`);
  const userInit = encodeFunctionData({ abi: userRegistryAbi, functionName: "initialize", args: [[{ account: OWNER, roleBitmap: ALL_ROLES }]] });
  const reg = await deployProxy(NET.userRegistryImpl, saltFor("UserRegistry", PARENT), userInit, `deploy UserRegistry for ${PARENT}`);
  const current = await readContract(client, { address: NET.ethRegistry, abi: ethRegistryAbi, functionName: "getSubregistry", args: [LABEL] });
  if (!isAddressEqual(current, reg.address)) {
    if (!isAddressEqual(current, zeroAddress)) throw new Error(`${PARENT} has subregistry ${current}, not ours ${reg.address}: stop and report`);
    await send(NET.ethRegistry, encodeFunctionData({ abi: ethRegistryAbi, functionName: "setSubregistry", args: [BigInt(labelhash(LABEL)), reg.address] }), `setSubregistry ${PARENT} → ${reg.address}`, ethRegistryAbi);
  }

  const resInit = encodeFunctionData({ abi: resolverInitAbi, functionName: "initialize", args: [[{ account: OWNER, roleBitmap: ALL_ROLES }], []] });
  const res = await deployProxy(NET.permissionedResolverImpl, saltFor("PermissionedResolver", STAGE), resInit, `deploy PermissionedResolver for ${STAGE}`);
  if (res.block !== undefined) {
    if (realSend) {
      state.resolverDeployBlock = res.block.toString();
      save("chain");
    } else forkDeployBlock = res.block;
  }

  const id = BigInt(labelhash(STAGE_LABEL));
  const st = await readContract(client, { address: reg.address, abi: userRegistryAbi, functionName: "getState", args: [id] });
  if (st.expiry <= BigInt(nowSec())) {
    await send(
      reg.address,
      encodeFunctionData({ abi: userRegistryAbi, functionName: "register", args: [STAGE_LABEL, OWNER, zeroAddress, res.address, OWNER_SUBNAME_ROLES, expiry] }),
      `register ${STAGE} (resolver ${res.address})`,
      userRegistryAbi,
    );
  } else if (!isAddressEqual(st.latestOwner, OWNER)) throw new Error(`${STAGE} is owned by ${st.latestOwner}: stop and report`);
  const r = await readContract(client, { address: reg.address, abi: userRegistryAbi, functionName: "getResolver", args: [STAGE_LABEL] });
  if (!isAddressEqual(r, res.address)) {
    await send(reg.address, encodeFunctionData({ abi: userRegistryAbi, functionName: "setResolver", args: [id, res.address] }), `setResolver ${STAGE}`, userRegistryAbi);
  }
  const found = await findResolver(client, STAGE);
  if (!isAddressEqual(found, res.address)) throw new Error(`UniversalResolverV2 finds ${found} for ${STAGE}, expected ${res.address}`);
  log(`${STAGE}: registry ${reg.address}, own PermissionedResolver ${res.address}`);
  return { stageRegistry: reg.address, resolver: res.address, expiry };
}

// ---------- setup 3: the cast members' names ----------

async function memberNames(stageRegistry: Address, expiry: bigint) {
  const userInit = encodeFunctionData({ abi: userRegistryAbi, functionName: "initialize", args: [[{ account: OWNER, roleBitmap: ALL_ROLES }]] });
  const castReg = await deployProxy(NET.userRegistryImpl, saltFor("UserRegistry", STAGE), userInit, `deploy UserRegistry for the cast names under ${STAGE}`);
  const current = await readContract(client, { address: stageRegistry, abi: userRegistryAbi, functionName: "getSubregistry", args: [STAGE_LABEL] });
  if (!isAddressEqual(current, castReg.address)) {
    if (!isAddressEqual(current, zeroAddress)) throw new Error(`${STAGE} has subregistry ${current}, not ours: stop and report`);
    await send(stageRegistry, encodeFunctionData({ abi: userRegistryAbi, functionName: "setSubregistry", args: [BigInt(labelhash(STAGE_LABEL)), castReg.address] }), `setSubregistry ${STAGE} → ${castReg.address}`, userRegistryAbi);
  }
  const resInit = encodeFunctionData({ abi: resolverInitAbi, functionName: "initialize", args: [[{ account: OWNER, roleBitmap: ALL_ROLES }], []] });
  const membersRes = await deployProxy(NET.permissionedResolverImpl, saltFor("PermissionedResolver", `members.${STAGE}`), resInit, "deploy PermissionedResolver for the cast member names");

  for (const m of memberSpecs) {
    const name = memberName(STAGE, m.label);
    const st = await readContract(client, { address: castReg.address, abi: userRegistryAbi, functionName: "getState", args: [BigInt(labelhash(m.label))] });
    if (st.expiry <= BigInt(nowSec())) {
      await send(
        castReg.address,
        encodeFunctionData({ abi: userRegistryAbi, functionName: "register", args: [m.label, OWNER, zeroAddress, membersRes.address, OWNER_SUBNAME_ROLES, expiry] }),
        `register ${name}`,
        userRegistryAbi,
      );
    } else if (!isAddressEqual(st.latestOwner, OWNER)) throw new Error(`${name} is owned by ${st.latestOwner}: stop and report`);
  }
  const calls: Hex[] = [];
  for (const m of memberSpecs) {
    const name = memberName(STAGE, m.label);
    const cur = decodeEvmAddrBytes(await readAddr(client, name, 60n));
    if (cur && isAddressEqual(cur, m.key)) continue;
    calls.push(encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setAddress", args: [dnsEncode(name), 60n, m.key.toLowerCase() as Hex] }));
  }
  if (calls.length) {
    await send(membersRes.address, encodeFunctionData({ abi: permissionedResolverAbi, functionName: "multicall", args: [calls] }), `set addr(60) of ${calls.length} cast member name(s) to their cast keys`);
  }
  log(`member names: registry ${castReg.address}, owner-only resolver ${membersRes.address}`);
}

// ---------- setup 4: ERC-8004 on mainnet ----------

async function erc8004(): Promise<bigint> {
  const registry = NET.erc8004Identity;
  const uriFor = (agentId: bigint) => registrationUri({ stageName: STAGE, chainId: NET.chainId, registry, agentId, webUrl: WEB_URL });
  let agentId = state.agentId ? BigInt(state.agentId) : forkAgentId;
  if (agentId !== undefined) {
    const holder = await readContract(client, { address: registry, abi: erc8004IdentityAbi, functionName: "ownerOf", args: [agentId] });
    if (!isAddressEqual(holder, OWNER)) throw new Error(`ERC-8004 agent ${agentId} is held by ${holder}: stop and report`);
  } else {
    const { result: predicted } = await simulateContract(client, { account: OWNER, address: registry, abi: erc8004IdentityAbi, functionName: "register", args: [uriFor(0n)] });
    const receipt = await send(registry, encodeFunctionData({ abi: erc8004IdentityAbi, functionName: "register", args: [uriFor(predicted)] }), `ERC-8004 register ${STAGE} (expected agentId ${predicted})`, erc8004IdentityAbi);
    const [ev] = parseEventLogs({ abi: erc8004IdentityAbi, eventName: "Registered", logs: receipt.logs }).filter((l) => isAddressEqual(l.address, registry));
    if (!ev) throw new Error("ERC-8004 register: no Registered event");
    agentId = ev.args.agentId;
    if (realSend) {
      state.agentId = agentId.toString();
      save("chain");
    } else forkAgentId = agentId;
    log(`ERC-8004 mainnet: agentId ${agentId} in ${registry}`);
  }
  const want = uriFor(agentId);
  const have = await readContract(client, { address: registry, abi: erc8004IdentityAbi, functionName: "tokenURI", args: [agentId] });
  if (have !== want) {
    await send(registry, encodeFunctionData({ abi: erc8004IdentityAbi, functionName: "setAgentURI", args: [agentId, want] }), `ERC-8004 setAgentURI ${agentId}`, erc8004IdentityAbi);
  }
  return agentId;
}

// ---------- setup 5–7: owner records, cast roles, term 0 ----------

async function stageRecords(resolver: Address, agentId: bigint) {
  const desired = desiredStageRecords({
    stageName: STAGE,
    members: memberSpecs,
    treasury: mainnetEnv.treasury(),
    paymentChainId: PAYMENT_CHAIN_ID,
    paymentToken: mainnetEnv.usdcBase(),
    agent: { chainId: NET.chainId, registry: NET.erc8004Identity, agentId },
    webUrl: WEB_URL,
  });
  const texts = new Map(await Promise.all(desired.texts.map(async ([k]) => [k, await readText(client, STAGE, k)] as const)));
  const data = new Map(await Promise.all(desired.data.map(async ([k]) => [k, await readData(client, STAGE, k)] as const)));
  const addrs = new Map(await Promise.all(desired.addrs.map(async ([c]) => [c, await readAddr(client, STAGE, c)] as const)));
  const { calls, changes } = recordCalls(STAGE, desired, { text: (k) => texts.get(k) ?? "", data: (k) => data.get(k) ?? "0x", addr: (c) => addrs.get(c) ?? "0x" });
  for (const c of changes) log(`owner record on ${STAGE}: ${c}`);
  if (calls.length) await send(resolver, encodeFunctionData({ abi: permissionedResolverAbi, functionName: "multicall", args: [calls] }), `owner records on ${STAGE} (${calls.length} change(s))`);
}

/** Read once when planning: who is on the Sepolia stage, at which URL, since when. Mainnet's term 0 mirrors it. */
async function sepoliaLead() {
  const view = await resolveStage(sepoliaClient, SEPOLIA_STAGE);
  const on = view.onStage.ok ? view.onStage.value : undefined;
  if (!on) throw new Error(`nobody is on the Sepolia stage (${view.onStage.raw}): stop and report`);
  const label = on.member.endsWith(`.${SEPOLIA_STAGE}`) ? on.member.slice(0, -SEPOLIA_STAGE.length - 1) : "";
  if (!members.some((m) => m.label === label)) throw new Error(`Sepolia on-stage member ${on.member} is not lead/u1/u2`);
  const url = view.endpoints.mcp.ok ? view.endpoints.mcp.url : undefined;
  if (!url || !url.startsWith("https://")) throw new Error(`Sepolia agent-endpoint[mcp] is not a hosted https URL: ${url}`);
  return { label, url, since: on.since };
}

async function firstLead(resolver: Address) {
  const cur = parseOnStage(await readText(client, STAGE, ON_STAGE_KEY));
  if (!cur.ok) throw new Error(`understudy-on-stage is malformed on mainnet (${cur.reason}): stop and report`);
  if (cur.value) {
    log(`mainnet on stage already: ${cur.value.member} term ${cur.value.term}`);
    return;
  }
  const fl = state.firstLead!;
  const record: OnStage = {
    member: memberName(STAGE, fl.label),
    term: 0,
    since: fl.since,
    reason: "Bootstrap: the owner puts the member on the Sepolia stage on the mainnet stage (records only).",
  };
  await send(
    resolver,
    encodeFunctionData({ abi: permissionedResolverAbi, functionName: "multicall", args: [[setTextCall(STAGE, endpointKey("mcp"), fl.url), setTextCall(STAGE, ON_STAGE_KEY, encodeOnStage(record))]] }),
    `term 0 on mainnet: ${record.member} at ${fl.url}`,
  );
}

async function setup() {
  if (mode === "plan") {
    state.secret ??= generatePrivateKey(); // 32 random bytes for the commitment, not a key
    const st = await readContract(client, { address: NET.ethRegistry, abi: ethRegistryAbi, functionName: "getState", args: [BigInt(labelhash(LABEL))] });
    const ours = isAddressEqual(st.latestOwner, OWNER) && st.expiry > BigInt(nowSec());
    state.subnameExpiry = (ours ? st.expiry : BigInt(nowSec()) + DURATION - 3600n).toString();
    state.firstLead = await sepoliaLead();
    save("params");
    log(`plan parameters: subname expiry ${new Date(Number(state.subnameExpiry) * 1000).toISOString()}, term 0 = ${state.firstLead.label} at ${state.firstLead.url}`);
  }
  if (!state.secret || !state.subnameExpiry || !state.firstLead) throw new Error("notes/mainnet-state.json lacks the plan parameters: run plan setup");
  const parentExpiry = await registerName();
  const { stageRegistry, resolver, expiry } = await stageName(parentExpiry);
  await memberNames(stageRegistry, expiry);
  const agentId = await erc8004();
  await stageRecords(resolver, agentId);
  for (const m of memberSpecs) await grantCastRoles({ client, owner, name: STAGE, member: m.key, log, mainnetGo });
  await firstLead(resolver);
}

// ---------- takeover (one, by hand) ----------

/** The URL a member last wrote to agent-endpoint[mcp] on Sepolia, from its own takeover txs. */
async function memberUrlOnSepolia(label: string): Promise<string | undefined> {
  const member = members.find((m) => m.label === label)!;
  const tl = await takeoverTimeline(sepoliaClient, SEPOLIA_STAGE, { logsClient: sepoliaLogs });
  const mine = tl.filter((e) => e.record.ok && e.record.value?.member === memberName(SEPOLIA_STAGE, label) && isAddressEqual(e.sender, member.account.address) && e.endpoint?.startsWith("https://"));
  return mine.at(-1)?.endpoint;
}

async function takeover() {
  const view = await resolveStage(client, STAGE);
  const on = view.onStage.ok ? view.onStage.value : undefined;
  if (!on) throw new Error("nobody is on the mainnet stage: run setup first");
  if (mode === "plan") {
    const next = view.line?.[0];
    if (!next) throw new Error("no line of understudies on mainnet");
    const label = next.slice(0, -STAGE.length - 1);
    const url = opt("--url") ?? (await memberUrlOnSepolia(label));
    const ep = url ? parseEndpoint(url) : undefined;
    if (!url || !ep?.ok || !url.startsWith("https://")) throw new Error(`no hosted https URL for ${label}: pass --url`);
    try {
      const h = await fetch(new URL("/health", url), { signal: AbortSignal.timeout(5000) });
      log(`${label} ${url}: /health ${h.status}`);
    } catch (e) {
      log(`warning: ${label} ${url} /health did not answer (${(e as Error).message})`);
    }
    // Enough for ~3× a takeover multicall (~0.75M gas) at today's price, at least 0.0005 ETH.
    const gp = await getGasPrice(client);
    const fund = [parseEther("0.0005"), 750_000n * gp * 3n].reduce((a, b) => (a > b ? a : b));
    state.takeover = { label, url, since: nowSec() - 5, expectedTerm: on.term, fund: fund.toString() };
    save("params");
    log(`plan: ${memberName(STAGE, label)} takes the mainnet stage from ${on.member} (term ${on.term} → ${on.term + 1}) at ${url}`);
  }
  const t = state.takeover;
  if (!t) throw new Error("notes/mainnet-state.json has no takeover plan: run plan takeover");
  const m = members.find((x) => x.label === t.label)!;
  const fund = BigInt(t.fund);
  const bal = await getBalance(client, { address: m.account.address });
  if (bal < fund) await sendValue(m.account.address, fund - bal, `fund ${t.label} key ${m.account.address} for the mainnet takeover`);
  const res = await takeStage({
    client,
    signer: signerFor(m.account),
    name: STAGE,
    member: memberName(STAGE, t.label),
    url: t.url,
    expectedTerm: t.expectedTerm,
    since: t.since,
    reason: `Mainnet takeover by hand for the demo (T9): ${t.label} takes the stage; live failover runs on Sepolia.`,
    log,
    mainnetGo,
  });
  log(`takeover: ${res.outcome}${res.outcome === "stood-down" ? ` (${res.why})` : ` — term ${res.wrote.term}`}`);
  if (res.outcome !== "won") throw new Error("the mainnet takeover did not land");
}

// ---------- verify ----------

async function verify(): Promise<boolean> {
  let failed = 0;
  const check = (ok: boolean, what: string, detail = "") => {
    if (!ok) failed++;
    log(`${ok ? "✅" : "❌"} ${what}${detail ? ` — ${detail}` : ""}`);
  };
  // On a fork run that didn't deploy the resolver, scan the last blocks only: older ones belong to the upstream RPC.
  const fromBlock =
    (state.resolverDeployBlock && !onFork ? BigInt(state.resolverDeployBlock) : forkDeployBlock) ??
    (onFork ? (await getBlockNumber(client)) - 500n : undefined);
  // The agentId from chain (the resolver's agent-registration[...] logs), cross-checked with the state file.
  const found = await discoverAgentRegistrations(client, STAGE, { logsClient, fromBlock });
  const ours = found.registrations.filter((r) => BigInt(r.chainId) === 1n && isAddressEqual(r.registry, NET.erc8004Identity));
  const known = (onFork ? forkAgentId?.toString() : state.agentId) ?? undefined;
  check(ours.length === 1 && (known === undefined || ours[0]!.agentId === known), "ERC-8004 agentId discovered from the resolver's logs", `${ours.map((r) => r.agentId).join(", ") || "none"}${known ? ` (expected ${known})` : ""}`);
  const agentId = ours[0]?.agentId;
  const view = await resolveStage(client, STAGE, { agentRegistrations: found.registrations });
  const resolver = await findResolver(client, STAGE);
  check(view.context.role.ok && view.context.role.value !== undefined, "agent-context: the role parses", view.context.role.ok ? view.context.role.value?.name : view.context.role.reason);
  check(view.endpoints.web.ok && view.endpoints.web.url === WEB_URL, "agent-endpoint[web]", JSON.stringify(view.endpoints.web));
  check(view.endpoints.mcp.ok && view.endpoints.mcp.url !== undefined, "agent-endpoint[mcp]", JSON.stringify(view.endpoints.mcp));
  check(view.onStage.ok && view.onStage.value !== undefined, "understudy-on-stage", view.onStage.raw);
  check(view.cast.ok && JSON.stringify(view.cast.value.map((c) => c.member)) === JSON.stringify(memberSpecs.map((m) => memberName(STAGE, m.label))), "understudy-cast", view.cast.raw);
  check(view.payment.preference.ok, "payment-preference (ENSIP-31) decodes", view.payment.raw);
  const pay = await resolvePayment(client, STAGE, [{ chainId: BigInt(PAYMENT_CHAIN_ID), token: mainnetEnv.usdcBase() }]);
  check(isAddressEqual(pay.payTo, mainnetEnv.treasury()) && pay.token !== undefined && isAddressEqual(pay.token, mainnetEnv.usdcBase()), "pay by name: USDC on Base → treasury", `${pay.token} on ${pay.chainId} → ${pay.payTo}`);
  const reg = view.registrations.find((r) => r.agentId === agentId);
  check(reg?.verified === true, "ENSIP-25 verified both ways (mainnet ERC-8004)", reg ? `${reg.key}; registry side ${reg.registrySide.ok ? "ok" : reg.registrySide.reason}` : "no agentId");
  if (fromBlock !== undefined) {
    const tl = await takeoverTimeline(client, STAGE, { logsClient, fromBlock });
    check(tl.length > 0, "takeover timeline reads from mainnet logs", `${tl.length} on-stage write(s)`);
  }
  log(`ENSIP-28 owned accounts on mainnet: ${view.ownedAccounts.map((c) => `chain ${c.chainId}: ${c.list.ok ? c.list.value.length : "malformed"}`).join(", ") || "none (records only: no rotation on mainnet)"}`);
  for (const m of memberSpecs) {
    const name = memberName(STAGE, m.label);
    const a = decodeEvmAddrBytes(await readAddr(client, name, 60n));
    check(a !== undefined && isAddressEqual(a, m.key), `${name} addr(60) = its cast key`, a ?? "(unset)");
    const bits = await Promise.all([...CAST_KEYS.map((k) => readRoles(client, resolver, keyResource(k), m.key)), readRoles(client, resolver, ROOT_RESOURCE, m.key)]);
    check(bits.slice(0, 3).every((b) => b === ROLE.SET_TEXT) && bits[3] === 0n, `${m.label} roles: 0x10 on the cast keys, 0x0 at root`, bits.map(hex).join(" "));
  }
  const sm = env.stageManager().address;
  const smBits = await Promise.all([...CAST_KEYS.map((k) => readRoles(client, resolver, keyResource(k), sm)), readRoles(client, resolver, ROOT_RESOURCE, sm)]);
  check(smBits.every((b) => b === 0n), "Stage Manager holds no role on mainnet", smBits.map(hex).join(" "));
  log(failed ? `T9 verify: ${failed} check(s) FAILED` : "T9 verify: all checks pass");
  return failed === 0;
}

// ---------- the plan files ----------

function writePlan() {
  const hash = planHash(recorded);
  writeFileSync(planFile("json"), `${JSON.stringify({ phase, stage: STAGE, createdAt: new Date().toISOString(), hash, txs: recorded }, null, 2)}\n`);
  const md = [
    `# T9 mainnet plan — ${phase} — ${STAGE}`,
    "",
    `Rehearsed on an anvil fork of mainnet, ${new Date().toISOString()}. **Plan hash \`${hash}\`.**`,
    `Sent only with \`pnpm --filter @understudy/scripts mainnet send ${phase} --go ${hash}\` after Ivan's "go"; any tx that`,
    "differs from an entry below is refused before broadcast.",
    "",
    ...recorded.flatMap((t, i) => [
      `## ${i + 1}. ${t.label}`,
      `- from \`${t.from}\` → to \`${t.to}\`${t.value !== "0" ? `, value ${formatEther(BigInt(t.value))} ETH` : ""}`,
      "```",
      ...t.decoded,
      "```",
      `<details><summary>calldata (${(t.data.length - 2) / 2} bytes)</summary>`,
      "",
      `\`${t.data}\``,
      "",
      "</details>",
      "",
    ]),
  ].join("\n");
  writeFileSync(planFile("md"), md);
  log(`plan ${phase}: ${recorded.length} tx(s), hash ${hash} → notes/mainnet-plan-${phase}.md`);
}

// ---------- main ----------

async function main() {
  await preflight();
  if (mode === "verify") {
    process.exitCode = (await verify()) ? 0 : 1;
    return;
  }
  if (argv.includes("--deal")) await deal();
  if (phase === "setup") await setup();
  else await takeover();
  if (mode === "plan") {
    writePlan();
    await verify();
  } else {
    log(`send ${phase}: done, ${cursor}/${approved!.length} plan entries used`);
    await verify();
  }
}

main().catch((e) => {
  log(`mainnet ${mode} ${phase} stopped: ${(e as Error).message}`);
  process.exitCode = 1;
});
