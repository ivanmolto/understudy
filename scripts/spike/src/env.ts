import { config } from "dotenv";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import type { Hex } from "viem";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
config({ path: resolve(ROOT, ".env"), quiet: true });

function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing ${name} in .env (see .env.example)`);
  return v;
}

function key(name: string): PrivateKeyAccount {
  const v = need(name);
  if (!/^0x[0-9a-fA-F]{64}$/.test(v)) throw new Error(`${name} is not a 32-byte hex key`);
  return privateKeyToAccount(v as Hex);
}

export const env = {
  rpc: () => process.env.SEPOLIA_RPC_URL || "https://ethereum-sepolia-rpc.publicnode.com",
  namespace: () => need("ENS_NAMESPACE"),
  owner: () => key("OWNER_PRIVATE_KEY"),
  castA: () => key("CAST_A_PRIVATE_KEY"),
  castB: () => key("CAST_B_PRIVATE_KEY"),
};
