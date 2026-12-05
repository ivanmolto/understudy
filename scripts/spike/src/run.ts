/**
 * T0 spike — run one step at a time: `pnpm spike <status|1|2|...|9|refuse|retire>`.
 * Steps are idempotent where they spend gas; state lives in notes/spike-state.json (gitignored).
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  encodeFunctionData,
  erc20Abi,
  formatEther,
  getAddress,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { labelhash } from "viem/ens";
import { ethRegistrarAbi } from "./abi/ETHRegistrar.js";
import { ethRegistryAbi } from "./abi/ETHRegistry.js";
import { userRegistryImplAbi } from "./abi/UserRegistryImpl.js";
import { permissionedResolverImplAbi } from "./abi/PermissionedResolverImpl.js";
import { verifiableFactoryAbi } from "./abi/VerifiableFactory.js";
import { mockUSDCAbi } from "./abi/MockUSDC.js";
import {
  decodePaymentPreference,
  encodePaymentPreference,
  evmAddress,
  evmChainId,
  evmCoinType,
  evmInterop,
  pickEntry,
} from "./codec.js";
import {
  ADDR,
  ALL_ROLES,
  BASE_SEPOLIA_CHAIN_ID,
  CAST_KEYS,
  OWNER_SUBNAME_ROLES,
  RROLE,
  SEPOLIA_CHAIN_ID,
  dns,
  expectAllowed,
  expectRevert,
  hasCode,
  hex,
  keyResource,
  pub,
  read,
  saltFor,
  send,
  sendExpectingRevert,
  type Call,
} from "./ens.js";
import { env, ROOT } from "./env.js";
import { log } from "./log.js";

// ---------- state ----------
type State = { secret?: Hex; userRegistry?: Address; resolver?: Address };
const STATE_FILE = resolve(ROOT, process.env.SPIKE_TAG ? `notes/spike-state-${process.env.SPIKE_TAG}.json` : "notes/spike-state.json");
const state: State = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, "utf8")) : {};
const save = () => writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));

// ---------- names ----------
const label = () => env.namespace();
const parentName = () => `${label()}.eth`;
const stageName = () => `scribe.${parentName()}`;
const ONE_YEAR = 365n * 24n * 3600n;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function needEnvAddress(name: string): Address {
  const v = process.env[name];
  if (!v) throw new Error(`Missing ${name} in .env (see the briefing address table)`);
  return getAddress(v);
}

const userRegistry = (): Address => {
  if (!state.userRegistry) throw new Error("Run step 2 first");
  return state.userRegistry;
};
const resolver = (): Address => {
  if (!state.resolver) throw new Error("Run step 3 first");
  return state.resolver;
};

const r = (functionName: string, args: readonly unknown[]): Call => ({
  address: resolver(),
  abi: permissionedResolverImplAbi,
  functionName,
  args,
});
const setText = (key: string, value: string) => r("setText", [dns(stageName()), key, value]);
const setData = (key: string, value: Hex) => r("setData", [dns(stageName()), key, value]);
const setTextCalldata = (key: string, value: string) =>
  encodeFunctionData({ abi: permissionedResolverImplAbi, functionName: "setText", args: [dns(stageName()), key, value] });
const setDataCalldata = (key: string, value: Hex) =>
  encodeFunctionData({ abi: permissionedResolverImplAbi, functionName: "setData", args: [dns(stageName()), key, value] });

async function resolverRoles(resource: bigint, account: Address): Promise<bigint> {
  return pub.readContract({ address: resolver(), abi: permissionedResolverImplAbi, functionName: "roles", args: [resource, account] });
}
async function logRoles(tag: string, key: string, account: Address) {
  const v = await resolverRoles(keyResource(key), account);
  log(`roles(${key}, ${account}) ${tag}: ${hex(v)}`);
  return v;
}

// ---------- steps ----------
async function status() {
  const o = env.owner();
  const a = env.castA();
  const b = env.castB();
  for (const [n, acct] of [["owner", o], ["castA", a], ["castB", b]] as const) {
    console.log(`${n}: ${acct.address} — ${formatEther(await pub.getBalance({ address: acct.address }))} SepoliaETH`);
  }
  const avail = await pub.readContract({ address: ADDR.ethRegistrar, abi: ethRegistrarAbi, functionName: "isAvailable", args: [label()] });
  console.log(`${parentName()} available: ${avail}`);
  const token = process.env.REGISTRATION_PAYMENT_TOKEN;
  if (token && avail) {
    const [base, premium] = await pub.readContract({
      address: ADDR.ethRegistrar, abi: ethRegistrarAbi, functionName: "getRegisterPrice", args: [label(), ONE_YEAR, getAddress(token)],
    });
    console.log(`1-year price: ${base + premium} (token units of ${token})`);
  }
  console.log("state:", state);
}

/** 1. Check availability and register <ns>.eth (commit → wait ≥ 60 s → register, paid in an ERC-20). */
async function step1() {
  const owner = env.owner();
  const token = needEnvAddress("REGISTRATION_PAYMENT_TOKEN");
  const labelId = BigInt(labelhash(label()));
  const existing = await pub.readContract({ address: ADDR.ethRegistry, abi: ethRegistryAbi, functionName: "getState", args: [labelId] });
  if (getAddress(existing.latestOwner) === owner.address && existing.expiry > BigInt(Math.floor(Date.now() / 1000))) {
    log(`step1: ${parentName()} already registered to owner (expiry ${existing.expiry}) — skipping`);
    return;
  }
  const available = await pub.readContract({ address: ADDR.ethRegistrar, abi: ethRegistrarAbi, functionName: "isAvailable", args: [label()] });
  log(`step1: ${parentName()} available on Sepolia: ${available}`);
  if (!available) throw new Error(`${parentName()} is not available — use the fallback namespace`);

  const [base, premium] = await pub.readContract({
    address: ADDR.ethRegistrar, abi: ethRegistrarAbi, functionName: "getRegisterPrice", args: [label(), ONE_YEAR, token],
  });
  const total = base + premium;
  const bal = await pub.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [owner.address] });
  log(`step1: price ${total} (base ${base}, premium ${premium}); owner token balance ${bal}`);
  if (bal < total) {
    await send(owner, { address: token, abi: mockUSDCAbi, functionName: "mint", args: [owner.address, total - bal] }, "mint test payment token");
  }
  const allowance = await pub.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [owner.address, ADDR.ethRegistrar] });
  if (allowance < total) {
    await send(owner, { address: token, abi: erc20Abi, functionName: "approve", args: [ADDR.ethRegistrar, total] }, "approve registrar");
  }

  state.secret ??= generatePrivateKey(); // random 32 bytes used as the commitment secret, not a key
  save();
  const commitArgs = [label(), owner.address, state.secret, zeroAddress, zeroAddress, ONE_YEAR, zeroHash] as const;
  const commitment = await pub.readContract({ address: ADDR.ethRegistrar, abi: ethRegistrarAbi, functionName: "makeCommitment", args: commitArgs });
  let commitTime = await pub.readContract({ address: ADDR.ethRegistrar, abi: ethRegistrarAbi, functionName: "commitmentAt", args: [commitment] });
  if (commitTime === 0n) {
    await send(owner, { address: ADDR.ethRegistrar, abi: ethRegistrarAbi, functionName: "commit", args: [commitment] }, `commit ${parentName()}`);
    commitTime = await pub.readContract({ address: ADDR.ethRegistrar, abi: ethRegistrarAbi, functionName: "commitmentAt", args: [commitment] });
  }
  for (;;) {
    const now = (await pub.getBlock()).timestamp;
    if (now >= commitTime + 65n) break;
    console.log(`waiting for commitment age… ${commitTime + 65n - now}s`);
    await sleep(10_000);
  }
  await send(
    owner,
    {
      address: ADDR.ethRegistrar, abi: ethRegistrarAbi, functionName: "register",
      args: [label(), owner.address, state.secret, zeroAddress, zeroAddress, ONE_YEAR, token, zeroHash],
    },
    `register ${parentName()} (1 year)`,
  );
  const st = await pub.readContract({ address: ADDR.ethRegistry, abi: ethRegistryAbi, functionName: "getState", args: [labelId] });
  log(`step1: ${parentName()} owner ${st.latestOwner}, expiry ${st.expiry}, tokenId ${hex(st.tokenId)}`);
}

