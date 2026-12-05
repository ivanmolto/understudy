/**
 * Operator CLI for the cast (reads the root .env like the members do):
 *   status [--blocks N]  who is on stage, the endpoint, each member's /health, and the takeover timeline of the last
 *                        N blocks (default 300, ≈ 1 h), from chain, with the timeline's sender checks
 *   kill                 resolve agent-endpoint[mcp] from ENS and POST /kill there with CAST_KILL_SECRET
 *                        (what the "Pull the plug" button does)
 *   llm-check [URL]      both LLM calls with this machine's credentials: the takeover reason line (must come back
 *                        inside the member's 5 s budget) and one brief() of URL (default https://example.com) with the
 *                        role read from agent-context. Costs one small Haiku call and one Opus call.
 */
import { createPublicClient, http, type PublicClient } from "viem";
import { getBlockNumber } from "viem/actions";
import { sepolia } from "viem/chains";
import { AGENT_CONTEXT_KEY, NETWORKS, parseAgentContext, readText, takeoverTimeline, txUrl } from "@understudy/ens";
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
  if (s.endpoint.ok && s.endpoint.url) {
    const p = await probe(healthUrl(s.endpoint.url), 3000);
    console.log(`  /health  : ${p.ok ? `answers${p.member ? ` as ${p.member}` : ""}` : `no answer (${p.error})`}`);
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
