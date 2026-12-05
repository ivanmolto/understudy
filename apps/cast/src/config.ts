/**
 * What a cast member is told by its host. Everything else (the role, the stage's endpoint and on-stage records, the
 * cast order, the payee and asset) is read from ENS at runtime. Keys never leave this module except as accounts; never
 * print or log one.
 */
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Hex } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { parseEndpoint } from "@understudy/ens";

const ROOT_ENV = resolve(dirname(fileURLToPath(import.meta.url)), "../../../.env");
/** Local runs read the repo's root .env; hosts set real environment variables (they win: loadEnvFile doesn't override). */
export function loadRootEnv() {
  if (existsSync(ROOT_ENV)) process.loadEnvFile(ROOT_ENV);
}

const PUBLIC_SEPOLIA_RPC = "https://ethereum-sepolia-rpc.publicnode.com";

export type CastConfig = {
  /** The stage name clients resolve, e.g. scribe.understudy.eth. */
  stage: string;
  /** This member's ENS name, as listed in `understudy-cast`. */
  member: string;
  castKey: PrivateKeyAccount;
  port: number;
  /** The URL this member writes to `agent-endpoint[mcp]` when it takes the stage. */
  publicUrl: string;
  rpcUrl: string;
  /** RPC per payment chain id (for the token's EIP-712 name/version and symbol/decimals). */
  paymentRpcUrls: Map<bigint, string>;
  facilitatorUrl: string;
  killSecret: string | undefined;
  probeIntervalMs: number;
  probeTimeoutMs: number;
  failuresToAudition: number;
  auditionStepMs: number;
  reasonTimeoutMs: number;
  /** brief() model. */
  llmModel: string;
  /** Takeover reason-line model (5 s budget). */
  reasonModel: string;
  /** Where hot-wallet consent bundles go (T5). Unset: the hot wallet is never listed and clients reject its answers. */
  stageManagerUrl: string | undefined;
  /** Hot-wallet rotation period. */
  rotateMs: number;
  /** ENSIP-28 consent lifetime of each hot wallet (≤ 2 h: the Stage Manager refuses longer). */
  consentSeconds: bigint;
};

/** Thrown for a host misconfiguration: the supervisor stops instead of restarting in a loop (exit 78, EX_CONFIG). */
export class ConfigError extends Error {
  override name = "ConfigError";
}

function need(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name];
  if (!v) throw new ConfigError(`Missing ${name} (see .env.example)`);
  return v;
}

function int(env: NodeJS.ProcessEnv, name: string, dflt: number, min: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return dflt;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) throw new ConfigError(`${name} must be an integer ≥ ${min}`);
  return n;
}

export const REASON_TIMEOUT_MS = 5_000;

/** The two LLM models (cli.ts llm-check uses the same defaults as a member). */
export function llmModels(env: NodeJS.ProcessEnv = process.env) {
  return { brief: env.CAST_LLM_MODEL || "claude-opus-5-5", reason: env.CAST_REASON_MODEL || "claude-haiku-5-5" };
}

/** The Stage Manager lists nothing longer than this. */
export const MAX_CONSENT_MINUTES = 120;

/** Two Sepolia blocks: the earlier writer's tx is mined before the next one in line re-reads. */
export const MIN_AUDITION_STEP_MS = 24_000;

export function readConfig(env: NodeJS.ProcessEnv = process.env): CastConfig {
  const stage = env.STAGE_NAME || `scribe.${need(env, "ENS_NAMESPACE")}.eth`;
  // CAST_MEMBER is the label under the stage name (lead, u1, u2); the key is CAST_PRIVATE_KEY on a host, or
  // CAST_<LABEL>_PRIVATE_KEY from the root .env for local runs.
  const label = need(env, "CAST_MEMBER");
  if (!/^[a-z0-9-]+$/.test(label)) throw new ConfigError("CAST_MEMBER must be a single DNS label (e.g. lead)");
  const keyVar = env.CAST_PRIVATE_KEY ? "CAST_PRIVATE_KEY" : `CAST_${label.toUpperCase().replace(/-/g, "_")}_PRIVATE_KEY`;
  const key = need(env, keyVar);
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new ConfigError(`${keyVar} is not a 32-byte hex key`);

  const port = int(env, "PORT", 8701, 1);
  const publicUrl = env.CAST_PUBLIC_URL || `http://localhost:${port}/mcp`;
  const endpoint = parseEndpoint(publicUrl);
  if (!endpoint.ok) throw new ConfigError(`CAST_PUBLIC_URL ${publicUrl}: ${endpoint.reason}`);

  const paymentRpcUrls = new Map<bigint, string>();
  paymentRpcUrls.set(84532n, env.BASE_SEPOLIA_RPC_URL || "https://sepolia.base.org");

  const auditionStepMs = int(env, "AUDITION_STEP_SECONDS", 30, 0) * 1000;
  if (auditionStepMs < MIN_AUDITION_STEP_MS && env.AUDITION_RACE_TEST !== "1") {
    throw new ConfigError(
      `AUDITION_STEP_SECONDS must be ≥ ${MIN_AUDITION_STEP_MS / 1000} (two Sepolia blocks); set AUDITION_RACE_TEST=1 only for the race test`,
    );
  }

  const rotateMinutes = int(env, "HOT_WALLET_ROTATE_MINUTES", 30, 1);
  const consentMinutes = int(env, "HOT_WALLET_CONSENT_MINUTES", MAX_CONSENT_MINUTES, 2);
  if (consentMinutes > MAX_CONSENT_MINUTES) throw new ConfigError(`HOT_WALLET_CONSENT_MINUTES must be ≤ ${MAX_CONSENT_MINUTES}`);
  // A wallet must outlive the next rotation with room for retries, or answers go unverifiable between the two.
  if (consentMinutes < 2 * rotateMinutes) {
    throw new ConfigError("HOT_WALLET_CONSENT_MINUTES must be at least twice HOT_WALLET_ROTATE_MINUTES");
  }
  let stageManagerUrl: string | undefined;
  if (env.STAGE_MANAGER_URL) {
    let u: URL;
    try {
      u = new URL(env.STAGE_MANAGER_URL);
    } catch {
      throw new ConfigError("STAGE_MANAGER_URL is not a URL");
    }
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname) || u.hostname.endsWith(".localhost");
    if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) {
      throw new ConfigError("STAGE_MANAGER_URL must be https (plain http only on loopback)");
    }
    stageManagerUrl = u.toString();
  }

  return {
    stage,
    member: `${label}.${stage}`,
    castKey: privateKeyToAccount(key as Hex),
    port,
    publicUrl,
    rpcUrl: env.CAST_RPC_URL || env.SEPOLIA_RPC_URL || PUBLIC_SEPOLIA_RPC,
    paymentRpcUrls,
    facilitatorUrl: (env.X402_FACILITATOR_URL || "https://x402.org/facilitator").replace(/\/+$/, ""),
    killSecret: env.CAST_KILL_SECRET || undefined,
    probeIntervalMs: int(env, "PROBE_INTERVAL_SECONDS", 10, 1) * 1000,
    probeTimeoutMs: int(env, "PROBE_TIMEOUT_SECONDS", 3, 1) * 1000,
    failuresToAudition: int(env, "PROBE_FAILURES", 3, 1),
    auditionStepMs,
    reasonTimeoutMs: REASON_TIMEOUT_MS,
    llmModel: llmModels(env).brief,
    reasonModel: llmModels(env).reason,
    stageManagerUrl,
    rotateMs: rotateMinutes * 60_000,
    consentSeconds: BigInt(consentMinutes * 60),
  };
}
