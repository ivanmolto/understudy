/**
 * Plan T5, first step: the ENSIP-28 on-chain check (moved from T0). Sepolia only. Dry run unless --send.
 *
 *   pnpm --filter @understudy/scripts ensip28-check                # bundle + refusals (reads only, nothing sent)
 *   pnpm --filter @understudy/scripts ensip28-check --send         # + list, read back, verify, wait for lapse, prune
 *   pnpm --filter @understudy/scripts ensip28-check --send --no-prune
 *
 * 1. A fresh hot wallet (in memory only) signs its EIP-712 Consent (6 min) and the lead's cast key endorses it.
 * 2. Refused before any write: an expired consent, a consent for the wrong node, one for the wrong domain chainId, and
 *    an endorsement by a key outside the cast (writeOwnedAccount's checks, reads only).
 * 3. --send: the Stage Manager key writes the list and the proof key (writeOwnedAccount, one multicall).
 * 4. Read back: the list holds the wallet, the proof decodes, ecrecover verifies it; the SAME on-chain proof fails when
 *    checked as expired, for another node, or for another chainId. A response signed by the wallet verifies.
 * 5. Unless --no-prune: wait for the consent to lapse (the response is now rejected), prune with the Stage Manager
 *    key (pruneExpiredAccounts), read back (wallet gone, proof cleared) and show the response rejected as unlisted.
 *
 * Run it with the Stage Manager service STOPPED: both write `accounts[<chainId>]` with the same key and must not race.
 * With --send it refuses if a Stage Manager answers at STAGE_MANAGER_URL or on this machine (127.0.0.1:
 * STAGE_MANAGER_PORT, default 8700), or if the Stage Manager key has a tx pending. A hosted Stage Manager can't be
 * found without its URL, so with STAGE_MANAGER_URL unset --send also needs --sm-stopped (you say it is stopped).
 */