/** 2. Deploy a UserRegistry as the subregistry and mint scribe.<ns>.eth with roles for the owner only. */
async function step2() {
  const owner = env.owner();
  const salt = saltFor("UserRegistry", parentName());
  const predicted = await pub.readContract({
    address: ADDR.verifiableFactory, abi: verifiableFactoryAbi, functionName: "predictProxyAddress", args: [owner.address, salt],
  });
  if (!(await hasCode(predicted))) {
    const init = encodeFunctionData({
      abi: userRegistryImplAbi, functionName: "initialize", args: [[{ account: owner.address, roleBitmap: ALL_ROLES }]],
    });
    await send(owner, { address: ADDR.verifiableFactory, abi: verifiableFactoryAbi, functionName: "deployProxy", args: [ADDR.userRegistryImpl, salt, init] }, "deploy UserRegistry proxy");
  }
  state.userRegistry = predicted;
  save();
  log(`step2: subregistry ${predicted}`);

  const parentId = BigInt(labelhash(label()));
  const current = await pub.readContract({ address: ADDR.ethRegistry, abi: ethRegistryAbi, functionName: "getSubregistry", args: [label()] });
  if (getAddress(current) !== getAddress(predicted)) {
    await send(owner, { address: ADDR.ethRegistry, abi: ethRegistryAbi, functionName: "setSubregistry", args: [parentId, predicted] }, `setSubregistry ${parentName()}`);
  }

  const scribeId = BigInt(labelhash("scribe"));
  const sub = await pub.readContract({ address: predicted, abi: userRegistryImplAbi, functionName: "getState", args: [scribeId] });
  if (sub.expiry <= BigInt(Math.floor(Date.now() / 1000))) {
    const parent = await pub.readContract({ address: ADDR.ethRegistry, abi: ethRegistryAbi, functionName: "getState", args: [parentId] });
    await send(
      owner,
      { address: predicted, abi: userRegistryImplAbi, functionName: "register", args: ["scribe", owner.address, zeroAddress, zeroAddress, OWNER_SUBNAME_ROLES, parent.expiry] },
      `register ${stageName()}`,
    );
  }
  const after = await pub.readContract({ address: predicted, abi: userRegistryImplAbi, functionName: "getState", args: [scribeId] });
  log(`step2: ${stageName()} owner ${after.latestOwner}, expiry ${after.expiry}, tokenId ${hex(after.tokenId)}`);
  for (const [n, acct] of [["owner", owner.address], ["castA", env.castA().address], ["castB", env.castB().address]] as const) {
    const v = await pub.readContract({ address: predicted, abi: userRegistryImplAbi, functionName: "roles", args: [after.resource, acct] });
    log(`step2: registry roles on ${stageName()} for ${n} ${acct}: ${hex(v)}`);
  }
}

