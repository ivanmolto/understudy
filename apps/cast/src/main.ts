/**
 * A cast member (plan T4). Boot: read config, check the chain recognises this member, read the role from
 * `agent-context`, serve MCP + /health + /kill, then watch the stage. A member never writes on boot (curtain call): it
 * reads the stage and joins the line like any understudy.
 *
 * Exit codes (apps/cast/bin/run.sh acts on them): 42 = killed via /kill (restart in 120 s); 78 = configuration or ENS
 * records say this member can't perform (the supervisor stops; fix and restart); anything else restarts at once.
 */
import { appendFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AGENT_CONTEXT_KEY, RESPONSE_KIND, nowSeconds, parseAgentContext, readText, signResponse } from "@understudy/ens";
import { Understudy } from "./audition.js";
import { bootChecks, clients, probe, readStage, takeover } from "./chain.js";
import { ConfigError, loadRootEnv, readConfig } from "./config.js";
import { HotWallet } from "./hot-wallet.js";
import { anthropicLlm, llmCredentials } from "./llm.js";
import { createMcp } from "./mcp.js";
import { fetchPage } from "./page.js";
import { KILL_EXIT_CODE, createCastServer } from "./server.js";
import { httpFacilitator, offerCache, paymentClients, resolveOffer } from "./x402.js";

const EX_CONFIG = 78;
const VERSION = "0.1.0";
const NOTES_LOG = resolve(dirname(fileURLToPath(import.meta.url)), "../../../notes/LOG.md");

loadRootEnv();

let label = process.env.CAST_MEMBER ?? "cast";
const log = (line: string) => console.log(`${new Date().toISOString()} [${label}] ${line}`);
/** Tx lines also go to notes/LOG.md on a local run (CLAUDE.md: log every tx hash); hosts have no notes/. */
const txLog = (line: string) => {
  log(line);
  if (existsSync(dirname(NOTES_LOG)) && process.env.CAST_NOTES_LOG !== "0") {
    appendFileSync(NOTES_LOG, `- ${new Date().toISOString()} [T4 cast ${label}] ${line}\n`);
  }
};

function stop(code: number, why: string): never {
  log(`⛔ ${why}`);
  process.exit(code);
}

async function main() {
  let cfg;
  try {
    cfg = readConfig();
  } catch (e) {
    if (e instanceof ConfigError) stop(EX_CONFIG, e.message);
    throw e;
  }
  label = cfg.member;
  const { client, signer } = clients(cfg);
  log(`booting ${cfg.member} (key ${cfg.castKey.address}) for ${cfg.stage}, public URL ${cfg.publicUrl}`);

  const problems = await bootChecks(cfg, client, log);
  if (problems.length) stop(EX_CONFIG, `the chain doesn't recognise this member: ${problems.join("; ")}`);

  const role = parseAgentContext(await readText(client, cfg.stage, AGENT_CONTEXT_KEY));
  if (!role.ok) stop(EX_CONFIG, `agent-context is malformed: ${role.reason}`);
  if (!role.value) stop(EX_CONFIG, "agent-context is empty: no role to perform");
  const script = role.value;
  log(`role "${script.name}" (prompt ${script.promptHash.slice(0, 10)}…), tools: ${script.tools.map((t) => `${t.name} @ ${t.price.amount} ${t.price.symbol} base units`).join(", ")}`);

  const hot = new HotWallet();
  log(`hot wallet ${hot.address} (in memory; listed under ENSIP-28 by the Stage Manager from T5)`);

  const llm = anthropicLlm({ brief: cfg.llmModel, reason: cfg.reasonModel }, cfg.reasonTimeoutMs);
  const creds = llmCredentials();
  log(
    creds
      ? `LLM: brief ${cfg.llmModel}, reason ${cfg.reasonModel}, credentials from ${creds}`
      : `⚠️ LLM: no Anthropic credentials found: brief() will fail (nobody is charged) and takeovers use the fixed reason. Set ANTHROPIC_API_KEY or run \`ant auth login\`, then \`pnpm --filter @understudy/cast llm-check\``,
  );
  const facilitator = httpFacilitator(cfg.facilitatorUrl);
  const payClient = paymentClients(cfg.paymentRpcUrls);
  const offers = new Map(
    script.tools.map((t) => [
      t.name,
      offerCache(async () =>
        resolveOffer({ client, stage: cfg.stage, price: t.price, supportedNetworks: await facilitator.supported(), paymentClient: payClient }),
      ),
    ]),
  );

  const understudy = new Understudy({
    me: cfg.member,
    readStage: () => readStage(client, cfg.stage),
    probe: (url) => probe(url, cfg.probeTimeoutMs),
    takeStage: takeover(cfg, client, signer, txLog),
    draftReason: (ctx) => llm.draftReason(ctx),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log,
    failuresToAudition: cfg.failuresToAudition,
    stepMs: cfg.auditionStepMs,
  });
  const onStageNow = () => understudy.last.onStage?.member === cfg.member;

  const mcp = createMcp({
    serverInfo: { name: `${script.name} (${cfg.member})`, version: VERSION },
    role: script,
    impls: {
      brief: async ({ url }) => {
        const page = await fetchPage(url!);
        const out = await llm.brief(script, page.url, page.text, page.truncated);
        return { url: page.url, truncated: page.truncated, model: out.model, brief: out.brief };
      },
    },
    offer: (tool) => offers.get(tool.name)!(),
    facilitator,
    sign: (tool, args, result, payment) =>
      signResponse(hot.account, {
        kind: RESPONSE_KIND,
        stage: cfg.stage,
        member: cfg.member,
        term: understudy.last.onStage?.term ?? null,
        onStage: onStageNow(),
        tool,
        args,
        result,
        payment,
        signedAt: Number(nowSeconds()),
      }),
    log,
  });

  const server = createCastServer({
    health: () => ({
      ok: true,
      member: cfg.member,
      stage: cfg.stage,
      onStage: onStageNow(),
      term: understudy.last.onStage?.term ?? null,
      onStageMember: understudy.last.onStage?.member ?? null,
      failures: understudy.failureCount,
      hotWallet: hot.address,
      url: cfg.publicUrl,
      version: VERSION,
    }),
    mcp,
    killSecret: cfg.killSecret,
    onKill: () => process.exit(KILL_EXIT_CODE),
    log,
  });
  await new Promise<void>((r) => server.listen(cfg.port, r));
  log(`serving /mcp, /health${cfg.killSecret ? ", /kill" : " (no /kill: CAST_KILL_SECRET unset)"} on :${cfg.port}`);
  log("curtain call: joining as an understudy; a member never writes on boot");

  let stopping = false;
  const shutdown = (sig: string) => {
    stopping = true;
    log(`${sig}: closing`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2_000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  let lastState = "";
  while (!stopping) {
    const started = Date.now();
    const out = await understudy.tick();
    const summary =
      out.state === "on-stage" ? `on stage (term ${out.term})`
      : out.state === "healthy" ? `watching ${out.member} (term ${out.term})`
      : out.state === "suspect" ? `suspect ${out.member} (${out.failures} failed)`
      : out.state === "took-stage" ? `took stage: ${out.result.outcome}`
      : out.state === "error" ? `error: ${out.error}`
      : `${out.state}: ${out.why}`;
    if (summary !== lastState && out.state !== "suspect") log(summary);
    lastState = summary;
    await new Promise((r) => setTimeout(r, Math.max(0, cfg.probeIntervalMs - (Date.now() - started))));
  }
}

main().catch((e: Error) => {
  log(`💥 ${e.stack ?? e.message}`);
  process.exit(1);
});
