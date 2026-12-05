import {
  BaseError,
  decodeErrorResult,
  decodeFunctionData,
  getAbiItem,
  hexToBytes,
  type Abi,
  type AbiFunction,
  type Account,
  type Address,
  type Chain,
  type Client,
  type Hex,
  type TransactionReceipt,
  type Transport,
} from "viem";
import { call, getChainId, sendTransaction, waitForTransactionReceipt } from "viem/actions";
import { permissionedResolverAbi } from "./abi.js";
import { networkByChainId, txUrl } from "./networks.js";

/** A client that signs: a wallet client with an account (a local key, or an impersonated address on a fork). */
export type Signer = Client<Transport, Chain | undefined, Account>;

/** Where tx hashes and role reads go: the apps append these lines to notes/LOG.md. Never pass secrets. */
export type Logger = (line: string) => void;

export type TxRequest = {
  to: Address;
  data: Hex;
  label: string;
  /** ABI used to decode `data` for the mainnet go-gate and revert names. Default: the PermissionedResolver's. */
  abi?: Abi;
};

/** Everything Ivan sees before a mainnet broadcast (CLAUDE.md: target, function, decoded args, calldata). */
export type MainnetPlan = {
  chainId: number;
  from: Address;
  to: Address;
  label: string;
  /** One line per call: function and decoded args, multicalls expanded. */
  decoded: string[];
  data: Hex;
};

/**
 * The go-gate for mainnet. Show the plan to Ivan and resolve `true` only on his explicit "go".
 * Anything else (false, a throw, a missing gate) means nothing is broadcast.
 */
export type MainnetGo = (plan: MainnetPlan) => Promise<boolean>;

export type SendOpts = { log?: Logger; mainnetGo?: MainnetGo };

export class TxRefused extends Error {
  override name = "TxRefused";
  constructor(
    readonly label: string,
    readonly revert: string,
  ) {
    super(`${label}: refused (${revert})`);
  }
}

/** A mainnet broadcast that did not get Ivan's "go". Nothing was sent. */
export class MainnetNotApproved extends Error {
  override name = "MainnetNotApproved";
  constructor(
    readonly label: string,
    why: string,
  ) {
    super(`${label}: not broadcast on mainnet (${why})`);
  }
}

/** Best-effort name of a revert: the decoded custom error, else viem's short message. */
export function revertName(e: unknown, abi: Abi = permissionedResolverAbi): string {
  if (!(e instanceof BaseError)) return String(e);
  const raw = e.walk((x) => typeof (x as { data?: unknown }).data === "string");
  const data = (raw as { data?: unknown } | null)?.data;
  if (typeof data === "string" && data.startsWith("0x") && data.length >= 10) {
    try {
      return decodeErrorResult({ abi, data: data as Hex }).errorName;
    } catch {
      return `revert ${data.slice(0, 10)}`;
    }
  }
  return e.shortMessage;
}

/** DNS wire format → dotted name, for display only; undefined if it is not a well-formed DNS name. */
function dnsDecodeForDisplay(value: Hex): string | undefined {
  const b = hexToBytes(value);
  const labels: string[] = [];
  let i = 0;
  while (i < b.length) {
    const len = b[i]!;
    if (len === 0) return i === b.length - 1 ? labels.join(".") : undefined;
    if (i + 1 + len > b.length) return undefined;
    labels.push(new TextDecoder().decode(b.slice(i + 1, i + 1 + len)));
    i += 1 + len;
  }
  return undefined;
}

function formatArg(value: unknown, type: string, name: string | undefined): string {
  if (typeof value === "bigint") return `0x${value.toString(16)}`;
  if (type === "bytes" && name === "name" && typeof value === "string") {
    const dns = dnsDecodeForDisplay(value as Hex);
    return dns === undefined ? value : `${JSON.stringify(dns)} (${value})`;
  }
  if (typeof value === "string") return type === "string" ? JSON.stringify(value) : value;
  return JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? `0x${v.toString(16)}` : v));
}

/**
 * Human-readable decode of calldata: function, named args, and nested calls (multicall entries, the setter inside
 * grantSetterRoles) expanded on their own lines. Undecodable calldata is said so plainly, never guessed.
 */