/** 3. Deploy this stage's own PermissionedResolver proxy and set it as the resolver of scribe.<ns>.eth. */
async function step3() {
  const owner = env.owner();
  const salt = saltFor("PermissionedResolver", stageName());
  const predicted = await pub.readContract({
    address: ADDR.verifiableFactory, abi: verifiableFactoryAbi, functionName: "predictProxyAddress", args: [owner.address, salt],
  });
  if (!(await hasCode(predicted))) {
    const init = encodeFunctionData({
      abi: permissionedResolverImplAbi, functionName: "initialize", args: [[{ account: owner.address, roleBitmap: ALL_ROLES }], []],
    });
    await send(owner, { address: ADDR.verifiableFactory, abi: verifiableFactoryAbi, functionName: "deployProxy", args: [ADDR.permissionedResolverImpl, salt, init] }, `deploy PermissionedResolver proxy for ${stageName()}`);
  }
  state.resolver = predicted;
  save();
  const current = await pub.readContract({ address: userRegistry(), abi: userRegistryImplAbi, functionName: "getResolver", args: ["scribe"] });
  if (getAddress(current) !== getAddress(predicted)) {
    await send(owner, { address: userRegistry(), abi: userRegistryImplAbi, functionName: "setResolver", args: [BigInt(labelhash("scribe")), predicted] }, `setResolver ${stageName()}`);
  }
  const found = await read.resolver(stageName());
  log(`step3: UniversalResolverV2.findResolver(${stageName()}) = ${found} (expected ${predicted})`);
  if (getAddress(found) !== getAddress(predicted)) throw new Error("resolver not found through UniversalResolverV2");
}

