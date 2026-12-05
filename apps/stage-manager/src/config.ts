/**
 * What the Stage Manager is told by its host. Its key comes from STAGE_MANAGER_PRIVATE_KEY (root .env locally, a real
 * env var on a host) and never leaves this module except as an account; never print or log it.
 */
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Hex } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";

const ROOT_ENV = resolve(dirname(fileURLToPath(import.meta.url)), "../../../.env");
export function loadRootEnv() {
  if (existsSync(ROOT_ENV)) process.loadEnvFile(ROOT_ENV);
}

const PUBLIC_SEPOLIA_RPC = "https://ethereum-sepolia-rpc.publicnode.com";

export class ConfigError extends Error {
  override name = "ConfigError";
}

export type SmConfig = {
  stage: string;
  key: PrivateKeyAccount;
  port: number;
  rpcUrl: string;
  pruneIntervalMs: number;
  /** Longest consent accepted (s). ENSIP-28 allows two years; the cast uses 2 h and nothing longer is listed. */
  maxWindowSeconds: bigint;
  /** One accepted bundle per cast key per this many ms. */
  minIntervalMs: number;
  maxPending: number;
};

function int(env: NodeJS.ProcessEnv, name: string, dflt: number, min: number, max = Number.MAX_SAFE_INTEGER): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return dflt;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new ConfigError(`${name} must be an integer in [${min}, ${max}]`);
  return n;
}

export const MAX_CONSENT_MINUTES = 120;

export function readConfig(env: NodeJS.ProcessEnv = process.env): SmConfig {
  const ns = env.ENS_NAMESPACE;
  const stage = env.STAGE_NAME || (ns ? `scribe.${ns}.eth` : "");
  if (!stage) throw new ConfigError("Missing STAGE_NAME or ENS_NAMESPACE (see .env.example)");
  const raw = env.STAGE_MANAGER_PRIVATE_KEY;
  if (!raw) throw new ConfigError("Missing STAGE_MANAGER_PRIVATE_KEY (see .env.example)");
  if (!/^0x[0-9a-fA-F]{64}$/.test(raw)) throw new ConfigError("STAGE_MANAGER_PRIVATE_KEY is not a 32-byte hex key");
  return {
    stage,
    key: privateKeyToAccount(raw as Hex),
    // Not PORT: the root .env sets PORT for the cast member it runs locally. On a host, set STAGE_MANAGER_PORT.
    port: int(env, "STAGE_MANAGER_PORT", 8700, 1),
    rpcUrl: env.STAGE_MANAGER_RPC_URL || env.SEPOLIA_RPC_URL || PUBLIC_SEPOLIA_RPC,
    pruneIntervalMs: int(env, "PRUNE_INTERVAL_SECONDS", 300, 10) * 1000,
    maxWindowSeconds: BigInt(int(env, "MAX_CONSENT_MINUTES", MAX_CONSENT_MINUTES, 1, MAX_CONSENT_MINUTES) * 60),
    minIntervalMs: int(env, "CONSENT_MIN_INTERVAL_SECONDS", 60, 0) * 1000,
    maxPending: int(env, "CONSENT_MAX_PENDING", 10, 1),
  };
}
