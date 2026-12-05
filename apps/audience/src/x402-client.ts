/**
 * Paying by name, client side (briefing "Paying by name (ENSIP-31)"; x402 v2 `exact` on EVM with EIP-3009).
 *
 * The Audience never takes the server's word for where money goes. From the stage name it derives what it expects to
 * pay: the asset and chain from `payment-preference` (the earliest entry it can pay in), the payee from
 * `addr(coinType)` for that chain, the amount from the tool's price in `agent-context`. It signs an authorization only
 * for an offer that matches all of that exactly. A server whose offer pays anyone else is refused before any signature,
 * so a rogue endpoint can't redirect payments, and failover never moves the payee.
 */
import { bytesToHex, getAddress, isAddressEqual, type Address, type Hex, type LocalAccount, type PublicClient } from "viem";
import { readContract } from "viem/actions";
import {
  evmAddress,
  evmChainId,
  pickEntry,
  type AcceptedLocation,
  type AgentTool,
  type Decoded,
  type StageView,
} from "@understudy/ens";

export const X402_VERSION = 2;
export const PAYMENT_META = "x402/payment";
export const PAYMENT_RESPONSE_META = "x402/payment-response";

export type PaymentRequirements = {
  scheme: string;
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra?: { name?: string; version?: string; assetTransferMethod?: string };
};

export type ResourceInfo = { url: string; description?: string; mimeType?: string };
export type PaymentRequired = { x402Version: number; error?: string; resource?: ResourceInfo; accepts: PaymentRequirements[] };

export type ExactAuthorization = { from: Address; to: Address; value: string; validAfter: string; validBefore: string; nonce: Hex };
export type PaymentPayload = {
  x402Version: 2;
  resource?: ResourceInfo;
  accepted: PaymentRequirements;
  payload: { signature: Hex; authorization: ExactAuthorization };
};

export type SettleResponse = { success: boolean; errorReason?: string; payer?: string; transaction: string; network: string };

export const caip2 = (chainId: bigint) => `eip155:${chainId}`;

const EXPLORERS: Record<string, string> = { "eip155:84532": "https://sepolia.basescan.org", "eip155:8453": "https://basescan.org" };
/** Explorer link for a settlement on the payment chain (the hash alone when the chain has no known explorer). */
export const paymentTxUrl = (network: string, tx: string) => (EXPLORERS[network] ? `${EXPLORERS[network]}/tx/${tx}` : `${network} ${tx}`);

/** What paying this tool by name means, read from the stage view (one block). */
export type ExpectedPayment = { chainId: bigint; network: string; asset: Address; payTo: Address; amount: string };

export function expectedPayment(view: StageView, tool: AgentTool, accepted: readonly AcceptedLocation[]): Decoded<ExpectedPayment> {
  const pref = view.payment.preference;
  if (!pref.ok) return { ok: false, reason: `payment-preference is malformed and ignored (ENSIP-31): ${pref.reason}` };
  const entry = pickEntry(pref, accepted);
  if (!entry) return { ok: false, reason: "payment-preference has no entry for the asset the Audience holds" };
  const chainId = evmChainId(entry)!;
  const asset = evmAddress(entry);
  if (!asset) return { ok: false, reason: `the matching entry is a native asset on ${caip2(chainId)} (x402 exact needs a token)` };
  const payee = view.payment.payees.find((p) => p.chainId === chainId);
  if (!payee?.address) {
    return { ok: false, reason: `${view.name} has no addr for ${caip2(chainId)}${payee?.error ? ` (${payee.error})` : ""}` };
  }
  return { ok: true, value: { chainId, network: caip2(chainId), asset: getAddress(asset), payTo: payee.address, amount: tool.price.amount } };
}

/** Parse the PaymentRequired a paid tool returns without payment (structuredContent, or the JSON in content[0]). */
export function parsePaymentRequired(structured: unknown, text: string): PaymentRequired | undefined {
  let v: unknown = structured;
  if (typeof v !== "object" || v === null) {
    try {
      v = JSON.parse(text);
    } catch {
      return undefined;
    }
  }
  const pr = v as Partial<PaymentRequired>;
  if (typeof pr !== "object" || pr === null || !Array.isArray(pr.accepts)) return undefined;
  return pr as PaymentRequired;
}

const same = (a: unknown, b: string) => typeof a === "string" && a.toLowerCase() === b.toLowerCase();

/** The offer that pays exactly what the name says, or why none does. */
export function pickOffer(pr: PaymentRequired, want: ExpectedPayment, maxAuthorizationSeconds: number): Decoded<PaymentRequirements> {
  if (pr.x402Version !== X402_VERSION) return { ok: false, reason: `server speaks x402 v${String(pr.x402Version)}` };
  const why: string[] = [];
  for (const o of pr.accepts) {
    if (o?.scheme !== "exact") why.push(`scheme ${String(o?.scheme)}`);
    else if (o.network !== want.network) why.push(`network ${String(o.network)} ≠ ${want.network}`);
    else if (!same(o.asset, want.asset)) why.push(`asset ${String(o.asset)} ≠ ${want.asset} (payment-preference)`);
    else if (!same(o.payTo, want.payTo)) why.push(`payTo ${String(o.payTo)} ≠ ${want.payTo}, the stage's payee by name`);
    else if (o.amount !== want.amount) why.push(`amount ${String(o.amount)} ≠ ${want.amount} (agent-context price)`);
    else if (o.extra?.assetTransferMethod !== undefined && o.extra.assetTransferMethod !== "eip3009") why.push(`transfer method ${o.extra.assetTransferMethod}`);
    else if (!Number.isInteger(o.maxTimeoutSeconds) || o.maxTimeoutSeconds <= 0 || o.maxTimeoutSeconds > maxAuthorizationSeconds) {
      why.push(`maxTimeoutSeconds ${String(o.maxTimeoutSeconds)} (limit ${maxAuthorizationSeconds})`);
    } else if (!o.extra?.name || !o.extra.version) why.push("offer lacks the token's EIP-712 name/version");
    else return { ok: true, value: o };
  }
  return { ok: false, reason: `won't pay: ${why.join("; ") || "no offers"}` };
}

