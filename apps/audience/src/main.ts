/**
 * The Audience (plan T6): the live traffic. Every AUDIENCE_INTERVAL_SECONDS (default 20) it resolves the stage name,
 * calls `brief(url)` on a real page from its list, pays by name (ENSIP-31 → addr → x402), verifies the signed answer
 * against the stage's ENSIP-28 owned accounts, and appends {endpoint, member, signer, verified, paid, latency, …} to
 * the capped Upstash list that understudy.show reads.
 *
 *   pnpm --filter @understudy/audience start             # the loop (needs UPSTASH_REDIS_REST_URL/TOKEN)
 *   pnpm --filter @understudy/audience start --once      # one call, print the entry, exit (still logs to Upstash)
 *   pnpm --filter @understudy/audience start --no-redis  # print only (local check before Upstash exists)
 *
 * Exit 78 on a configuration error (don't restart in a loop); anything else is a crash and may be restarted.
 */
import { createPublicClient, formatUnits, http, type PublicClient } from "viem";
import { sepolia } from "viem/chains";
import {
  ANSWER_LOG_VERSION,
  checkSettlement,
  memberProofReads,
  proveMember,
  pushCallLog,
  pushKeptAnswer,
  resolveStage,
  upstash,
  type CallLogEntry,
  type SignedResponse,
  type Upstash,
} from "@understudy/ens";
import { performCall, type CallDeps } from "./call.js";
import { ConfigError, loadRootEnv, readConfig } from "./config.js";
import { callTool } from "./mcp-client.js";
import { expectedPayment, paymentTxUrl, tokenBalance, tokenInfoCache } from "./x402-client.js";

const EX_CONFIG = 78;
const BALANCE_EVERY_MS = 5 * 60_000;
const BACKLOG_MAX = 500;

const ts = () => new Date().toISOString().slice(11, 19);
const log = (line: string) => console.log(`${ts()} ${line}`);

function describe(e: CallLogEntry): string {
  const who = e.member ?? (e.memberClaim ? `${e.memberClaim} (unproven)` : (e.onStage?.member ?? "?"));
  const term = e.onStage ? `term ${e.onStage.term}` : "term ?";
  const base = `${e.ok ? "✅" : "❌"} ${who} (${term}) ${e.latencyMs} ms ${e.url}`;
  if (!e.ok) return `${base}\n         failed at ${e.failedAt}: ${e.error}${e.signer ? ` (signer ${e.signer})` : ""}`;
  const paid = e.payment ? ` paid ${e.payment.amount} → ${e.payment.payTo} tx ${e.payment.transaction} (confirmed in block ${e.payment.block})` : " free";
  return `${base}${e.model ? ` [${e.model}]` : ""}\n         signer ${e.signer} ✅ ENSIP-28${paid}${e.verifyNote ? `\n         note: ${e.verifyNote}` : ""}`;
}

