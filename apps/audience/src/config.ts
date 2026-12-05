/**
 * What the Audience is told by its host: its own wallet, the asset it holds (and so accepts to pay in), its RPCs, how
 * often to call, which pages to brief, and where to log. Everything about the stage (endpoint, role, price, payee,
 * valid signers) is read from ENS on every call. Never print or log the key.
 */
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getAddress, type Address, type Hex } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { BASE_SEPOLIA_CHAIN_ID, CALL_LOG_DEFAULT_MAX, upstashFromEnv, type AcceptedLocation, type UpstashCreds } from "@understudy/ens";

const ROOT_ENV = resolve(dirname(fileURLToPath(import.meta.url)), "../../../.env");
/** Local runs read the repo's root .env; hosts set real environment variables (they win: loadEnvFile doesn't override). */
export function loadRootEnv() {
  if (existsSync(ROOT_ENV)) process.loadEnvFile(ROOT_ENV);
}

const PUBLIC_SEPOLIA_RPC = "https://ethereum-sepolia-rpc.publicnode.com";

/**
 * Real pages to brief, in turn (the Audience is a client: what it asks about is its own business, not the stage's).
 * Override with AUDIENCE_URLS (comma-separated).
 */
export const DEFAULT_URLS = [
  "https://en.wikipedia.org/wiki/Understudy",
  "https://docs.ens.domains/",
  "https://eips.ethereum.org/EIPS/eip-3009",
  "https://en.wikipedia.org/wiki/Failover",
  "https://ethereum.org/en/what-is-ethereum/",
  "https://modelcontextprotocol.io/",
  "https://en.wikipedia.org/wiki/Domain_Name_System",
  "https://eips.ethereum.org/EIPS/eip-712",
  "https://en.wikipedia.org/wiki/Theatre",
  "https://www.x402.org/",
] as const;

export type AudienceConfig = {
  stage: string;
  rpcUrl: string;
  payer: PrivateKeyAccount;
  /** Where the Audience can pay: its one asset (USDC on Base Sepolia, from .env), ENSIP-31 `pickEntry` input. */
  accepted: AcceptedLocation[];
  /** RPC per payment chain (token EIP-712 domain check, balance). */
  paymentRpcUrls: Map<bigint, string>;
  intervalMs: number;
  /** One paid tools/call (verify + page fetch + LLM + settle on the member's side). */
  callTimeoutMs: number;
  /** The unpaid tools/call that returns the x402 offer. */
  offerTimeoutMs: number;
  /** Longest EIP-3009 authorization window the Audience will sign. */
  maxAuthorizationSeconds: number;
  urls: string[];
  upstash: UpstashCreds | undefined;
  logMax: number;
};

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

export function readConfig(env: NodeJS.ProcessEnv = process.env): AudienceConfig {
  const stage = env.STAGE_NAME || `scribe.${need(env, "ENS_NAMESPACE")}.eth`;
  const key = need(env, "AUDIENCE_PRIVATE_KEY");
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new ConfigError("AUDIENCE_PRIVATE_KEY is not a 32-byte hex key");
  let usdc: Address;
  try {
    usdc = getAddress(need(env, "USDC_BASE_SEPOLIA"));
  } catch (e) {
    if (e instanceof ConfigError) throw e;
    throw new ConfigError("USDC_BASE_SEPOLIA is not an address");
  }
  const urls = (env.AUDIENCE_URLS ? env.AUDIENCE_URLS.split(",") : [...DEFAULT_URLS]).map((u) => u.trim()).filter(Boolean);
  for (const u of urls) {
    let p: URL;
    try {
      p = new URL(u);
    } catch {
      throw new ConfigError(`AUDIENCE_URLS: ${u} is not a URL`);
    }
    if (p.protocol !== "https:") throw new ConfigError(`AUDIENCE_URLS: ${u} must be https`);
  }
  if (!urls.length) throw new ConfigError("AUDIENCE_URLS is empty");
  const chainId = BigInt(BASE_SEPOLIA_CHAIN_ID);
  return {
    stage,
    rpcUrl: env.AUDIENCE_RPC_URL || env.SEPOLIA_RPC_URL || PUBLIC_SEPOLIA_RPC,
    payer: privateKeyToAccount(key as Hex),
    accepted: [{ chainId, token: usdc }],
    paymentRpcUrls: new Map([[chainId, env.BASE_SEPOLIA_RPC_URL || "https://sepolia.base.org"]]),
    intervalMs: int(env, "AUDIENCE_INTERVAL_SECONDS", 20, 1) * 1000,
    callTimeoutMs: int(env, "AUDIENCE_CALL_TIMEOUT_SECONDS", 120, 5) * 1000,
    offerTimeoutMs: 15_000,
    maxAuthorizationSeconds: 600,
    urls,
    upstash: upstashFromEnv(env),
    logMax: int(env, "AUDIENCE_LOG_MAX", CALL_LOG_DEFAULT_MAX, 10),
  };
}
