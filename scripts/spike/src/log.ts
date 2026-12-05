import { appendFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { env, ROOT } from "./env.js";

const NOTES = resolve(ROOT, "notes");
mkdirSync(NOTES, { recursive: true });

/** Append one line to notes/LOG.md. Never pass secrets here. */
export function log(line: string): void {
  const stamp = new Date().toISOString();
  appendFileSync(resolve(NOTES, process.env.SPIKE_TAG ? `LOG-${process.env.SPIKE_TAG}.md` : "LOG.md"), `- ${stamp} ${line}\n`);
  console.log(line);
}

/** A local RPC (anvil fork): its txs never reach Sepolia, so they must not get Etherscan links. */
const isLocalRpc = () => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(env.rpc());

export const txLink = (hash: string) =>
  isLocalRpc() ? `local fork tx ${hash} (not on Sepolia)` : `https://sepolia.etherscan.io/tx/${hash}`;
