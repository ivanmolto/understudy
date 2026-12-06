/**
 * An x402 settlement checked on the payment chain, instead of taking the facilitator's (or the member's) word.
 *
 * x402 `exact` on EVM settles through EIP-3009 `transferWithAuthorization`: the token contract emits
 * `AuthorizationUsed(authorizer, nonce)` and `Transfer(from, to, value)`. A settlement counts only if its tx succeeded
 * and, from the token contract itself, moved exactly the amount from the payer to the payee resolved by name; with the
 * nonce, also that it spent the payer's own authorization (not some other transfer that happens to match).
 * The Audience checks every payment this way; `/pay` (T8) can check logged ones without the nonce.
 */
import { decodeEventLog, isAddressEqual, parseAbi, type Address, type Client, type Hex, type Log, type TransactionReceipt } from "viem";
import { waitForTransactionReceipt } from "viem/actions";
import type { Decoded } from "./accounts.js";

export const settlementEventsAbi = parseAbi([
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)",
]);

export type ExpectedSettlement = {
  /** The token contract (the ENSIP-31 asset). */
  asset: Address;
  from: Address;
  /** The payee resolved by name (ENSIP-31 + addr). */
  to: Address;
  amount: bigint;
  /** The EIP-3009 authorization nonce the payer signed, when known. */
  nonce?: Hex;
};

export type SettlementReceipt = Pick<TransactionReceipt, "status" | "blockNumber"> & { logs: readonly Pick<Log, "address" | "data" | "topics">[] };

/** The receipt's block when it proves the settlement, or why it doesn't. */
export function matchSettlement(receipt: SettlementReceipt, x: ExpectedSettlement): Decoded<bigint> {
  if (receipt.status !== "success") return { ok: false, reason: "the settlement tx reverted" };
  let transfer = false;
  let authorization = false;
  for (const log of receipt.logs) {
    if (!isAddressEqual(log.address, x.asset)) continue;
    let ev;
    try {
      ev = decodeEventLog({ abi: settlementEventsAbi, data: log.data, topics: log.topics as [Hex, ...Hex[]] });
    } catch {
      continue; // another event of the token
    }
    if (ev.eventName === "Transfer") {
      if (isAddressEqual(ev.args.from, x.from) && isAddressEqual(ev.args.to, x.to) && ev.args.value === x.amount) transfer = true;
    } else if (x.nonce && isAddressEqual(ev.args.authorizer, x.from) && ev.args.nonce.toLowerCase() === x.nonce.toLowerCase()) {
      authorization = true;
    }
  }
  if (!transfer) return { ok: false, reason: `no Transfer of ${x.amount} from ${x.from} to ${x.to} by ${x.asset} in the tx` };
  if (x.nonce && !authorization) return { ok: false, reason: `the tx did not use the payer's authorization (nonce ${x.nonce})` };
  return { ok: true, value: receipt.blockNumber };
}

/** `unreadable`: the receipt couldn't be fetched in time (not proven either way). `mismatch`: it proves otherwise. */
export type SettlementCheck = { ok: true; blockNumber: bigint } | { ok: false; kind: "unreadable" | "mismatch"; reason: string };

/** Wait for the receipt on the payment chain (the facilitator may answer before its tx is mined), then match it. */
export async function checkSettlement(
  client: Client,
  hash: Hex,
  x: ExpectedSettlement,
  opts: { timeoutMs?: number; pollingIntervalMs?: number } = {},
): Promise<SettlementCheck> {
  let receipt: TransactionReceipt;
  try {
    receipt = await waitForTransactionReceipt(client, {
      hash,
      timeout: opts.timeoutMs ?? 30_000,
      pollingInterval: opts.pollingIntervalMs ?? 1_000,
    });
  } catch (e) {
    return { ok: false, kind: "unreadable", reason: `no receipt: ${(e as Error).message.split("\n")[0]}` };
  }
  const m = matchSettlement(receipt, x);
  return m.ok ? { ok: true, blockNumber: m.value } : { ok: false, kind: "mismatch", reason: m.reason };
}
