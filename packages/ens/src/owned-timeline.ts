/**
 * ENSIP-28 history for a stage name: every write to `accounts[<chainId>]` on its resolver (`DataUpdated` logs), with
 * the wallets each write added and dropped and who sent it. This is how rotations "show on-chain": each member adds a
 * wallet every 30 min and the Stage Manager drops lapsed ones. A sender other than `expectedWriter` is flagged.
 */
import { getAddress, isAddressEqual, type Address, type Client, type Hex } from "viem";
import { getContractEvents, getTransaction } from "viem/actions";
import { permissionedResolverAbi } from "./abi.js";
import { accountsKey, decodeAccountList } from "./accounts.js";
import { findResolver } from "./read.js";
import { DEFAULT_LOG_RANGE, findDeployBlock, getLogsInChunks, type LogScanOpts } from "./registrations.js";

export type OwnedAccountsEntry = {
  blockNumber: bigint;
  txHash: Hex;
  sender: Address;
  /** The list after this write; undefined if the written value is malformed (surfaced in `flags`). */
  accounts?: Address[];
  added: Address[];
  removed: Address[];
  flags: string[];
};

export async function ownedAccountsTimeline(
  client: Client,
  name: string,
  opts: LogScanOpts & { accountChainId: bigint; toBlock?: bigint; expectedWriter?: Address },
): Promise<OwnedAccountsEntry[]> {
  const key = accountsKey(opts.accountChainId);
  const resolver = await findResolver(client, name);
  const fromBlock = opts.fromBlock ?? (await findDeployBlock(client, resolver));
  const logsClient = opts.logsClient ?? client;
  const logs = await getLogsInChunks(
    (f, t) =>
      getContractEvents(logsClient, {
        address: resolver,
        abi: permissionedResolverAbi,
        eventName: "DataUpdated",
        args: { keyHash: [key] },
        fromBlock: f,
        toBlock: t,
        strict: true,
      }),
    logsClient,
    fromBlock,
    opts.toBlock ?? "latest",
    opts.maxRange ?? DEFAULT_LOG_RANGE,
  );
  const senders = new Map<Hex, Address>();
  await Promise.all(
    [...new Set(logs.map((l) => l.transactionHash))].map(async (hash) => {
      senders.set(hash, getAddress((await getTransaction(client, { hash })).from));
    }),
  );
  const out: OwnedAccountsEntry[] = [];
  let prev: Address[] = [];
  for (const l of logs.filter((x) => x.args.key === key)) {
    const sender = senders.get(l.transactionHash)!;
    const flags: string[] = [];
    if (opts.expectedWriter && !isAddressEqual(sender, opts.expectedWriter)) flags.push(`written by ${sender}, not the Stage Manager`);
    const list = decodeAccountList(l.args.value);
    if (!list.ok) {
      flags.push(`malformed list: ${list.reason}`);
      out.push({ blockNumber: l.blockNumber, txHash: l.transactionHash, sender, added: [], removed: [], flags });
      continue;
    }
    const has = (xs: Address[], a: Address) => xs.some((x) => isAddressEqual(x, a));
    out.push({
      blockNumber: l.blockNumber,
      txHash: l.transactionHash,
      sender,
      accounts: list.value,
      added: list.value.filter((a) => !has(prev, a)),
      removed: prev.filter((a) => !has(list.value, a)),
      flags,
    });
    prev = list.value;
  }
  return out;
}
