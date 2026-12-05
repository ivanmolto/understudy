/**
 * Operator CLI for the cast (reads the root .env like the members do):
 *   status [--blocks N]  who is on stage, the endpoint, its /health, the takeover timeline (whole history, or the last
 *                        N blocks) with the timeline's sender checks, and ENSIP-28: the hot wallets listed now (each
 *                        verified, with its consent countdown) and every change to the list (rotations and prunes)
 *   kill                 resolve agent-endpoint[mcp] from ENS and POST /kill there with CAST_KILL_SECRET
 *                        (what the "Pull the plug" button does)
 *   llm-check [URL]      both LLM calls with this machine's credentials: the takeover reason line (must come back
 *                        inside the member's 5 s budget) and one brief() of URL (default https://example.com) with the
 *                        role read from agent-context. Costs one small Haiku call and one Opus call.
 */
import { createPublicClient, getAddress, http, isAddressEqual, type Address, type PublicClient } from "viem";
import { getBlockNumber } from "viem/actions";
import { sepolia } from "viem/chains";
import {
  AGENT_CONTEXT_KEY,
  NETWORKS,
  accountsKey,
  decodeAccountList,
  nowSeconds,
  ownedAccountsTimeline,
  parseAgentContext,
  proofKey,
  readData,
  readText,
  takeoverTimeline,
  txUrl,
  verifyConsent,
} from "@understudy/ens";
import { healthUrl } from "./audition.js";
import { probe, readStage } from "./chain.js";
import { REASON_TIMEOUT_MS, llmModels, loadRootEnv } from "./config.js";
import { anthropicLlm, llmCredentials } from "./llm.js";
import { fetchPage } from "./page.js";

loadRootEnv();
const env = process.env;
const STAGE = env.STAGE_NAME || `scribe.${env.ENS_NAMESPACE}.eth`;
const PUBLIC = "https://ethereum-sepolia-rpc.publicnode.com";
const client = createPublicClient({ chain: sepolia, transport: http(env.SEPOLIA_RPC_URL || PUBLIC) }) as PublicClient;
const logsClient = createPublicClient({ chain: sepolia, transport: http(env.SEPOLIA_LOGS_RPC_URL || PUBLIC) }) as PublicClient;

/** Timeline of the last `blocks` blocks, or by default the whole history (from the stage resolver's deploy block). */
async function status(blocks: bigint | undefined) {
  const s = await readStage(client, STAGE);
  console.log(`stage ${STAGE} @ block ${s.blockNumber}`);
  console.log(`  on stage : ${s.onStage.ok ? JSON.stringify(s.onStage.value ?? null) : `MALFORMED (${s.onStage.reason})`}`);
  console.log(`  endpoint : ${s.endpoint.ok ? (s.endpoint.url ?? "(empty)") : `MALFORMED (${s.endpoint.reason})`}`);
  console.log(`  cast     : ${s.cast.ok ? s.cast.value.map((c) => `${c.priority}:${c.member}`).join("  ") : `MALFORMED (${s.cast.reason})`}`);
  let signing: Address | undefined;
  if (s.endpoint.ok && s.endpoint.url) {
    const p = await probe(healthUrl(s.endpoint.url), 3000);
    console.log(`  /health  : ${p.ok ? `answers${p.member ? ` as ${p.member}` : ""}` : `no answer (${p.error})`}`);
    signing = p.ok ? await hotWalletOf(s.endpoint.url) : undefined;
  }
  let fromBlock: bigint | undefined;
  if (blocks !== undefined) {
    const latest = await getBlockNumber(client, { cacheTime: 0 });
    fromBlock = latest > blocks ? latest - blocks : 0n;
  }
  const timeline = await takeoverTimeline(client, STAGE, { logsClient, fromBlock });
  console.log(`takeovers ${fromBlock === undefined ? "since the stage resolver was deployed" : `since block ${fromBlock}`} (${timeline.length}):`);
  for (const t of timeline) {
    const r = t.record.ok ? t.record.value : undefined;
    console.log(
      `  #${t.blockNumber} term ${r?.term ?? "?"} ${r?.member ?? t.record.raw} ← ${t.sender}` +
        `${t.endpoint ? ` endpoint ${t.endpoint}` : ""}${t.senderIsMember === true ? " ✅ sender is member key" : ""}` +
        `${t.flags.length ? ` ⚠️ ${t.flags.join("; ")}` : ""}\n      reason: ${r?.reason ?? "-"}\n      ${txUrl(NETWORKS.sepolia, t.txHash)}`,
    );
  }
  await ownedAccounts(s.blockNumber, fromBlock, signing);
}

/** The hot wallet the on-stage member signs with now, from its /health (informational; never trusted for checks). */
async function hotWalletOf(endpoint: string): Promise<Address | undefined> {
  try {
    const j = (await (await fetch(healthUrl(endpoint), { signal: AbortSignal.timeout(3000) })).json()) as { hotWallet?: string };
    return j.hotWallet ? getAddress(j.hotWallet) : undefined;
  } catch {
    return undefined;
  }
}

/** The Stage Manager's address from its /health, to flag list writes by anyone else. */
async function stageManagerAddress(): Promise<Address | undefined> {
  if (!env.STAGE_MANAGER_URL) return undefined;
  try {
    const j = (await (await fetch(new URL("health", env.STAGE_MANAGER_URL.replace(/\/?$/, "/")), { signal: AbortSignal.timeout(3000) })).json()) as { stageManager?: string };
    return j.stageManager ? getAddress(j.stageManager) : undefined;
  } catch {
    return undefined;
  }
}

