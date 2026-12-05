/**
 * The takeover timeline for the `/` page: every `understudy-on-stage` write on the stage's PermissionedResolver
 * (`TextUpdated` events; it does not emit `TextChanged`), with the tx sender checked against the member it names.
 *
 * Any cast key may write any member's name into `understudy-on-stage` (the roles are per key, not per value). That is
 * within the trust model, but the timeline makes it visible: each member's ENS name resolves (`addr`, coin type 60) to
 * its cast key, and a write whose sender isn't that key is flagged. Nothing here is repaired or hidden.
 */
import { getAddress, isAddressEqual, type Address, type Client, type Hex } from "viem";
import { getContractEvents, getTransaction } from "viem/actions";
import { permissionedResolverAbi } from "./abi.js";
import { endpointKey } from "./agent.js";
import { decodeEvmAddrBytes } from "./payment.js";
import { findResolver, readAddr } from "./read.js";
import { ON_STAGE_KEY, parseOnStage, type OnStage } from "./stage-records.js";
import type { Decoded } from "./accounts.js";

/** The cast key a member name stands for, at a block; undefined if it can't be told. */
export type MemberKeyLookup = (member: string, blockNumber: bigint) => Promise<Address | undefined>;

/** Default: the member name's `addr` (coin type 60), read through UniversalResolverV2 at that block. */
export const memberKeyFromEns =
  (client: Client): MemberKeyLookup =>
  async (member, blockNumber) => {
    try {
      return decodeEvmAddrBytes(await readAddr(client, member, 60n, { blockNumber }));
    } catch {
      return undefined; // name has no resolver, or a malformed addr: reported as "can't check"
    }
  };

export type TimelineEntry = {
  blockNumber: bigint;
  logIndex: number;
  txHash: Hex;
  /** Who sent the tx. */
  sender: Address;
  record: Decoded<OnStage | undefined> & { raw: string };
  /** `agent-endpoint[mcp]` written in the same tx, if any. */
  endpoint?: string;
  /** The named member's cast key at that block, if its ENS name resolves to one. */
  memberKey?: Address;
  /** true / false when it could be checked; undefined when the record is empty/malformed or the member has no key. */
  senderIsMember?: boolean;
  /** Plain-language warnings for the UI. Empty = nothing unusual. */
  flags: string[];
};

/**
 * Every `understudy-on-stage` write on `name`'s resolver between `fromBlock` and `toBlock` (default latest), oldest
 * first. Flags: a sender that isn't the named member's key, a member name with no key, a malformed or cleared record,
 * and a term that didn't go up by exactly 1 (a second write at the same term is a race the last writer won).
 * A term-0 write is the owner's bootstrap and isn't expected to come from the member.
 */
export async function takeoverTimeline(
  client: Client,
  name: string,
  opts: { fromBlock: bigint; toBlock?: bigint; memberKey?: MemberKeyLookup },
): Promise<TimelineEntry[]> {
  const resolver = await findResolver(client, name);
  const mcpKey = endpointKey("mcp");
  const logs = await getContractEvents(client, {
    address: resolver,
    abi: permissionedResolverAbi,
    eventName: "TextUpdated",
    args: { keyHash: [ON_STAGE_KEY, mcpKey] },
    fromBlock: opts.fromBlock,
    toBlock: opts.toBlock ?? "latest",
    strict: true,
  });

  const endpointByTx = new Map<Hex, string>();
  for (const l of logs) if (l.args.key === mcpKey) endpointByTx.set(l.transactionHash, l.args.value);
  const stageLogs = logs.filter((l) => l.args.key === ON_STAGE_KEY);

  const senders = new Map<Hex, Address>();
  await Promise.all(
    [...new Set(stageLogs.map((l) => l.transactionHash))].map(async (hash) => {
      senders.set(hash, getAddress((await getTransaction(client, { hash })).from));
    }),
  );

  const lookup = opts.memberKey ?? memberKeyFromEns(client);
  const out: TimelineEntry[] = [];
  let prevTerm: number | undefined;
  for (const l of stageLogs) {
    const sender = senders.get(l.transactionHash)!;
    const record = { ...parseOnStage(l.args.value), raw: l.args.value };
    const entry: TimelineEntry = {
      blockNumber: l.blockNumber,
      logIndex: l.logIndex,
      txHash: l.transactionHash,
      sender,
      record,
      endpoint: endpointByTx.get(l.transactionHash),
      flags: [],
    };
    if (!record.ok) {
      entry.flags.push(`malformed record: ${record.reason}`);
    } else if (!record.value) {
      entry.flags.push("stage cleared (nobody on stage)");
      prevTerm = undefined;
    } else {
      const { member, term } = record.value;
      if (prevTerm !== undefined && term !== prevTerm + 1) {
        entry.flags.push(
          term === prevTerm
            ? `same term ${term} as the previous write (a race: the last writer wins)`
            : `term went from ${prevTerm} to ${term}, not +1`,
        );
      }
      prevTerm = term;
      if (term !== 0) {
        entry.memberKey = await lookup(member, l.blockNumber);
        if (entry.memberKey === undefined) {
          entry.flags.push(`${member} has no addr: can't check who wrote it`);
        } else {
          entry.senderIsMember = isAddressEqual(entry.memberKey, sender);
          if (!entry.senderIsMember) entry.flags.push(`written by ${sender}, not by ${member}'s key ${entry.memberKey}`);
        }
      }
    }
    out.push(entry);
  }
  return out;
}
