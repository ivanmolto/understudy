/**
 * Remove a cast member, e.g. when its key leaks mid-weekend. One owner multicall on the stage's resolver: revoke
 * every role the member's key holds on the three cast keys, and drop the member from `understudy-cast`.
 * Sepolia only, from the owner key in `.env`. Dry run unless --send.
 *
 *   pnpm --filter @understudy/scripts revoke-member u1            # show roles, the cast before/after, send nothing
 *   pnpm --filter @understudy/scripts revoke-member u1 --send     # broadcast
 *
 * Afterwards: the member's next write reverts; the understudies treat it as down if it is on stage (even if its server
 * still answers) and take over in one detection cycle; its process exits 78 at its next boot (boot checks). Hot
 * wallets it already listed under ENSIP-28 stay valid until their consent lapses (≤ 2 h). Stop its host too.
 * To bring a member back: `bootstrap` re-grants roles and rewrites the cast.
 */
import { appendFileSync } from "node:fs";
import { createPublicClient, createWalletClient, http } from "viem";
import { getChainId } from "viem/actions";
import { sepolia } from "viem/chains";
import {
  CAST_KEY,
  CAST_KEYS,
  NETWORKS,
  ON_STAGE_KEY,
  findResolver,
  keyResource,
  parseCast,
  parseOnStage,
  readRoles,
  readText,
  revokeMember,
} from "@understudy/ens";
import { MEMBERS, env, isLocalRpc, notesPath } from "./lib/env.js";

const NET = NETWORKS.sepolia;
const LOG_FILE = notesPath("LOG", "md");
const log = (line: string) => {
  const shown = isLocalRpc() ? line.replace(/https:\/\/sepolia\.etherscan\.io\/tx\/(0x[0-9a-fA-F]{64})/g, "local fork tx $1 (not on Sepolia)") : line;
  appendFileSync(LOG_FILE, `- ${new Date().toISOString()} [revoke] ${shown}\n`);
  console.log(shown);
};

const args = process.argv.slice(2);
const send = args.includes("--send");
const label = args.find((a) => !a.startsWith("--"));
const entry = MEMBERS.find((m) => m.label === label);

async function main() {
  if (!entry) throw new Error(`usage: revoke-member <${MEMBERS.map((m) => m.label).join("|")}> [--send]`);
  const client = createPublicClient({ chain: sepolia, transport: http(env.rpc()) });
  const ownerAccount = env.owner();
  const owner = createWalletClient({ account: ownerAccount, chain: sepolia, transport: http(env.rpc()) });
  const [readChain, signChain] = await Promise.all([getChainId(client), getChainId(owner)]);
  if (readChain !== NET.chainId || signChain !== NET.chainId) {
    throw new Error(`revoke-member runs on Sepolia only (RPC chains ${readChain} / ${signChain})`);
  }

  const stage = `scribe.${env.namespace()}.eth`;
  const memberName = `${entry.label}.${stage}`;
  const member = env.member(entry.keyVar).address;
  const resolver = await findResolver(client, stage);
  console.log(`stage ${stage} (resolver ${resolver})`);
  console.log(`member ${memberName}, key ${member}`);
  for (const key of CAST_KEYS) console.log(`  roles(${key}) = 0x${(await readRoles(client, resolver, keyResource(key), member)).toString(16)}`);
  const cast = parseCast(await readText(client, stage, CAST_KEY));
  if (!cast.ok) throw new Error(`understudy-cast is malformed: ${cast.reason}`);
  const show = (c: { member: string; priority: number }[]) => c.map((e) => `${e.priority}:${e.member}`).join("  ") || "(empty)";
  console.log(`  understudy-cast now   : ${show(cast.value)}`);
  console.log(`  understudy-cast after : ${show(cast.value.filter((c) => c.member !== memberName))}`);
  const onStage = parseOnStage(await readText(client, stage, ON_STAGE_KEY));
  if (onStage.ok && onStage.value?.member === memberName) {
    console.log(`  ${memberName} is ON STAGE (term ${onStage.value.term}): the next in line takes over after ~3 probes`);
  }
  if (!send) return console.log("dry run: add --send to broadcast");

  const out = await revokeMember({ client, owner, name: stage, member, memberName, log });
  log(`revoked ${memberName} ${member}: cast ${out.cast.before.length} → ${out.cast.after.length} members`);
}

main().catch((e) => {
  console.error(`revoke-member stopped: ${(e as Error).message}`);
  process.exitCode = 1;
});