/** 4. Grant ROLE_SET_TEXT on exactly the cast keys to A and B (one owner multicall), logging roles before/after. */
async function step4() {
  const owner = env.owner();
  const members = [env.castA().address, env.castB().address];
  const calls: Hex[] = [];
  for (const m of members) {
    for (const key of CAST_KEYS) {
      const before = await logRoles("before", key, m);
      if ((before & RROLE.SET_TEXT) === 0n) {
        calls.push(encodeFunctionData({ abi: permissionedResolverImplAbi, functionName: "grantSetterRoles", args: [setTextCalldata(key, ""), m] }));
      }
    }
  }
  if (calls.length) await send(owner, r("multicall", [calls]), `grantSetterRoles(setText) × ${calls.length} for cast A/B`);
  for (const m of members) {
    for (const key of CAST_KEYS) {
      const after = await logRoles("after", key, m);
      if (after !== RROLE.SET_TEXT) throw new Error(`unexpected bitmap for ${key}/${m}: ${hex(after)}`);
    }
    const root = await resolverRoles(0n, m);
    log(`roles(ROOT, ${m}): ${hex(root)}`);
    if (root !== 0n) throw new Error("cast key holds root roles");
  }
}

/** 5. A writes ✅, B overwrites ✅; every write outside the cast keys is refused ❌. */
async function step5() {
  const a = env.castA();
  const b = env.castB();
  const stage = stageName();
  const ep = "agent-endpoint[mcp]";
  await send(a, setText(ep, "https://spike-a.understudy.invalid/mcp"), `A setText ${ep}`);
  log(`read ${ep} via UR: ${await read.text(stage, ep)}`);
  await send(b, setText(ep, "https://spike-b.understudy.invalid/mcp"), `B setText ${ep} (overwrite)`);
  log(`read ${ep} via UR: ${await read.text(stage, ep)}`);

  await expectRevert(a.address, setText("agent-endpoint[web]", "https://evil.invalid"), "A setText agent-endpoint[web]");
  await expectRevert(a.address, setText("agent-context", "evil"), "A setText agent-context");
  await expectRevert(a.address, setData("payment-preference", encodePaymentPreference([evmInterop(BASE_SEPOLIA_CHAIN_ID)])), "A setData payment-preference");
  await expectRevert(a.address, r("setAddress", [dns(stage), evmCoinType(BASE_SEPOLIA_CHAIN_ID), a.address]), "A setAddress (Base Sepolia)");
  await expectRevert(a.address, r("grantSetterRoles", [setTextCalldata("agent-context", ""), a.address]), "A grantSetterRoles(agent-context) to itself");
  await expectRevert(a.address, r("multicall", [[setTextCalldata(ep, "https://x.invalid"), setTextCalldata("agent-context", "evil")]]), "A multicall smuggling agent-context");
  const scribeId = BigInt(labelhash("scribe"));
  const sub = await pub.readContract({ address: userRegistry(), abi: userRegistryImplAbi, functionName: "getState", args: [scribeId] });
  await expectRevert(a.address, { address: userRegistry(), abi: userRegistryImplAbi, functionName: "setResolver", args: [scribeId, a.address] }, "A change resolver of the stage name");
  await expectRevert(a.address, { address: userRegistry(), abi: userRegistryImplAbi, functionName: "safeTransferFrom", args: [sub.latestOwner, a.address, sub.tokenId, 1n, "0x"] }, "A transfer the stage name");
}

/** 6. One cast multicall writes the endpoint and the on-stage record together. */
async function step6() {
  const a = env.castA();
  const stage = stageName();
  const onStage = JSON.stringify({ member: "spike-A", term: 1, since: Math.floor(Date.now() / 1000), reason: "T0 spike multicall" });
  const calls = [setTextCalldata("agent-endpoint[mcp]", "https://spike-a.understudy.invalid/mcp"), setTextCalldata("understudy-on-stage", onStage)];
  await send(a, r("multicall", [calls]), "A multicall {agent-endpoint[mcp], understudy-on-stage}");
  log(`read agent-endpoint[mcp]: ${await read.text(stage, "agent-endpoint[mcp]")}`);
  log(`read understudy-on-stage: ${await read.text(stage, "understudy-on-stage")}`);
}

