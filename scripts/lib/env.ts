/**
 * Everything the owner scripts read from the root `.env` (gitignored). Keys are turned into accounts here and only
 * their addresses ever leave this module: never print, log or commit a key.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getAddress, type Address, type Hex } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const ENV_FILE = resolve(ROOT, ".env");
if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);

const PUBLIC_SEPOLIA_RPC = "https://ethereum-sepolia-rpc.publicnode.com";

function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing ${name} in .env (see .env.example)`);
  return v;
}

export function keyFrom(name: string): PrivateKeyAccount {
  const v = need(name);
  if (!/^0x[0-9a-fA-F]{64}$/.test(v)) throw new Error(`${name} is not a 32-byte hex key`);
  return privateKeyToAccount(v as Hex);
}

function addressFrom(name: string): Address {
  const v = need(name);
  try {
    return getAddress(v);
  } catch {
    throw new Error(`${name} is not an address`);
  }
}

/** The cast: member label (under the stage name) → its key in .env, in takeover priority order (1 = lead). */
export const MEMBERS = [
  { label: "lead", priority: 1, keyVar: "CAST_LEAD_PRIVATE_KEY" },
  { label: "u1", priority: 2, keyVar: "CAST_U1_PRIVATE_KEY" },
  { label: "u2", priority: 3, keyVar: "CAST_U2_PRIVATE_KEY" },
] as const;

export const STAGE_MANAGER_KEY_VAR = "STAGE_MANAGER_PRIVATE_KEY";

export const env = {
  /** BOOTSTRAP_RPC_URL overrides (e.g. an anvil fork for a dry run); else SEPOLIA_RPC_URL; else a public node. */
  rpc: () => process.env.BOOTSTRAP_RPC_URL || process.env.SEPOLIA_RPC_URL || PUBLIC_SEPOLIA_RPC,
  /** For eth_getLogs only (Alchemy's free tier allows 10 blocks per call; publicnode 50,000). */
  logsRpc: () => process.env.SEPOLIA_LOGS_RPC_URL || PUBLIC_SEPOLIA_RPC,
  namespace: () => need("ENS_NAMESPACE"),
  owner: () => keyFrom("OWNER_PRIVATE_KEY"),
  member: (keyVar: string) => keyFrom(keyVar),
  stageManager: () => keyFrom(STAGE_MANAGER_KEY_VAR),
  /** T0's retired spike keys: only their addresses are used (to show they hold nothing). */
  spikeA: () => keyFrom("CAST_A_PRIVATE_KEY").address,
  spikeB: () => keyFrom("CAST_B_PRIVATE_KEY").address,
  treasury: () => addressFrom("TREASURY_ADDRESS"),
  usdcBaseSepolia: () => addressFrom("USDC_BASE_SEPOLIA"),
  /** The first lead's MCP URL, written to agent-endpoint[mcp] with term 0 when nobody is on stage yet. */
  leadUrl: () => need("BOOTSTRAP_LEAD_URL"),
};

const PUBLIC_MAINNET_RPC = "https://ethereum-rpc.publicnode.com";

/** T9 (mainnet, records only). Nothing here broadcasts: scripts/mainnet-stage.ts gates every tx on Ivan's "go". */
export const mainnetEnv = {
  /** Real mainnet reads and sends. Never a loopback URL (that is the fork, MAINNET_FORK_RPC_URL). */
  rpc: () => process.env.MAINNET_RPC_URL || PUBLIC_MAINNET_RPC,
  logsRpc: () => process.env.MAINNET_LOGS_RPC_URL || PUBLIC_MAINNET_RPC,
  /** The anvil fork of mainnet used to rehearse and record the plan. */
  forkRpc: () => process.env.MAINNET_FORK_RPC_URL || "http://127.0.0.1:18545",
  /** understudy.eth is reserved on mainnet ENSv2, so mainnet has its own namespace (briefing fallback). */
  namespace: () => process.env.MAINNET_NAMESPACE || "understudyagents",
  owner: () => keyFrom("MAINNET_OWNER_PRIVATE_KEY"),
  /** USDC on Ethereum: pays the ETHRegistrar fee. */
  registrationToken: () => addressFrom("MAINNET_REGISTRATION_PAYMENT_TOKEN"),
  /** USDC on Base (8453): the mainnet payment-preference asset. */
  usdcBase: () => addressFrom("USDC_BASE"),
  /** The payee on Base. Default: the Sepolia treasury address. */
  treasury: () => (process.env.MAINNET_TREASURY_ADDRESS ? addressFrom("MAINNET_TREASURY_ADDRESS") : addressFrom("TREASURY_ADDRESS")),
  registerDays: () => {
    const d = Number(process.env.MAINNET_REGISTER_DAYS || "28");
    if (!Number.isInteger(d) || d < 28 || d > 366) throw new Error("MAINNET_REGISTER_DAYS must be an integer from 28 to 366");
    return d;
  },
  /** Refuse to send above this gas price (gwei). */
  maxGwei: () => Number(process.env.MAINNET_MAX_GWEI || "2"),
};

/** A local RPC (anvil fork): its txs never reach Sepolia, so its log and state go to separate files. */
export const isLocalRpc = (url = env.rpc()) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(url);

export const notesPath = (base: string, ext: string) =>
  resolve(ROOT, "notes", isLocalRpc() ? `${base}-fork.${ext}` : `${base}.${ext}`);

/**
 * Fill empty or missing `NAME=` lines in `.env` with the given values, never overwriting a value already set.
 * Returns the names it filled. The file stays mode 0600.
 */
export function fillEnv(values: Record<string, string>): string[] {
  const text = existsSync(ENV_FILE) ? readFileSync(ENV_FILE, "utf8") : "";
  const lines = text.split("\n");
  const filled: string[] = [];
  for (const [name, value] of Object.entries(values)) {
    const i = lines.findIndex((l) => l.startsWith(`${name}=`));
    if (i >= 0) {
      if (lines[i] !== `${name}=`) continue; // already set: never overwrite
      lines[i] = `${name}=${value}`;
    } else {
      if (lines.length && lines[lines.length - 1] === "") lines.pop();
      lines.push(`${name}=${value}`, "");
    }
    filled.push(name);
  }
  if (filled.length) writeFileSync(ENV_FILE, lines.join("\n"), { mode: 0o600 });
  return filled;
}
