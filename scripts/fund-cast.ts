/**
 * Top up the Sepolia ETH of the keys that write on their own: the three cast member keys (takeover writes, from T4)
 * and the Stage Manager key (ENSIP-28 rotations and prunes, from T5). Sepolia only, from the owner key in `.env`.
 * Safe to re-run: each key is topped up to its target, so a funded key gets nothing. The owner keeps a reserve.
 *
 *   pnpm --filter @understudy/scripts fund-cast            # show balances and the plan, send nothing
 *   pnpm --filter @understudy/scripts fund-cast --send     # send the top-ups
 *
 * Sizing (measured on Sepolia, 5 Dec): a takeover multicall uses ~724k gas, gas was ~0.0006 gwei. A member's 0.008 ETH
 * still covers ~3 takeovers if gas spikes to 3 gwei, and thousands at today's price. Hot wallets need no gas.
 */
import { appendFileSync } from "node:fs";
import { createPublicClient, createWalletClient, formatEther, http, parseEther, type Address } from "viem";
import { getBalance, getChainId, sendTransaction, waitForTransactionReceipt } from "viem/actions";
import { sepolia } from "viem/chains";
import { NETWORKS, txUrl } from "@understudy/ens";
import { MEMBERS, env, isLocalRpc, notesPath } from "./lib/env.js";

const MEMBER_TARGET = parseEther("0.008");
const STAGE_MANAGER_TARGET = parseEther("0.012");
/** The owner keeps this much for its own writes (revokes, record fixes). */
const OWNER_RESERVE = parseEther("0.01");

const NET = NETWORKS.sepolia;
const LOG_FILE = notesPath("LOG", "md");
const log = (line: string) => {
  const shown = isLocalRpc() ? line.replace(/https:\/\/sepolia\.etherscan\.io\/tx\/(0x[0-9a-fA-F]{64})/g, "local fork tx $1 (not on Sepolia)") : line;
  appendFileSync(LOG_FILE, `- ${new Date().toISOString()} [fund] ${shown}\n`);
  console.log(shown);
};

const send = process.argv.includes("--send");
const client = createPublicClient({ chain: sepolia, transport: http(env.rpc()) });
const ownerAccount = env.owner();
const owner = createWalletClient({ account: ownerAccount, chain: sepolia, transport: http(env.rpc()) });

const targets: { who: string; address: Address; target: bigint }[] = [
  ...MEMBERS.map((m) => ({ who: `cast ${m.label}`, address: env.member(m.keyVar).address, target: MEMBER_TARGET })),
  { who: "stage manager", address: env.stageManager().address, target: STAGE_MANAGER_TARGET },
];

async function main() {
  const [readChain, signChain] = await Promise.all([getChainId(client), getChainId(owner)]);
  if (readChain !== NET.chainId || signChain !== NET.chainId) {
    throw new Error(`fund-cast runs on Sepolia only (RPC chains ${readChain} / ${signChain})`);
  }
  const ownerBalance = await getBalance(client, { address: ownerAccount.address });
  const plan = await Promise.all(
    targets.map(async (t) => {
      const balance = await getBalance(client, { address: t.address });
      return { ...t, balance, topUp: balance >= t.target ? 0n : t.target - balance };
    }),
  );
  const total = plan.reduce((s, p) => s + p.topUp, 0n);
  console.log(`owner ${ownerAccount.address}: ${formatEther(ownerBalance)} ETH (keeps ≥ ${formatEther(OWNER_RESERVE)})`);
  for (const p of plan) {
    console.log(`  ${p.who.padEnd(14)} ${p.address}  ${formatEther(p.balance)} → target ${formatEther(p.target)}  top-up ${formatEther(p.topUp)}`);
  }
  console.log(`total ${formatEther(total)} ETH`);
  if (total === 0n) return console.log("every key is at its target: nothing to send");
  if (ownerBalance - total < OWNER_RESERVE) {
    throw new Error(`owner would drop below its reserve: needs ${formatEther(total + OWNER_RESERVE)} ETH, has ${formatEther(ownerBalance)}. Top it up from a faucet first.`);
  }
  if (!send) return console.log("dry run: add --send to broadcast");

  for (const p of plan) {
    if (p.topUp === 0n) continue;
    const hash = await sendTransaction(owner, { account: ownerAccount, chain: sepolia, to: p.address, value: p.topUp });
    const receipt = await waitForTransactionReceipt(client, { hash });
    if (receipt.status !== "success") throw new Error(`top-up of ${p.who} reverted: ${hash}`);
    const after = await getBalance(client, { address: p.address });
    log(`✅ fund ${p.who} ${p.address} +${formatEther(p.topUp)} ETH (now ${formatEther(after)}) — ${txUrl(NET, hash)}`);
  }
  log(`owner ${ownerAccount.address} left with ${formatEther(await getBalance(client, { address: ownerAccount.address }))} ETH`);
}

main().catch((e) => {
  console.error(`fund-cast stopped: ${(e as Error).message}`);
  process.exitCode = 1;
});