export function describeCall(data: Hex, abi: Abi = permissionedResolverAbi, depth = 0): string[] {
  const pad = "  ".repeat(depth);
  let decoded: { functionName: string; args?: readonly unknown[] };
  try {
    decoded = decodeFunctionData({ abi, data }) as typeof decoded;
  } catch {
    return [`${pad}(not decodable with the given ABI: selector ${data.slice(0, 10)}, ${(data.length - 2) / 2} bytes)`];
  }
  const args = decoded.args ?? [];
  const item = getAbiItem({ abi, name: decoded.functionName, args } as never) as AbiFunction | undefined;
  const inputs = item?.inputs ?? [];
  if (decoded.functionName === "multicall") {
    const calls = (args[0] ?? []) as readonly Hex[];
    return [`${pad}multicall (${calls.length} calls):`, ...calls.flatMap((c) => describeCall(c, abi, depth + 1))];
  }
  const nested: string[] = [];
  const shown = args.map((v, i) => {
    const input = inputs[i];
    if (input?.name === "setter" && typeof v === "string") {
      nested.push(...describeCall(v as Hex, abi, depth + 1));
      return "setter ↓";
    }
    return `${input?.name ?? `arg${i}`}=${formatArg(v, input?.type ?? "", input?.name)}`;
  });
  return [`${pad}${decoded.functionName}(${shown.join(", ")})`, ...nested];
}

/**
 * Check chains, simulate (eth_call from the signer), send, wait for the receipt.
 * - The signer and the read client must be on the same chain, and it must be in the briefing table.
 * - **Mainnet never broadcasts without Ivan's "go"**: on chain 1 the decoded plan goes to `opts.mainnetGo`, and the
 *   tx is sent only if it resolves `true`. No gate → MainnetNotApproved. Sepolia (incl. a Sepolia fork) needs no gate.
 * Throws TxRefused if the simulation reverts and an Error if the mined tx reverted. Logs the tx link through `log`.
 */
export async function sendTx(
  client: Client,
  signer: Signer,
  tx: TxRequest,
  opts: SendOpts = {},
): Promise<TransactionReceipt> {
  const { log } = opts;
  const abi = tx.abi ?? permissionedResolverAbi;
  const from = signer.account.address;
  // Ask both RPCs, not `client.chain`: a configured chain can disagree with the endpoint it talks to.
  const [clientChainId, signerChainId] = await Promise.all([getChainId(client), getChainId(signer)]);
  if (clientChainId !== signerChainId) {
    throw new Error(`${tx.label}: signer is on chain ${signerChainId} but reads are on chain ${clientChainId}`);
  }
  const network = networkByChainId(signerChainId);

  try {
    await call(client, { account: from, to: tx.to, data: tx.data });
  } catch (e) {
    throw new TxRefused(tx.label, revertName(e, abi));
  }

  if (network.key === "mainnet") {
    if (!opts.mainnetGo) throw new MainnetNotApproved(tx.label, "no go-gate was given");
    const plan: MainnetPlan = {
      chainId: signerChainId,
      from,
      to: tx.to,
      label: tx.label,
      decoded: describeCall(tx.data, abi),
      data: tx.data,
    };
    let go: boolean;
    try {
      go = (await opts.mainnetGo(plan)) === true;
    } catch (e) {
      throw new MainnetNotApproved(tx.label, `go-gate failed: ${(e as Error).message}`);
    }
    if (!go) throw new MainnetNotApproved(tx.label, "Ivan did not say go");
    log?.(`🟢 mainnet go for ${tx.label} — ${from} → ${tx.to}`);
  }

  const hash = await sendTransaction(signer, {
    account: signer.account,
    chain: signer.chain ?? null,
    to: tx.to,
    data: tx.data,
  });
  const receipt = await waitForTransactionReceipt(client, { hash });
  const link = txUrl(network, hash);
  if (receipt.status !== "success") {
    log?.(`❌ ${tx.label} — ${from} — mined but reverted — ${link}`);
    throw new Error(`${tx.label}: tx reverted ${hash}`);
  }
  log?.(`✅ ${tx.label} — ${from} — ${link}`);
  return receipt;
}
