/**
 * Generate the dedicated Sepolia TEST keys T3 needs and write them into the root `.env` (gitignored), only where the
 * variable is missing or empty: an existing key is never replaced. Prints variable names and addresses, never keys.
 *
 *   pnpm --filter @understudy/scripts gen-keys              # 3 cast member keys + the Stage Manager key
 *   pnpm --filter @understudy/scripts gen-keys --treasury   # also a treasury key, and TREASURY_ADDRESS from it
 *   pnpm --filter @understudy/scripts gen-keys --audience   # also the Audience's payer key (T6; fund it with Base Sepolia USDC)
 *   pnpm --filter @understudy/scripts gen-keys --mainnet-owner  # also MAINNET_OWNER_PRIVATE_KEY (T9: owns <ns>.eth on
 *                                                               # mainnet; Ivan funds it with ETH + USDC; never a test key)
 */
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { ENV_FILE, MEMBERS, STAGE_MANAGER_KEY_VAR, fillEnv } from "./lib/env.js";

const names: string[] = [...MEMBERS.map((m) => m.keyVar), STAGE_MANAGER_KEY_VAR];
const withTreasury = process.argv.includes("--treasury");
if (withTreasury) names.push("TREASURY_PRIVATE_KEY");
if (process.argv.includes("--audience")) names.push("AUDIENCE_PRIVATE_KEY");
if (process.argv.includes("--mainnet-owner")) names.push("MAINNET_OWNER_PRIVATE_KEY");

const values: Record<string, string> = {};
for (const n of names) if (!process.env[n]) values[n] = generatePrivateKey();

if (withTreasury && !process.env.TREASURY_ADDRESS) {
  const key = (process.env.TREASURY_PRIVATE_KEY || values.TREASURY_PRIVATE_KEY) as `0x${string}`;
  values.TREASURY_ADDRESS = privateKeyToAccount(key).address;
}

const filled = new Set(fillEnv(values));
for (const n of [...names, ...(withTreasury ? ["TREASURY_ADDRESS"] : [])]) {
  const v = values[n] ?? process.env[n];
  const shown = n.endsWith("_PRIVATE_KEY") && v ? privateKeyToAccount(v as `0x${string}`).address : v;
  console.log(`${n.padEnd(28)} ${filled.has(n) ? "generated" : "kept     "}  ${n.endsWith("_PRIVATE_KEY") ? "address " : ""}${shown ?? "(unset)"}`);
}
console.log(`\n${filled.size ? `wrote ${filled.size} value(s) to ${ENV_FILE}` : "nothing to write"} (keys are not printed).`);
