/**
 * Read the Audience call log back from Upstash and summarise a window (the T6 DoD: success rate across a failover).
 *
 *   pnpm --filter @understudy/audience report                 # last 30 minutes
 *   pnpm --filter @understudy/audience report --minutes 90
 *   pnpm --filter @understudy/audience report --calls         # also print each call, oldest first
 *   pnpm --filter @understudy/audience report --from 2026-12-05T22:23:00Z --to 2026-12-05T22:45:10Z
 */
import { formatUnits } from "viem";
import { CALL_LOG_DEFAULT_MAX, readCallLog, summarizeCallLog, upstash, upstashFromEnv } from "@understudy/ens";
import { loadRootEnv } from "./config.js";
import { paymentTxUrl } from "./x402-client.js";

loadRootEnv();
const argv = process.argv.slice(2);
const flag = (name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const minutes = Number(flag("--minutes") ?? 30);
if (!Number.isFinite(minutes) || minutes <= 0) throw new Error("--minutes must be a positive number");
const creds = upstashFromEnv(process.env);
if (!creds) {
  console.error("Missing UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN");
  process.exit(78);
}

const { entries, skipped } = await readCallLog(upstash(creds), CALL_LOG_DEFAULT_MAX);
const time = (name: string) => {
  const v = flag(name);
  if (v === undefined) return undefined;
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw new Error(`${name} must be an ISO time`);
  return t;
};
const to = time("--to") ?? Date.now();
const since = time("--from") ?? to - minutes * 60_000;
const window = entries.filter((e) => e.at >= since && e.at <= to).sort((a, b) => a.at - b.at);
const s = summarizeCallLog(window);
const t = (ms?: number) => (ms === undefined ? "-" : new Date(ms).toISOString().replace("T", " ").slice(0, 19) + "Z");

console.log(`Audience log ${t(since)} → ${t(to)} (first call ${t(s.from)}, last ${t(s.to)}): ${s.calls} calls${skipped ? `, ${skipped} unreadable entries skipped` : ""}`);
if (!s.calls) process.exit(0);
console.log(`  success   ${s.ok}/${s.calls} = ${(100 * s.successRate).toFixed(1)}%  (answered + ENSIP-28 verified + paid by name)`);
console.log(`  verified  ${s.verified}, rejected signatures ${s.rejected}, paid ${s.paid}`);
for (const [k, v] of Object.entries(s.amounts)) console.log(`  paid      ${formatUnits(v, 6)} (base units ${v}) of ${k}`);
if (Object.keys(s.failedAt).length) console.log(`  failures  ${Object.entries(s.failedAt).map(([k, v]) => `${k} ${v}`).join(", ")}`);
if (s.latencyMs) console.log(`  latency   p50 ${s.latencyMs.p50} ms, p95 ${s.latencyMs.p95} ms (successful calls)`);
console.log(`  answered by ${Object.entries(s.members).map(([m, n]) => `${m} ×${n}`).join(", ") || "-"}`);
console.log(`  failovers ${s.failovers.length}`);
for (const f of s.failovers) {
  console.log(`    ${t(f.at)} term ${f.fromTerm} ${f.fromMember} → term ${f.toTerm} ${f.toMember}; ${f.failedCalls} failed call(s) in between`);
}
if (argv.includes("--calls")) {
  for (const e of window) {
    console.log(
      `${t(e.at)} ${e.ok ? "✅" : "❌"} term ${e.onStage?.term ?? "?"} ${e.member ?? e.onStage?.member ?? "?"} ${e.latencyMs} ms` +
        `${e.failedAt ? ` [${e.failedAt}] ${e.error}` : ""}${e.payment ? ` ${paymentTxUrl(e.payment.network, e.payment.transaction)}` : ""}`,
    );
  }
}