/** 7. Revoke B's role on agent-endpoint[mcp]: B is refused, A still writes. */
async function step7() {
  const owner = env.owner();
  const a = env.castA();
  const b = env.castB();
  const ep = "agent-endpoint[mcp]";
  const before = await logRoles("before revoke", ep, b.address);
  if (before & RROLE.SET_TEXT) {
    await send(owner, r("revokeRoles", [keyResource(ep), RROLE.SET_TEXT, b.address]), `revokeRoles(${ep}, SET_TEXT, B)`);
  }
  await logRoles("after revoke", ep, b.address);
  await logRoles("unchanged", "understudy-on-stage", b.address);
  await expectRevert(b.address, setText(ep, "https://spike-b.understudy.invalid/mcp"), `B setText ${ep} after revoke`);
  await send(a, setText(ep, "https://spike-a2.understudy.invalid/mcp"), `A setText ${ep} after B's revoke`);
}

/** 8. ENSIP-31: owner writes payment-preference + treasury addr; read back through UniversalResolverV2 and decode. */
async function step8() {
  const owner = env.owner();
  const stage = stageName();
  const usdc = needEnvAddress("USDC_BASE_SEPOLIA");
  const record = encodePaymentPreference([evmInterop(BASE_SEPOLIA_CHAIN_ID, usdc)]);
  const coinType = evmCoinType(BASE_SEPOLIA_CHAIN_ID);
  await send(
    owner,
    r("multicall", [[
      setDataCalldata("payment-preference", record),
      encodeFunctionData({ abi: permissionedResolverImplAbi, functionName: "setAddress", args: [dns(stage), coinType, owner.address] }),
    ]]),
    "owner setData payment-preference + setAddress(Base Sepolia treasury)",
  );
  const raw = await read.data(stage, "payment-preference");
  const pref = decodePaymentPreference(raw);
  log(`read payment-preference via UR: ${raw} → ${pref.ok ? `${pref.entries.length} entr(y/ies)` : `MALFORMED (${pref.reason})`}`);
  const entry = pickEntry(pref, [{ chainId: BigInt(BASE_SEPOLIA_CHAIN_ID), token: usdc }]);
  if (!entry) throw new Error("USDC entry not found after round trip");
  const chainId = evmChainId(entry)!;
  const payee = await read.addr(stage, evmCoinType(chainId));
  log(`pay-by-name: asset ${evmAddress(entry)} on chain ${chainId} → addr(${evmCoinType(chainId)}) = ${payee}`);
  if (getAddress(payee) !== owner.address) throw new Error("treasury address mismatch");
}

/** 9. Stage Manager design: can per-key data roles cover keys that don't exist yet, and what does an admin role give? */
async function step9() {
  const owner = env.owner();
  // Throwaway addresses: never funded; the keys are discarded and never logged.
  const sm = privateKeyToAccount(generatePrivateKey()).address;
  const futureWallet = privateKeyToAccount(generatePrivateKey()).address.toLowerCase();
  const otherWallet = privateKeyToAccount(generatePrivateKey()).address.toLowerCase();
  const futureKey = `accounts[${SEPOLIA_CHAIN_ID}][${futureWallet}]`;
  const otherKey = `accounts[${SEPOLIA_CHAIN_ID}][${otherWallet}]`;
  log(`step9: stand-in Stage Manager ${sm}; future proof key ${futureKey}`);

  // (a) per-key grant for a key that has never been written
  await logRoles("before", futureKey, sm);
  await send(owner, r("grantSetterRoles", [setDataCalldata(futureKey, "0x"), sm]), "grantSetterRoles(setData future proof key) to stand-in SM");
  await logRoles("after", futureKey, sm);
  await expectAllowed(sm, setData(futureKey, "0x01"), `SM setData ${futureKey} (key never written before)`);
  await expectRevert(sm, setData(otherKey, "0x01"), `SM setData another wallet's proof key ${otherKey}`);
  await expectRevert(sm, setData("payment-preference", "0x"), "SM setData payment-preference");
  await expectRevert(sm, r("grantSetterRoles", [setDataCalldata(otherKey, "0x"), sm]), "SM grants itself another proof key (no admin)");

  // (b) root data-admin: can grant itself any data key, payment-preference included
  const adminBit = RROLE.admin(RROLE.SET_DATA);
  log(`roles(ROOT, ${sm}) before: ${hex(await resolverRoles(0n, sm))}`);
  await send(owner, r("grantRootRoles", [adminBit, sm]), "grantRootRoles(SET_DATA_ADMIN) to stand-in SM");
  log(`roles(ROOT, ${sm}) after: ${hex(await resolverRoles(0n, sm))}`);
  await expectAllowed(sm, r("grantSetterRoles", [setDataCalldata(otherKey, "0x"), sm]), "SM (root data-admin) grants itself a new proof key");
  await expectAllowed(sm, r("grantSetterRoles", [setDataCalldata("payment-preference", "0x"), sm]), "SM (root data-admin) grants itself payment-preference");

  // clean up the stand-in's roles
  await send(owner, r("revokeRootRoles", [adminBit, sm]), "revokeRootRoles(SET_DATA_ADMIN) from stand-in SM");
  await send(owner, r("revokeRoles", [keyResource(futureKey), RROLE.SET_DATA, sm]), "revokeRoles(future proof key) from stand-in SM");
  log(`roles(ROOT, ${sm}) final: ${hex(await resolverRoles(0n, sm))}; roles(${futureKey}) final: ${hex(await resolverRoles(keyResource(futureKey), sm))}`);
}

