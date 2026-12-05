import { appendFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { ROOT } from "./env.js";

const NOTES = resolve(ROOT, "notes");
mkdirSync(NOTES, { recursive: true });

/** Append one line to notes/LOG.md. Never pass secrets here. */
export function log(line: string): void {
  const stamp = new Date().toISOString();
  appendFileSync(resolve(NOTES, process.env.SPIKE_TAG ? `LOG-${process.env.SPIKE_TAG}.md` : "LOG.md"), `- ${stamp} ${line}\n`);
  console.log(line);
}

export const sepoliaTx = (hash: string) => `https://sepolia.etherscan.io/tx/${hash}`;