const tokenAbi = [
  { type: "function", name: "name", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "version", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "symbol", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
] as const;

export type TokenInfo = { name: string; version: string; symbol: string; decimals: number };

/** Token metadata, read once per token (it doesn't change). */
export function tokenInfoCache(paymentClient: (chainId: bigint) => PublicClient | undefined) {
  const cache = new Map<string, Promise<TokenInfo>>();
  return (chainId: bigint, token: Address): Promise<TokenInfo> => {
    const k = `${chainId}:${token.toLowerCase()}`;
    let p = cache.get(k);
    if (!p) {
      const pc = paymentClient(chainId);
      if (!pc) return Promise.reject(new Error(`no RPC for ${caip2(chainId)}`));
      const read = <F extends "name" | "version" | "symbol" | "decimals">(functionName: F) =>
        readContract(pc, { address: token, abi: tokenAbi, functionName });
      p = Promise.all([read("name"), read("version"), read("symbol"), read("decimals")]).then(([name, version, symbol, decimals]) => ({
        name,
        version,
        symbol,
        decimals,
      }));
      p.catch(() => cache.delete(k));
      cache.set(k, p);
    }
    return p;
  };
}

export const tokenBalance = (pc: PublicClient, token: Address, owner: Address) =>
  readContract(pc, { address: token, abi: tokenAbi, functionName: "balanceOf", args: [owner] });

/** The price is in the units the token really has, and the offer's EIP-712 domain is the token's. */
export function checkToken(tool: AgentTool, offer: PaymentRequirements, t: TokenInfo): string | undefined {
  if (t.symbol !== tool.price.symbol || t.decimals !== tool.price.decimals) {
    return `agent-context prices in ${tool.price.symbol}/${tool.price.decimals} dp but the token is ${t.symbol}/${t.decimals} dp`;
  }
  if (offer.extra?.name !== t.name || offer.extra?.version !== t.version) {
    return `offer's EIP-712 domain ${offer.extra?.name}/${offer.extra?.version} ≠ the token's ${t.name}/${t.version}`;
  }
  return undefined;
}

export const TRANSFER_WITH_AUTHORIZATION_TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

/** Sign an EIP-3009 transferWithAuthorization for exactly this offer (x402 `exact`, assetTransferMethod eip3009). */
export async function signExactPayment(args: {
  payer: LocalAccount;
  offer: PaymentRequirements;
  chainId: bigint;
  resource?: ResourceInfo;
  nowSeconds: number;
  nonce?: Hex;
}): Promise<PaymentPayload> {
  const { payer, offer } = args;
  const to = getAddress(offer.payTo);
  const authorization: ExactAuthorization = {
    from: payer.address,
    to,
    value: offer.amount,
    // x402's reference clients backdate validAfter by 10 minutes against clock skew.
    validAfter: String(args.nowSeconds - 600),
    validBefore: String(args.nowSeconds + offer.maxTimeoutSeconds),
    nonce: args.nonce ?? bytesToHex(crypto.getRandomValues(new Uint8Array(32))),
  };
  const signature = await payer.signTypedData({
    domain: { name: offer.extra!.name!, version: offer.extra!.version!, chainId: Number(args.chainId), verifyingContract: getAddress(offer.asset) },
    types: TRANSFER_WITH_AUTHORIZATION_TYPES,
    primaryType: "TransferWithAuthorization",
    message: {
      from: authorization.from,
      to: authorization.to,
      value: BigInt(authorization.value),
      validAfter: BigInt(authorization.validAfter),
      validBefore: BigInt(authorization.validBefore),
      nonce: authorization.nonce,
    },
  });
  return {
    x402Version: X402_VERSION,
    ...(args.resource ? { resource: args.resource } : {}),
    accepted: offer,
    payload: { signature, authorization },
  };
}

/** The settlement the server reports in `_meta["x402/payment-response"]`, if it is one for our payment. */
export function settlementOf(meta: Record<string, unknown> | undefined, payer: Address): SettleResponse | undefined {
  const s = meta?.[PAYMENT_RESPONSE_META] as Partial<SettleResponse> | undefined;
  if (!s || typeof s !== "object" || s.success !== true || typeof s.transaction !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(s.transaction)) return undefined;
  if (s.payer && !(/^0x[0-9a-fA-F]{40}$/.test(s.payer) && isAddressEqual(getAddress(s.payer), payer))) return undefined;
  return s as SettleResponse;
}
