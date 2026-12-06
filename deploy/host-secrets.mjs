#!/usr/bin/env node
/**
 * T7: hand one hosted process its secrets from the root .env, straight into a Docker --env-file on its GCP VM (stdin, NAME=VALUE
 * per line). Each host gets only what it needs; a member gets ITS key as CAST_PRIVATE_KEY, never the others.
 *
 *   node deploy/host-secrets.mjs lead | gcloud compute ssh understudy-lead ... (see deploy/README.md)
 *
 * Refuses to write to a terminal, so a key is never printed. Empty values are skipped (the app's default applies).
 */
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT_ENV = resolve(dirname(fileURLToPath(import.meta.url)), "../.env");

/** Per role: [secret name on the host, variable in the root .env]. */
const RPCS = [
  ["SEPOLIA_RPC_URL", "SEPOLIA_RPC_URL"],
  ["BASE_SEPOLIA_RPC_URL", "BASE_SEPOLIA_RPC_URL"],
];
const member = (label) => [
  ["CAST_PRIVATE_KEY", `CAST_${label.toUpperCase()}_PRIVATE_KEY`],
  ["CAST_KILL_SECRET", "CAST_KILL_SECRET"],
  ["ANTHROPIC_API_KEY", "ANTHROPIC_API_KEY"],
  ["X402_FACILITATOR_URL", "X402_FACILITATOR_URL"],
  ...RPCS,
];
const ROLES = {
  lead: member("lead"),
  u1: member("u1"),
  u2: member("u2"),
  "stage-manager": [
    ["STAGE_MANAGER_PRIVATE_KEY", "STAGE_MANAGER_PRIVATE_KEY"],
    ["STAGE_MANAGER_RPC_URL", "STAGE_MANAGER_RPC_URL"],
    ["SEPOLIA_RPC_URL", "SEPOLIA_RPC_URL"],
  ],
  audience: [
    ["AUDIENCE_PRIVATE_KEY", "AUDIENCE_PRIVATE_KEY"],
    ["AUDIENCE_RPC_URL", "AUDIENCE_RPC_URL"],
    ["UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_URL"],
    ["UPSTASH_REDIS_REST_TOKEN", "UPSTASH_REDIS_REST_TOKEN"],
    // Not a secret, but a token address: CLAUDE.md keeps those in .env, never hard-coded in config.
    ["USDC_BASE_SEPOLIA", "USDC_BASE_SEPOLIA"],
    ...RPCS,
  ],
};
/** Must be present, or the host can't do its job. */
const REQUIRED = {
  lead: ["CAST_PRIVATE_KEY", "CAST_KILL_SECRET", "SEPOLIA_RPC_URL"],
  u1: ["CAST_PRIVATE_KEY", "CAST_KILL_SECRET", "SEPOLIA_RPC_URL"],
  u2: ["CAST_PRIVATE_KEY", "CAST_KILL_SECRET", "SEPOLIA_RPC_URL"],
  "stage-manager": ["STAGE_MANAGER_PRIVATE_KEY", "SEPOLIA_RPC_URL"],
  audience: ["AUDIENCE_PRIVATE_KEY", "USDC_BASE_SEPOLIA", "UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN", "SEPOLIA_RPC_URL"],
};

const role = process.argv[2];
if (!role || !ROLES[role]) {
  console.error(`usage: node deploy/host-secrets.mjs <${Object.keys(ROLES).join("|")}> | gcloud compute ssh <vm> ... (deploy/README.md)`);
  process.exit(2);
}
if (process.stdout.isTTY) {
  console.error("refusing to print secrets to a terminal: pipe it into the GCP VM (deploy/README.md)");
  process.exit(2);
}
if (!existsSync(ROOT_ENV)) {
  console.error("no root .env");
  process.exit(2);
}
process.loadEnvFile(ROOT_ENV); // the shell's own variables win, as in the apps
const env = process.env;

const lines = [];
const set = new Set();
for (const [to, from] of ROLES[role]) {
  const v = env[from];
  if (!v) continue;
  if (/[\r\n]/.test(v)) {
    console.error(`${from} contains a newline; refusing`);
    process.exit(2);
  }
  lines.push(`${to}=${v}`);
  set.add(to);
}
const missing = REQUIRED[role].filter((n) => !set.has(n));
if (missing.length) {
  console.error(`missing in .env for ${role}: ${missing.join(", ")}`);
  process.exit(2);
}
process.stdout.write(lines.join("\n") + "\n");
console.error(`${role}: ${[...set].join(", ")}`);