async function main() {
  loadRootEnv();
  const argv = process.argv.slice(2);
  const once = argv.includes("--once");
  const noRedis = argv.includes("--no-redis");
  const cfg = readConfig();
  if (!cfg.upstash && !noRedis) throw new ConfigError("Missing UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN (or pass --no-redis for a local check)");
  const redis: Upstash | undefined = noRedis ? undefined : upstash(cfg.upstash!);

  const client = createPublicClient({ chain: sepolia, transport: http(cfg.rpcUrl) }) as PublicClient;
  const paymentClients = new Map<bigint, PublicClient>();
  for (const [id, url] of cfg.paymentRpcUrls) paymentClients.set(id, createPublicClient({ transport: http(url) }) as PublicClient);
  const paymentClient = (id: bigint) => paymentClients.get(id);
  const tokenInfo = tokenInfoCache(paymentClient);
  const reads = memberProofReads(client);

  // One real answer per hot wallet, for the rogue-server replay on understudy.show (KeptAnswer). Best effort: a failed
  // write is retried on that wallet's next answer, and never touches the call itself.
  const keptSigners = new Set<string>();
  function keepAnswer(signed: SignedResponse, e: CallLogEntry) {
    const k = signed.signedBy.toLowerCase();
    if (!redis || keptSigners.has(k)) return;
    keptSigners.add(k);
    pushKeptAnswer(redis, { v: ANSWER_LOG_VERSION, at: e.at, member: e.member, signed }).catch((err: Error) => {
      keptSigners.delete(k);
      log(`⚠️ keeping the answer from ${signed.signedBy} failed: ${err.message}`);
    });
  }

  const deps: CallDeps = {
    accepted: cfg.accepted,
    payer: cfg.payer,
    resolve: () => resolveStage(client, cfg.stage),
    callTool: (endpoint, name, args, opts) => callTool(endpoint, name, args, opts),
    tokenInfo,
    checkSettlement: async (chainId, tx, expected) => {
      const pc = paymentClient(chainId);
      return pc ? checkSettlement(pc, tx, expected) : { ok: false, kind: "unreadable", reason: `no RPC for chain ${chainId}` };
    },
    proveMember: (view, signed) => proveMember(view, signed, reads),
    nowMs: () => Date.now(),
    onVerified: keepAnswer,
    callTimeoutMs: cfg.callTimeoutMs,
    offerTimeoutMs: cfg.offerTimeoutMs,
    maxAuthorizationSeconds: cfg.maxAuthorizationSeconds,
  };

  log(`Audience for ${cfg.stage}: payer ${cfg.payer.address}, every ${cfg.intervalMs / 1000}s, ${cfg.urls.length} pages, ` +
    `${redis ? `logging to Upstash (cap ${cfg.logMax})` : "NOT logging (--no-redis)"}`);

  // What one call costs, by name; and how many calls the wallet can pay for.
  let lastBalanceAt = 0;
  async function checkBalance() {
    lastBalanceAt = Date.now();
    try {
      const view = await deps.resolve();
      const tool = view.context.role.ok ? view.context.role.value?.tools.find((t) => t.name === "brief") : undefined;
      if (!tool) return log("⚠️ balance check: no brief tool in agent-context");
      const want = expectedPayment(view, tool, cfg.accepted);
      if (!want.ok) return log(`⚠️ balance check: ${want.reason}`);
      const pc = paymentClient(want.value.chainId)!;
      const [bal, info] = await Promise.all([tokenBalance(pc, want.value.asset, cfg.payer.address), tokenInfo(want.value.chainId, want.value.asset)]);
      const price = BigInt(want.value.amount);
      const calls = price > 0n ? bal / price : undefined;
      const line = `wallet ${formatUnits(bal, info.decimals)} ${info.symbol} on ${want.value.network}; price ${formatUnits(price, info.decimals)} ${info.symbol} → ` +
        `${calls === undefined ? "free" : `${calls} calls left (~${((Number(calls) * cfg.intervalMs) / 3_600_000).toFixed(1)} h)`}; payee by name ${want.value.payTo}`;
      log(calls !== undefined && calls < 30n ? `⚠️ ${line}` : line);
    } catch (e) {
      log(`⚠️ balance check failed: ${(e as Error).message.split("\n")[0]}`);
    }
  }
  await checkBalance();

  const backlog: CallLogEntry[] = [];
  async function record(e: CallLogEntry) {
    if (!redis) return;
    backlog.push(e);
    if (backlog.length > BACKLOG_MAX) {
      backlog.splice(0, backlog.length - BACKLOG_MAX);
      log(`⚠️ Upstash backlog over ${BACKLOG_MAX}: dropped the oldest entries`);
    }
    while (backlog.length) {
      try {
        await pushCallLog(redis, backlog[0]!, cfg.logMax);
        backlog.shift();
      } catch (e) {
        log(`⚠️ Upstash write failed (${backlog.length} pending): ${(e as Error).message}`);
        return;
      }
    }
  }

  let stopping = false;
  let wakeup: { timer: NodeJS.Timeout; resolve: () => void } | undefined;
  const stop = (sig: string) => {
    if (stopping) process.exit(130);
    stopping = true;
    log(`${sig}: stopping after the current call`);
    if (wakeup) {
      clearTimeout(wakeup.timer);
      wakeup.resolve();
    }
  };
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));

  let i = Math.floor(Math.random() * cfg.urls.length);
  const stats = { calls: 0, ok: 0, paid: 0, rejected: 0 };

  while (!stopping) {
    const started = Date.now();
    const url = cfg.urls[i++ % cfg.urls.length]!;
    const entry = await performCall(deps, url);
    stats.calls++;
    if (entry.ok) stats.ok++;
    if (entry.paid) stats.paid++;
    if (entry.signer && !entry.verified) stats.rejected++;
    log(describe(entry));
    if (entry.payment) log(`         ${paymentTxUrl(entry.payment.network, entry.payment.transaction)}`);
    await record(entry);
    if (once) {
      console.log(JSON.stringify(entry, null, 2));
      break;
    }
    if (stats.calls % 10 === 0) {
      log(`— ${stats.ok}/${stats.calls} ok (${((100 * stats.ok) / stats.calls).toFixed(1)}%), ${stats.paid} paid, ${stats.rejected} rejected signatures`);
    }
    if (Date.now() - lastBalanceAt > BALANCE_EVERY_MS) await checkBalance();
    const wait = started + cfg.intervalMs - Date.now();
    if (wait > 0 && !stopping) await new Promise<void>((resolve) => (wakeup = { timer: setTimeout(resolve, wait), resolve }));
    wakeup = undefined;
  }
  if (backlog.length) log(`⚠️ ${backlog.length} entries never reached Upstash`);
}

main().catch((e) => {
  if (e instanceof ConfigError) {
    console.error(`config: ${e.message}`);
    process.exit(EX_CONFIG);
  }
  console.error(e);
  process.exit(1);
});