import { appendFileSync } from "node:fs";
import { createPublicClient, createWalletClient, http, isAddressEqual, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { getBlockNumber, getChainId, getTransactionCount } from "viem/actions";
import { sepolia } from "viem/chains";
import {
  NETWORKS,
  RESPONSE_KIND,
  ROOT_RESOURCE,
  accountsKey,
  consentTypedData,
  decodeAccountList,
  decodeProof,
  findResolver,
  makeConsentBundle,
  nowSeconds,
  proofKey,
  pruneExpiredAccounts,
  readData,
  readRoles,
  resolveStage,
  signEndorsement,
  signResponse,
  txUrl,
  verifyConsent,
  verifyResponse,
  writeOwnedAccount,
  type ConsentBundle,
} from "@understudy/ens";
import { env, isLocalRpc, notesPath } from "./lib/env.js";

const NET = NETWORKS.sepolia;
const CHAIN = BigInt(NET.chainId);
const LOG_FILE = notesPath("LOG", "md");
const CONSENT_SECONDS = 360n;

const args = process.argv.slice(2);
const send = args.includes("--send");
const prune = !args.includes("--no-prune");
const smStoppedSaid = args.includes("--sm-stopped");

/** Refuse to write while another Stage Manager could be writing the same list with the same key. */
async function assertStageManagerStopped(client: Parameters<typeof getTransactionCount>[0], sm: Address) {
  const urls = [process.env.STAGE_MANAGER_URL, `http://127.0.0.1:${process.env.STAGE_MANAGER_PORT || 8700}/`].filter(
    (u): u is string => Boolean(u),
  );
  for (const u of urls) {
    const up = await fetch(new URL("health", u.replace(/\/?$/, "/")), { signal: AbortSignal.timeout(2000) }).then(
      (r) => r.ok,
      () => false,
    );
    if (up) throw new Error(`a Stage Manager answers at ${u}: stop it first (both write accounts[${CHAIN}] with one key)`);
  }
  const [latest, pending] = await Promise.all([
    getTransactionCount(client, { address: sm, blockTag: "latest" }),
    getTransactionCount(client, { address: sm, blockTag: "pending" }),
  ]);
  if (pending > latest) throw new Error(`the Stage Manager key ${sm} has ${pending - latest} tx pending: is a Stage Manager still running?`);
  if (!process.env.STAGE_MANAGER_URL && !smStoppedSaid) {
    throw new Error("STAGE_MANAGER_URL is unset, so a hosted Stage Manager can't be detected: stop it, then re-run with --sm-stopped");
  }
}

const log = (line: string) => {
  const shown = isLocalRpc() ? line.replace(/https:\/\/sepolia\.etherscan\.io\/tx\/(0x[0-9a-fA-F]{64})/g, "local fork tx $1 (not on Sepolia)") : line;
  appendFileSync(LOG_FILE, `- ${new Date().toISOString()} [T5 ensip28-check] ${shown}\n`);
  console.log(shown);
};

const results: { name: string; ok: boolean; detail: string }[] = [];
function expectThat(name: string, ok: boolean, detail = "") {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? "✅" : "❌"} ${name}${detail ? ` — ${detail}` : ""}`);
}

async function refused(name: string, run: () => Promise<unknown>, match: RegExp) {
  try {
    await run();
    expectThat(name, false, "was NOT refused");
  } catch (e) {
    const msg = (e as Error).message.split("\n")[0] ?? "";
    expectThat(name, match.test(msg), msg);
  }
}

async function main() {
  const client = createPublicClient({ chain: sepolia, transport: http(env.rpc()) });
  const smAccount = env.stageManager();
  const stageManager = createWalletClient({ account: smAccount, chain: sepolia, transport: http(env.rpc()) });
  const [readChain, signChain] = await Promise.all([getChainId(client), getChainId(stageManager)]);
  if (readChain !== NET.chainId || signChain !== NET.chainId) throw new Error(`ensip28-check runs on Sepolia only (RPC chains ${readChain} / ${signChain})`);
  if (send) await assertStageManagerStopped(client, smAccount.address);

  const stage = `scribe.${env.namespace()}.eth`;
  const lead = env.member("CAST_LEAD_PRIVATE_KEY");
  const resolver = await findResolver(client, stage);
  console.log(`stage ${stage} (resolver ${resolver}); Stage Manager ${smAccount.address}; endorser lead ${lead.address}`);
  console.log(`  roles(ROOT, ${smAccount.address}) = 0x${(await readRoles(client, resolver, ROOT_RESOURCE, smAccount.address)).toString(16)}`);

  // 1. The wallet, its consent and the endorsement.
  const hot = privateKeyToAccount(generatePrivateKey());
  const now = nowSeconds();
  const expiresAt = now + CONSENT_SECONDS;
  const params = { recordsChainId: CHAIN, name: stage, accountChainId: CHAIN };
  const good = await makeConsentBundle(hot, lead, { ...params, expiresAt });
  console.log(`\n1. hot wallet ${hot.address} (in memory), consent until ${new Date(Number(expiresAt) * 1000).toISOString()}`);
  expectThat("consent verifies offline (ecrecover)", (await verifyConsent({ ...params, account: hot.address, proof: good })).ok);

  // 2. Refusals: writeOwnedAccount throws before sending.
  console.log("\n2. refused before any write (reads only):");
  const signedFor = async (over: { name?: string; recordsChainId?: bigint; expiresAt?: bigint }): Promise<ConsentBundle> => {
    const p = { ...params, account: hot.address, expiresAt, ...over };
    const signature = await hot.signTypedData(consentTypedData(p));
    // The endorsement is over the REAL parameters, so only the consent is wrong.
    const endorsement = await signEndorsement(lead, { ...params, account: hot.address, expiresAt: p.expiresAt });
    return { account: hot.address, accountChainId: CHAIN, expiresAt: p.expiresAt, signature, endorsement };
  };
  const write = (bundle: ConsentBundle) => writeOwnedAccount({ client, stageManager, name: stage, bundle });
  await refused("expired consent", async () => write(await signedFor({ expiresAt: now - 60n })), /expired/);
  await refused("consent for the wrong node (lead's name)", async () => write(await signedFor({ name: `lead.${stage}` })), /recovers to/);
  await refused("consent for the wrong domain chainId (1)", async () => write(await signedFor({ recordsChainId: 1n })), /recovers to/);
  const outsider = privateKeyToAccount(generatePrivateKey());
  await refused("endorsement by a key outside the cast", async () => write(await makeConsentBundle(hot, outsider, { ...params, expiresAt })), /not a cast member/);
  await refused("endorsement by the Stage Manager's own key", async () => write(await makeConsentBundle(hot, smAccount, { ...params, expiresAt })), /not a cast member/);

  if (!send) {
    console.log(`\ndry run: --send lists ${hot.address} from ${smAccount.address} (writeOwnedAccount: proof key + ${accountsKey(CHAIN)})`);
    return summary();
  }

  // 3. Write.
  console.log("\n3. list it (Stage Manager key):");
  const w = await writeOwnedAccount({ client, stageManager, name: stage, bundle: good, log });
  log(`ensip28-check listed ${hot.address}: ${w.accounts.length} listed, endorsed by ${w.endorsedBy}, ${txUrl(NET, w.hash)}`);

  // 4. Read back and verify.
  console.log("\n4. read back from chain:");
  const blockNumber = await getBlockNumber(client, { cacheTime: 0 });
  const at = { blockNumber };
  const list = decodeAccountList(await readData(client, stage, accountsKey(CHAIN), at));
  expectThat(`${accountsKey(CHAIN)} holds the wallet`, list.ok && list.value.some((a) => isAddressEqual(a, hot.address)), list.ok ? `${list.value.length} listed` : list.reason);
  const raw = await readData(client, stage, proofKey(CHAIN, hot.address), at);
  const proof = decodeProof(raw);
  expectThat("proof key = abi.encode(expiresAt, signature)", proof.ok && proof.value.expiresAt === expiresAt && proof.value.signature === good.signature);
  const onChain = (over: { name?: string; recordsChainId?: bigint; now?: bigint }) =>
    verifyConsent({ ...params, account: hot.address, proof: raw, accountClient: client, accountBlockNumber: blockNumber, ...over });
  const v = await onChain({});
  expectThat("on-chain proof verifies (ecrecover)", v.ok && v.via === "ecrecover", v.ok ? v.via : v.reason);
  for (const [name, over] of [
    ["same proof checked after expiry fails", { now: expiresAt }],
    ["same proof checked for the wrong node fails", { name: `lead.${stage}` }],
    ["same proof checked for the wrong chainId fails", { recordsChainId: 1n }],
  ] as const) {
    const r = await onChain(over);
    expectThat(name, !r.ok, r.ok ? "verified!" : r.reason);
  }
  const view = await resolveStage(client, stage, at);
  const response = await signResponse(hot, {
    kind: RESPONSE_KIND,
    stage,
    member: `lead.${stage}`,
    term: null,
    onStage: false,
    tool: "ensip28-check",
    args: {},
    result: { check: "a response signed by the listed wallet" },
    payment: null,
    signedAt: Number(nowSeconds()),
  });
  const ok = await verifyResponse(view, response);
  expectThat("a response signed by the wallet is accepted", ok.ok, ok.ok ? `signer ${ok.value}` : ok.reason);

  if (!prune) return summary();

  // 5. Lapse, then prune.
  const waitMs = Number(expiresAt - nowSeconds() + 15n) * 1000;
  console.log(`\n5. waiting ${Math.ceil(waitMs / 1000)}s for the consent to lapse…`);
  await new Promise((r) => setTimeout(r, Math.max(0, waitMs)));
  const lapsed = await verifyResponse(await resolveStage(client, stage), response);
  expectThat("after expiry (still listed) the response is rejected", !lapsed.ok, lapsed.ok ? "accepted!" : lapsed.reason);
  const p = await pruneExpiredAccounts({ client, stageManager, name: stage, accountChainId: CHAIN, log });
  expectThat("prune removes the wallet", p.removed.some((r) => isAddressEqual(r.account, hot.address)), p.removed.map((r) => `${r.account}: ${r.reason}`).join("; "));
  if (p.hash) log(`ensip28-check pruned ${p.removed.length} (kept ${p.kept.length}): ${txUrl(NET, p.hash)}`);
  const after = { blockNumber: await getBlockNumber(client, { cacheTime: 0 }) };
  const list2 = decodeAccountList(await readData(client, stage, accountsKey(CHAIN), after));
  expectThat("the wallet is gone from the list", list2.ok && !list2.value.some((a: Address) => isAddressEqual(a, hot.address)));
  expectThat("its proof key is cleared", (await readData(client, stage, proofKey(CHAIN, hot.address), after)) === ("0x" as Hex));
  const pruned = await verifyResponse(await resolveStage(client, stage, after), response);
  expectThat("a response signed by the pruned wallet is rejected", !pruned.ok, pruned.ok ? "accepted!" : pruned.reason);
  return summary();
}

function summary() {
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (send) log(`ensip28-check: ${results.length - failed.length}/${results.length} checks passed${failed.length ? ` (failed: ${failed.map((f) => f.name).join("; ")})` : ""}`);
  if (failed.length) process.exitCode = 1;
}

main().catch((e) => {
  console.error(`ensip28-check stopped: ${(e as Error).message}`);
  process.exitCode = 1;
});
