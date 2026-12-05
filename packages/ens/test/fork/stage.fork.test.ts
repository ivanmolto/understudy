/**
 * Sepolia-fork integration test for packages/ens. Spawns anvil forking Sepolia, impersonates the owner of <ns>.eth
 * (read from ETHRegistry, no key needed) and drives every write helper against the real scribe.<ns>.eth state.
 * Nothing is broadcast to Sepolia. Cast, Stage Manager and hot-wallet keys are generated fresh per run
 * (anvil's well-known keys carry EIP-7702 code on Sepolia, see notes/DEVIATIONS.md).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createPublicClient,
  createTestClient,
  createWalletClient,
  encodeFunctionData,
  getAddress,
  http,
  parseAbi,
  parseEther,
  type Address,
  type PublicClient,
  type TestClient,
} from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import {
  CAST_KEY,
  NETWORKS,
  ON_STAGE_KEY,
  ROLE,
  TxRefused,
  accountsKey,
  consentTypedData,
  encodeCast,
  encodeOnStage,
  endpointKey,
  findResolver,
  grantCastRoles,
  makeConsentBundle,
  grantStageManager,
  isVerifiedSigner,
  permissionedResolverAbi,
  proofKey,
  pruneExpiredAccounts,
  readData,
  resolvePayment,
  resolveStage,
  revokeMember,
  sendTx,
  setDataCall,
  setTextCall,
  signEndorsement,
  takeStage,
  takeoverTimeline,
  writeOwnedAccount,
  type Signer,
} from "../../src/index.js";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
if (existsSync(`${ROOT}.env`)) process.loadEnvFile(`${ROOT}.env`);
const FORK_URL = process.env.SEPOLIA_RPC_URL || "https://ethereum-sepolia-rpc.publicnode.com";
const NS = process.env.ENS_NAMESPACE || "understudy";
const STAGE = `scribe.${NS}.eth`;
const SEPOLIA = BigInt(NETWORKS.sepolia.chainId);
const ANVIL = [process.env.ANVIL, `${homedir()}/.foundry/bin/anvil`, "anvil"].find((p) => p && (p === "anvil" || existsSync(p)))!;
const PORT = 18545 + Math.floor(Math.random() * 1000);
const RPC = `http://127.0.0.1:${PORT}`;

const LEAD = `lead.scribe.${NS}.eth`;
const U1 = `u1.scribe.${NS}.eth`;
const U2 = `u2.scribe.${NS}.eth`;

let anvil: ChildProcess;
let client: PublicClient;
let test: TestClient;
let owner: Signer;
const log: string[] = [];
const logger = (l: string) => log.push(l);

const signerOf = (account: PrivateKeyAccount): Signer =>
  createWalletClient({ account, chain: sepolia, transport: http(RPC) });
const fresh = async () => {
  const a = privateKeyToAccount(generatePrivateKey());
  await test.setBalance({ address: a.address, value: parseEther("1") });
  return a;
};
const chainNow = async () => (await client.getBlock()).timestamp;

beforeAll(async () => {
  anvil = spawn(ANVIL, ["--fork-url", FORK_URL, "--port", String(PORT), "--silent"], { stdio: "ignore" });
  client = createPublicClient({ chain: sepolia, transport: http(RPC), pollingInterval: 100 });
  test = createTestClient({ mode: "anvil", chain: sepolia, transport: http(RPC) });
  for (let i = 0; ; i++) {
    try {
      await client.getBlockNumber();
      break;
    } catch {
      if (i > 100) throw new Error("anvil did not start");
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  const ownerAddress = await client.readContract({
    address: NETWORKS.sepolia.ethRegistry,
    abi: parseAbi(["function findOwner(string label) view returns (address)"]),
    functionName: "findOwner",
    args: [NS],
  });
  await test.impersonateAccount({ address: ownerAddress });
  await test.setBalance({ address: ownerAddress, value: parseEther("10") });
  owner = createWalletClient({ account: ownerAddress, chain: sepolia, transport: http(RPC) });
});

afterAll(() => {
  anvil?.kill();
});

describe(`packages/ens on a Sepolia fork (${STAGE})`, () => {
  let m1: PrivateKeyAccount;
  let m2: PrivateKeyAccount;
  let m3: PrivateKeyAccount;
  let sm: PrivateKeyAccount;
  let resolver: Address;
  let bootstrapFrom: bigint;

  it("resolveStage reads T0's live records through UniversalResolverV2", async () => {
    const v = await resolveStage(client, STAGE);
    resolver = v.resolver;
    expect(v.network.key).toBe("sepolia");
    expect(v.resolver).toBe(getAddress("0x3C797f10B61512ec83Da849a50bE903b58F5957f")); // notes/DEVIATIONS.md T0
    expect(v.payment.preference.ok).toBe(true);
    expect(v.payment.payees).toHaveLength(1);
    expect(v.payment.payees[0]).toMatchObject({ chainId: 84532n, coinType: 0x80014a34n });
    expect(v.payment.payees[0]?.address).toBeDefined();
    // From T5 the live list holds the cast's current hot wallets: only its shape is fixed.
    expect(v.ownedAccounts[0]).toMatchObject({ chainId: SEPOLIA, list: { ok: true } });
  });

  it("resolvePayment pays by name: ENSIP-31 entry → addr(coinType)", async () => {
    const usdc = getAddress(process.env.USDC_BASE_SEPOLIA ?? "0x036CbD53842c5426634e7929541eC2318f3dCF7e");
    const v = await resolveStage(client, STAGE);
    const t = await resolvePayment(client, STAGE, [{ chainId: 84532n, token: usdc }]);
    expect(t).toEqual({ chainId: 84532n, token: usdc, payTo: v.payment.payees[0]?.address });
    await expect(resolvePayment(client, STAGE, [{ chainId: 1n }])).rejects.toThrow(/no entry/);
  });

  it("grantCastRoles gives each member exactly 0x10 on the three cast keys and nothing at root", async () => {
    [m1, m2, m3] = [await fresh(), await fresh(), await fresh()];
    for (const m of [m1, m2, m3]) {
      const rows = await grantCastRoles({ client, owner, name: STAGE, member: m.address, log: logger });
      expect(rows.map((r) => r.after)).toEqual([ROLE.SET_TEXT, ROLE.SET_TEXT, ROLE.SET_TEXT]);
    }
    expect(log.some((l) => l.startsWith(`roles(agent-endpoint[mcp], ${m1.address}) before grant: 0x0`))).toBe(true);
    // Idempotent: a second call sends nothing.
    const before = await client.getBlockNumber();
    await grantCastRoles({ client, owner, name: STAGE, member: m1.address });
    expect(await client.getBlockNumber()).toBe(before);
  });

  it("owner bootstraps the cast and puts the lead on stage at term 0", async () => {
    bootstrapFrom = (await client.getBlockNumber()) + 1n;
    await sendTx(client, owner, {
      to: resolver,
      data: encodeFunctionData({
        abi: permissionedResolverAbi,
        functionName: "multicall",
        args: [[
          setTextCall(STAGE, CAST_KEY, encodeCast([{ member: LEAD, priority: 1 }, { member: U1, priority: 2 }, { member: U2, priority: 3 }])),
          setTextCall(STAGE, endpointKey("mcp"), "https://lead.fork.invalid/mcp"),
          setTextCall(STAGE, ON_STAGE_KEY, encodeOnStage({ member: LEAD, term: 0, since: 1, reason: "bootstrap" })),
        ]],
      }),
      label: "fork bootstrap",
    });
    const v = await resolveStage(client, STAGE);
    expect(v.onStage).toMatchObject({ ok: true, value: { member: LEAD, term: 0 } });
    expect(v.line).toEqual([U1, U2]);
  });

  it("takeStage: the first in line takes over (term +1); a stale understudy stands down", async () => {
    const from = await client.getBlockNumber();
    const r = await takeStage({
      client, signer: signerOf(m2), name: STAGE, member: U1, url: "https://u1.fork.invalid/mcp", expectedTerm: 0,
      reason: "lead missed 3 probes",
    });
    expect(r.outcome).toBe("won");
    const v = await resolveStage(client, STAGE);
    expect(v.endpoints.mcp).toEqual({ ok: true, url: "https://u1.fork.invalid/mcp" });
    expect(v.onStage).toMatchObject({ ok: true, value: { member: U1, term: 1, reason: "lead missed 3 probes" } });
    expect(v.line).toEqual([U2, LEAD]);

    const stale = await takeStage({
      client, signer: signerOf(m3), name: STAGE, member: U2, url: "https://u2.fork.invalid/mcp", expectedTerm: 0, reason: "x",
    });
    expect(stale).toMatchObject({ outcome: "stood-down", current: { member: U1, term: 1 } });

    // The takeover is visible as TextUpdated events (what the T8a timeline indexes).
    const logs = await client.getContractEvents({ address: resolver, abi: permissionedResolverAbi, eventName: "TextUpdated", fromBlock: from + 1n });
    expect(logs.map((l) => l.args.key)).toEqual(["agent-endpoint[mcp]", "understudy-on-stage"]);
  });

  it("two members writing at once (same block): exactly one ends up on stage", async () => {
    await test.setAutomine(false);
    try {
      const go = (m: PrivateKeyAccount, member: string) =>
        takeStage({ client, signer: signerOf(m), name: STAGE, member, url: `https://${member}/mcp`, expectedTerm: 1, reason: "race" });
      const both = Promise.all([go(m1, LEAD), go(m3, U2)]);
      for (let i = 0; (await test.getTxpoolStatus()).pending < 2; i++) {
        if (i > 200) throw new Error("txs never reached the pool");
        await new Promise((r) => setTimeout(r, 50));
      }
      await test.mine({ blocks: 1 });
      const results = await both;
      expect(results.filter((r) => r.outcome === "won")).toHaveLength(1);
      expect(results.filter((r) => r.outcome === "lost")).toHaveLength(1);
      const v = await resolveStage(client, STAGE);
      const winner = results.find((r) => r.outcome === "won");
      expect(v.onStage.ok && v.onStage.value?.member).toBe(winner && "wrote" in winner ? winner.wrote.member : "");
      expect(v.onStage.ok && v.onStage.value?.term).toBe(2); // both wrote term 2; last writer wins
    } finally {
      await test.setAutomine(true);
    }
  });

  it("revokeMember: a revoked member is refused on-chain and dropped from the cast, the others still write", async () => {
    const { rows, cast } = await revokeMember({ client, owner, name: STAGE, member: m2.address, memberName: U1, log: logger });
    expect(rows.map((r) => [r.before, r.after])).toEqual([[ROLE.SET_TEXT, 0n], [ROLE.SET_TEXT, 0n], [ROLE.SET_TEXT, 0n]]);
    expect(cast).toEqual({ before: [LEAD, U1, U2], after: [LEAD, U2] });
    const cv = await resolveStage(client, STAGE);
    expect(cv.cast).toMatchObject({ ok: true, value: [{ member: LEAD, priority: 1 }, { member: U2, priority: 3 }] });
    const v = await resolveStage(client, STAGE);
    const term = v.onStage.ok ? v.onStage.value!.term : -1;
    await expect(
      takeStage({ client, signer: signerOf(m2), name: STAGE, member: U1, url: "https://u1.fork.invalid/mcp", expectedTerm: term, reason: "x" }),
    ).rejects.toMatchObject({ name: "TxRefused", revert: "EACUnauthorizedAccountRoles" });
    const ok = await takeStage({
      client, signer: signerOf(m1), name: STAGE, member: LEAD, url: "https://lead.fork.invalid/mcp", expectedTerm: term, reason: "u1 key revoked",
    });
    expect(ok.outcome).toBe("won");
  });

  it("takeoverTimeline: every on-stage write, its sender checked against the member it names", async () => {
    const keys = new Map<string, Address>([[LEAD, m1.address], [U1, m2.address], [U2, m3.address]]);
    const memberKey = async (m: string) => keys.get(m);
    // The lead's key writes U2's name: the roles allow it, the timeline flags it.
    const v = await resolveStage(client, STAGE);
    const term = v.onStage.ok ? v.onStage.value!.term : -1;
    const imp = await takeStage({
      client, signer: signerOf(m1), name: STAGE, member: U2, url: "https://u2.fork.invalid/mcp", expectedTerm: term, reason: "impersonation",
    });
    expect(imp.outcome).toBe("won");

    const t = await takeoverTimeline(client, STAGE, { fromBlock: bootstrapFrom, memberKey });
    expect(t.map((e) => e.record.ok && e.record.value?.term)).toEqual([0, 1, 2, 2, 3, 4]);
    expect(t[0]).toMatchObject({ sender: owner.account.address, endpoint: "https://lead.fork.invalid/mcp", flags: [] });
    expect(t[1]).toMatchObject({ sender: m2.address, senderIsMember: true, endpoint: "https://u1.fork.invalid/mcp", flags: [] });
    expect(t[2]!.flags).toEqual([]);
    expect(t[3]!.flags).toEqual([expect.stringMatching(/same term 2 .*race/)]);
    expect(t[4]).toMatchObject({ sender: m1.address, senderIsMember: true, flags: [] });
    expect(t[5]).toMatchObject({ sender: m1.address, memberKey: m3.address, senderIsMember: false });
    expect(t[5]!.flags).toEqual([`written by ${m1.address}, not by ${U2}'s key ${m3.address}`]);

    // Default lookup reads each member name's addr(60). T3 set those to the real cast keys on Sepolia, and this
    // fork's test keys aren't them, so the same write is now flagged as not sent by the member.
    const d = await takeoverTimeline(client, STAGE, { fromBlock: bootstrapFrom });
    const u1Key = d[1]!.memberKey;
    expect(u1Key).toBeDefined();
    expect(u1Key).not.toBe(m2.address);
    expect(d[1]!.senderIsMember).toBe(false);
    expect(d[1]!.flags).toEqual([`written by ${m2.address}, not by ${U1}'s key ${u1Key}`]);
  });

  it("a cast key cannot write data records or owner text keys", async () => {
    await expect(
      sendTx(client, signerOf(m1), { to: resolver, data: setTextCall(STAGE, "agent-context", "evil"), label: "cast agent-context" }),
    ).rejects.toMatchObject({ revert: "EACUnauthorizedAccountRoles" });
    await expect(
      sendTx(client, signerOf(m1), { to: resolver, data: setDataCall(STAGE, "payment-preference", "0x"), label: "cast payment-preference" }),
    ).rejects.toBeInstanceOf(TxRefused);
  });

  it("grantStageManager: root SET_DATA exactly 0x1000000; it cannot grant itself anything or write text", async () => {
    sm = await fresh();
    expect(await grantStageManager({ client, owner, name: STAGE, stageManager: sm.address, log: logger })).toEqual({
      before: 0n,
      after: ROLE.SET_DATA,
    });
    await expect(
      sendTx(client, signerOf(sm), {
        to: resolver,
        data: encodeFunctionData({
          abi: permissionedResolverAbi,
          functionName: "grantSetterRoles",
          args: [setTextCall(STAGE, "agent-endpoint[mcp]", ""), sm.address],
        }),
        label: "SM grants itself a text key",
      }),
    ).rejects.toMatchObject({ revert: "EACCannotGrantRoles" });
    await expect(
      sendTx(client, signerOf(sm), { to: resolver, data: setTextCall(STAGE, "agent-endpoint[mcp]", "x"), label: "SM text" }),
    ).rejects.toMatchObject({ revert: "EACUnauthorizedAccountRoles" });
  });

  it("ENSIP-28: the Stage Manager lists hot wallets with verified consent, rejects bad ones, prunes lapsed ones", async () => {
    const now = await chainNow();
    const smSigner = signerOf(sm);
    // Start from an empty list whatever Sepolia holds (from T5 the live cast keeps wallets listed): on the fork, prune
    // as if three years had passed, which lapses every consent.
    await pruneExpiredAccounts({ client, stageManager: smSigner, name: STAGE, accountChainId: SEPOLIA, now: now + 3n * 366n * 86400n });
    expect((await resolveStage(client, STAGE, { now })).ownedAccounts[0]?.list).toEqual({ ok: true, value: [] });
    const h1 = privateKeyToAccount(generatePrivateKey());
    const h2 = privateKeyToAccount(generatePrivateKey());
    const rogue = privateKeyToAccount(generatePrivateKey());
    const at = (expiresAt: bigint) => ({ recordsChainId: SEPOLIA, name: STAGE, accountChainId: SEPOLIA, expiresAt });
    // Cast members m1 (lead) and m3 (u2) endorse their hot wallets; m2 was revoked above.
    const c1 = await makeConsentBundle(h1, m1, at(now + 7200n));
    const c2 = await makeConsentBundle(h2, m3, at(now + 3600n));
    const w1 = await writeOwnedAccount({ client, stageManager: smSigner, name: STAGE, bundle: c1, now, log: logger });
    expect(w1.endorsedBy).toBe(m1.address);
    expect(log.some((l) => l === `endorsement of ${h1.address} by ${m1.address}: roles(understudy-on-stage, ${m1.address}) = 0x10`)).toBe(true);
    const w2 = await writeOwnedAccount({ client, stageManager: smSigner, name: STAGE, bundle: c2, now, log: logger });
    expect(w2.accounts).toEqual([h1.address, h2.address]);

    // Only a current cast member can get a wallet listed. Each refusal happens before any write.
    const notCast = /not a cast member/;
    const blockBefore = await client.getBlockNumber();
    const roguesKey = privateKeyToAccount(generatePrivateKey());
    await expect( // the rogue server: its own wallet, consent and "cast key"
      writeOwnedAccount({ client, stageManager: smSigner, name: STAGE, bundle: await makeConsentBundle(rogue, roguesKey, at(now + 7200n)), now }),
    ).rejects.toThrow(notCast);
    await expect( // a revoked member
      writeOwnedAccount({ client, stageManager: smSigner, name: STAGE, bundle: await makeConsentBundle(rogue, m2, at(now + 7200n)), now }),
    ).rejects.toThrow(notCast);
    await expect( // the Stage Manager itself: root SET_DATA is not the cast role
      writeOwnedAccount({ client, stageManager: smSigner, name: STAGE, bundle: await makeConsentBundle(rogue, sm, at(now + 7200n)), now }),
    ).rejects.toThrow(notCast);
    const rogueConsent = await makeConsentBundle(rogue, roguesKey, at(now + 7200n));
    await expect( // a real member's endorsement of another wallet, pasted onto the rogue's consent
      writeOwnedAccount({ client, stageManager: smSigner, name: STAGE, bundle: { ...rogueConsent, endorsement: c1.endorsement }, now }),
    ).rejects.toThrow(notCast);
    const endorsedByM1 = await signEndorsement(m1, { ...at(now + 7200n), account: h1.address });
    await expect( // and garbage
      writeOwnedAccount({ client, stageManager: smSigner, name: STAGE, bundle: { ...c1, endorsement: "0xdeadbeef" }, now }),
    ).rejects.toThrow(/bad endorsement/);
    expect(endorsedByM1).toBe(c1.endorsement); // deterministic: the bundle carries exactly signEndorsement's output
    expect(await client.getBlockNumber()).toBe(blockBefore);

    // Wrong node (consent signed for another name) and over-long consent are refused before any write.
    const wrongNode = await h1.signTypedData(
      consentTypedData({ recordsChainId: SEPOLIA, name: LEAD, accountChainId: SEPOLIA, account: h1.address, expiresAt: now + 7200n }),
    );
    await expect(
      writeOwnedAccount({ client, stageManager: smSigner, name: STAGE, bundle: { ...c1, signature: wrongNode }, now }),
    ).rejects.toThrow(/rejected/);
    await expect(
      writeOwnedAccount({ client, stageManager: smSigner, name: STAGE, bundle: { ...c1, expiresAt: now + 3n * 3600n }, now }),
    ).rejects.toThrow(/window/);

    const v = await resolveStage(client, STAGE, { now });
    expect(v.accountsChains).toEqual({ ok: true, value: [SEPOLIA] });
    expect(v.ownedAccounts[0]?.accounts.map((a) => [a.account, a.check.ok])).toEqual([[h1.address, true], [h2.address, true]]);
    expect(isVerifiedSigner(v, h1.address)).toBe(true);
    expect(isVerifiedSigner(v, rogue.address)).toBe(false);

    // One hour later h2's consent has lapsed: clients reject it, and the Stage Manager prunes it.
    const later = now + 3600n;
    expect(isVerifiedSigner(await resolveStage(client, STAGE, { now: later }), h2.address)).toBe(false);
    const p = await pruneExpiredAccounts({ client, stageManager: smSigner, name: STAGE, accountChainId: SEPOLIA, now: later, log: logger });
    expect(p.kept).toEqual([h1.address]);
    expect(p.removed.map((r) => r.account)).toEqual([h2.address]);
    expect(await readData(client, STAGE, proofKey(SEPOLIA, h2.address))).toBe("0x");
    const after = await resolveStage(client, STAGE, { now: later });
    expect(after.ownedAccounts[0]?.list).toEqual({ ok: true, value: [h1.address] });
    // Nothing lapsed → no tx.
    expect((await pruneExpiredAccounts({ client, stageManager: smSigner, name: STAGE, accountChainId: SEPOLIA, now: later })).hash).toBeUndefined();
    expect(await readData(client, STAGE, accountsKey(SEPOLIA))).not.toBe("0x");
  });

  it("the stage's resolver is still the one UniversalResolverV2 finds", async () => {
    expect(await findResolver(client, STAGE)).toBe(resolver);
  });
});
