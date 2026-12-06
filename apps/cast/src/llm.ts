/**
 * The cast's two LLM uses, through the official Anthropic SDK:
 *  - brief(): the role's system prompt comes from `agent-context` (nothing about the role is baked in here); the page
 *    text goes in as data, and the reply is the JSON object the role's prompt asks for.
 *  - draftReason(): the one-line takeover reason, hard 5 s timeout, no retries, on its own model (default Claude
 *    Haiku 5.5: a one-liner has to come back well inside 5 s). The audition uses the fixed fallback if it isn't
 *    ready, so it never delays the write.
 * Credentials: ANTHROPIC_API_KEY on a host, or an `ant auth login` profile locally (the zero-arg client finds either).
 * `pnpm --filter @understudy/cast llm-check` exercises both calls with the configured credentials.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import type { AgentContext } from "@understudy/ens";
import type { ReasonContext } from "./audition.js";

export type Llm = {
  brief(role: AgentContext, url: string, page: string, truncated: boolean): Promise<{ brief: unknown; model: string }>;
  draftReason(ctx: ReasonContext): Promise<string>;
};

/** brief(): per-attempt timeout and retries. Paid calls must finish inside the x402 window (see PAYMENT_WINDOW_SECONDS). */
export const BRIEF_LLM_TIMEOUT_MS = 90_000;
export const BRIEF_LLM_MAX_RETRIES = 1;

/**
 * Server-side refusal fallback (routes a declined request to another model by refusal category), for the models that
 * offer it. Claude Haiku 5.5 has none: there a refusal just means the fallback reason line is used.
 */
const SERVER_FALLBACK_MODELS = /^claude-(fable|mythos|opus-5|sonnet-5-5)/;
export const fallback = (model: string): Pick<Anthropic.Beta.MessageCreateParamsNonStreaming, "betas" | "fallbacks"> =>
  SERVER_FALLBACK_MODELS.test(model) ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" } : {};

function textOf(msg: Anthropic.Beta.BetaMessage): string {
  if (msg.stop_reason === "refusal") throw new Error(`model declined (${msg.stop_details?.category ?? "no category"})`);
  return msg.content
    .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
    .map((b) => b.text)
    .join("")
    .trim();
}

/**
 * Where the zero-arg client will find credentials, as far as can be told without a request (undefined = nowhere).
 * Only a hint for the boot log; `llm-check` is the real test.
 */
export function llmCredentials(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.ANTHROPIC_API_KEY) return "ANTHROPIC_API_KEY";
  if (env.ANTHROPIC_AUTH_TOKEN) return "ANTHROPIC_AUTH_TOKEN";
  if (env.ANTHROPIC_FEDERATION_RULE_ID) return "workload identity federation";
  const profiles = join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "anthropic");
  return existsSync(profiles) ? `an \`ant auth login\` profile (${profiles})` : undefined;
}

/** The first JSON object in the reply (tolerates a ```json fence); throws if there is none. */
export function parseJsonObject(text: string): Record<string, unknown> {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("reply has no JSON object");
  const v: unknown = JSON.parse(text.slice(start, end + 1));
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error("reply is not a JSON object");
  return v as Record<string, unknown>;
}

export function anthropicLlm(models: { brief: string; reason: string }, reasonTimeoutMs: number): Llm {
  // Lazy: a member without LLM credentials still boots, watches and takes the stage (fallback reason); brief() then
  // fails before /settle, so nobody is charged.
  let made: Anthropic | undefined;
  const llm = () => (made ??= new Anthropic());
  return {
    async brief(role, url, page, truncated) {
      const msg = await llm().beta.messages.create(
        {
          model: models.brief,
          max_tokens: 8000,
          ...fallback(models.brief),
          output_config: { effort: "low" },
          system: role.prompt,
          messages: [
            {
              role: "user",
              content:
                `URL: ${url}\n` +
                (truncated ? "Note: the page text was cut to fit; say so in caveats.\n" : "") +
                `<page>\n${page}\n</page>\n\nReply with the JSON object only.`,
            },
          ],
        },
        { timeout: BRIEF_LLM_TIMEOUT_MS, maxRetries: BRIEF_LLM_MAX_RETRIES },
      );
      return { brief: parseJsonObject(textOf(msg)), model: msg.model };
    },
    async draftReason({ me, onStage, failures }) {
      const msg = await llm().beta.messages.create(
        {
          model: models.reason,
          max_tokens: 1024,
          ...fallback(models.reason),
          output_config: { effort: "low" },
          system:
            "You write the one-line public reason an understudy agent records on-chain when it takes over a stage name " +
            "from a member that stopped answering. Write it from the new performer's side: the new performer takes " +
            "over from the member that stopped answering, never the reverse. Plain language, at most 140 characters, " +
            "no quotes, no markdown.",
          messages: [
            {
              role: "user",
              content:
                `New performer (taking the stage now): ${me}\n` +
                `Member that stopped answering (on stage since term ${onStage.term}): ${onStage.member}\n` +
                `New term: ${onStage.term + 1}\nFailed health checks: ${failures.join(" | ")}`,
            },
          ],
        },
        { timeout: reasonTimeoutMs, maxRetries: 0 },
      );
      const line = textOf(msg).split("\n")[0]?.replace(/^["']|["']$/g, "").trim();
      if (!line) throw new Error("empty reason");
      return line;
    },
  };
}