/** ENSIP-28 on the records chain: the list now, each wallet verified, and every change to it. */
async function ownedAccounts(blockNumber: bigint, fromBlock: bigint | undefined, signing: Address | undefined) {
  const chainId = BigInt(NETWORKS.sepolia.chainId);
  const now = nowSeconds();
  const list = decodeAccountList(await readData(client, STAGE, accountsKey(chainId), { blockNumber }));
  if (!list.ok) return console.log(`ENSIP-28 ${accountsKey(chainId)}: MALFORMED (${list.reason})`);
  console.log(`ENSIP-28 ${accountsKey(chainId)} @ block ${blockNumber}: ${list.value.length} hot wallet(s)`);
  for (const account of list.value) {
    const proof = await readData(client, STAGE, proofKey(chainId, account), { blockNumber });
    const c = await verifyConsent({ recordsChainId: chainId, name: STAGE, accountChainId: chainId, account, proof, now, accountClient: client, accountBlockNumber: blockNumber });
    const mark = c.ok ? `✅ ${c.via}, consent ${Math.floor(Number(c.expiresAt - now) / 60)} min left` : `❌ ${c.reason}`;
    console.log(`  ${account} ${mark}${signing && isAddressEqual(signing, account) ? "  ← the on-stage member signs with this" : ""}`);
  }
  if (signing && !list.value.some((a) => isAddressEqual(a, signing))) {
    console.log(`  ⚠️ the on-stage member signs with ${signing}, which is NOT listed: clients reject its answers`);
  }
  const expectedWriter = await stageManagerAddress();
  const history = await ownedAccountsTimeline(client, STAGE, { logsClient, accountChainId: chainId, fromBlock, expectedWriter });
  console.log(`list changes ${fromBlock === undefined ? "since the stage resolver was deployed" : `since block ${fromBlock}`} (${history.length}):`);
  for (const h of history) {
    const diff = [...h.added.map((a) => `+${a}`), ...h.removed.map((a) => `-${a}`)].join(" ") || "(no change)";
    console.log(`  #${h.blockNumber} ${h.accounts?.length ?? "?"} listed  ${diff}  ← ${h.sender}${h.flags.length ? ` ⚠️ ${h.flags.join("; ")}` : ""}\n      ${txUrl(NETWORKS.sepolia, h.txHash)}`);
  }
}

async function kill() {
  const secret = env.CAST_KILL_SECRET;
  if (!secret) throw new Error("CAST_KILL_SECRET is not set");
  const s = await readStage(client, STAGE);
  if (!s.endpoint.ok || !s.endpoint.url) throw new Error("agent-endpoint[mcp] is empty or malformed: nobody to kill");
  const url = new URL("kill", s.endpoint.url).toString();
  const who = s.onStage.ok ? s.onStage.value?.member : undefined;
  console.log(`killing ${who ?? "?"} at ${url} (term ${s.onStage.ok ? s.onStage.value?.term : "?"})`);
  const res = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(5000) });
  console.log(`→ HTTP ${res.status} ${await res.text()}`);
}

async function llmCheck(url: string) {
  const models = llmModels(env);
  console.log(`credentials: ${llmCredentials() ?? "none found (set ANTHROPIC_API_KEY or run `ant auth login`)"}`);
  const llm = anthropicLlm(models, REASON_TIMEOUT_MS);
  const onStage = { member: `lead.${STAGE}`, term: 0, since: 0, reason: "" };
  let t = Date.now();
  try {
    const line = await llm.draftReason({ me: `u1.${STAGE}`, onStage, failures: ["ECONNREFUSED", "ECONNREFUSED", "timeout after 3s"] });
    const ms = Date.now() - t;
    console.log(`reason (${models.reason}): ${ms} ms${ms > REASON_TIMEOUT_MS ? " ⚠️ over the 5 s budget" : " ✅"}\n  ${line}`);
  } catch (e) {
    console.log(`reason (${models.reason}): ❌ ${(e as Error).message} after ${Date.now() - t} ms (a member would use the fixed line)`);
  }
  const role = parseAgentContext(await readText(client, STAGE, AGENT_CONTEXT_KEY));
  if (!role.ok || !role.value) throw new Error(`agent-context of ${STAGE} is ${role.ok ? "empty" : `malformed: ${role.reason}`}`);
  t = Date.now();
  const page = await fetchPage(url);
  const out = await llm.brief(role.value, page.url, page.text, page.truncated);
  console.log(`brief (${out.model}) of ${page.url}: ${Date.now() - t} ms ✅\n${JSON.stringify(out.brief, null, 2)}`);
}

const [cmd, ...rest] = process.argv.slice(2);
const blocksArg = rest.indexOf("--blocks");
const blocks = blocksArg >= 0 ? BigInt(rest[blocksArg + 1] ?? "0") : undefined;
const run =
  cmd === "kill" ? kill()
  : cmd === "status" ? status(blocks)
  : cmd === "llm-check" ? llmCheck(rest[0] ?? "https://example.com")
  : undefined;
if (!run) {
  console.error("usage: cli.ts status [--blocks N] | kill | llm-check [URL]");
  process.exit(2);
}
run.catch((e: Error) => {
  console.error(e.message);
  process.exit(1);
});