/**
 * refuse: broadcast two of step 5's refusals so they are visible on Etherscan (step 5 only simulated them).
 * Must run while A still holds its cast roles (before `retire`), so the reverts show a real cast key being refused.
 */
async function refuse() {
  const a = env.castA();
  const held = await logRoles("before refuse", "agent-endpoint[mcp]", a.address);
  if (held !== RROLE.SET_TEXT) throw new Error("A no longer holds its cast role: run `refuse` before `retire`");
  await sendExpectingRevert(a, setText("agent-endpoint[web]", "https://evil.invalid"), "A setText agent-endpoint[web]");
  await sendExpectingRevert(
    a,
    setData("payment-preference", encodePaymentPreference([evmInterop(BASE_SEPOLIA_CHAIN_ID, needEnvAddress("USDC_BASE_SEPOLIA"))])),
    "A setData payment-preference",
  );
}

/**
 * retire: the spike is over. Revoke every role the spike keys A and B hold on the cast keys, and clear the spike's
 * test values from agent-endpoint[mcp] and understudy-on-stage, in one owner multicall. The treasury addr is left
 * for T3 (the real treasury is Ivan's choice). Logs roles before and after.
 */
async function retire() {
  const owner = env.owner();
  const stage = stageName();
  const members = [env.castA().address, env.castB().address];
  const calls: Hex[] = [];
  for (const m of members) {
    for (const key of CAST_KEYS) {
      const before = await logRoles("before retire", key, m);
      if (before !== 0n) {
        calls.push(encodeFunctionData({ abi: permissionedResolverImplAbi, functionName: "revokeRoles", args: [keyResource(key), before, m] }));
      }
    }
    const root = await resolverRoles(0n, m);
    log(`roles(ROOT, ${m}) before retire: ${hex(root)}`);
    if (root !== 0n) throw new Error(`spike key ${m} holds root roles: stop and report`);
  }
  for (const key of ["agent-endpoint[mcp]", "understudy-on-stage"]) {
    const v = await read.text(stage, key);
    log(`read ${key} before retire: ${JSON.stringify(v)}`);
    if (v !== "") calls.push(setTextCalldata(key, ""));
  }
  if (calls.length) await send(owner, r("multicall", [calls]), `retire spike: ${calls.length} revokes/clears`);
  for (const m of members) {
    for (const key of CAST_KEYS) {
      const after = await logRoles("after retire", key, m);
      if (after !== 0n) throw new Error(`spike key ${m} still holds ${hex(after)} on ${key}`);
    }
  }
  for (const key of ["agent-endpoint[mcp]", "understudy-on-stage"]) {
    const v = await read.text(stage, key);
    log(`read ${key} after retire: ${JSON.stringify(v)}`);
    if (v !== "") throw new Error(`${key} not cleared`);
  }
}

const steps: Record<string, () => Promise<void>> = {
  status, "1": step1, "2": step2, "3": step3, "4": step4, "5": step5, "6": step6, "7": step7, "8": step8, "9": step9,
  refuse, retire,
};

const which = process.argv[2] ?? "status";
const fn = steps[which];
if (!fn) {
  console.error(`usage: pnpm spike <${Object.keys(steps).join("|")}>`);
  process.exit(1);
}
fn().then(
  () => process.exit(0),
  (e) => {
    console.error(`step ${which} failed:`, e instanceof Error ? e.message : e);
    process.exit(1);
  },
);

