/**
 * x402 v2 over MCP (x402 specs/transports-v2/mcp.md, scheme `exact` on EVM with EIP-3009), server side.
 *
 * The offer comes from ENS, never from config: `payment-preference` (ENSIP-31) gives the asset and chain, the first
 * token entry whose chain the facilitator settles wins, `addr(coinType)` of the stage name for that chain is `payTo`,
 * and the amount is the tool's price in `agent-context`. The token's EIP-712 name/version and its symbol/decimals are
 * read from the token contract; a symbol or decimals that disagree with the role's price refuse the paid tool rather
 * than charge a different amount. A malformed `payment-preference` is ignored whole (ENSIP-31) and surfaced.
 */
import { createPublicClient, getAddress, http, type Address, type PublicClient } from "viem";
import { readContract } from "viem/actions";
import {
  PAYMENT_PREFERENCE_KEY,
  decodeEvmAddrBytes,
  decodePaymentPreference,
  evmAddress,
  evmChainId,
  evmCoinType,
  readAddr,
  readData,
  type Decoded,
  type ToolPrice,
} from "@understudy/ens";

export const X402_VERSION = 2;
export const PAYMENT_META = "x402/payment";
export const PAYMENT_RESPONSE_META = "x402/payment-response";

/** Facilitator timeouts. */
export const VERIFY_TIMEOUT_MS = 15_000;
export const SETTLE_TIMEOUT_MS = 60_000;

/**
 * `maxTimeoutSeconds` of every offer: the client's EIP-3009 authorization must still be valid when /settle runs, which
 * is after /verify, the tool (page fetch + LLM, with its retry) and the settle call itself. test/budget.test.ts adds up
 * those timeouts and keeps the sum below this window, so a slow brief can't outlive the authorization.
 */
export const PAYMENT_WINDOW_SECONDS = 300;

export type PaymentRequirements = {
  scheme: "exact";
  network: string;
  amount: string;
  asset: Address;
  payTo: Address;
  maxTimeoutSeconds: number;
  extra: { name: string; version: string };
};

export type ResourceInfo = { url: string; description?: string; mimeType?: string };

export type PaymentRequired = { x402Version: 2; error?: string; resource: ResourceInfo; accepts: PaymentRequirements[] };

export type PaymentPayload = {
  x402Version: number;
  resource?: ResourceInfo;
  accepted: PaymentRequirements;
  payload: unknown;
};

export type VerifyResponse = { isValid: boolean; invalidReason?: string; invalidMessage?: string; payer?: string };
export type SettleResponse = { success: boolean; errorReason?: string; payer?: string; transaction: string; network: string };

const tokenAbi = [
  { type: "function", name: "name", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "version", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "symbol", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
] as const;

export const caip2 = (chainId: bigint) => `eip155:${chainId}`;

export type Facilitator = {
  supported(): Promise<Set<string>>;
  verify(p: PaymentPayload, r: PaymentRequirements): Promise<VerifyResponse>;
  settle(p: PaymentPayload, r: PaymentRequirements): Promise<SettleResponse>;
};

export function httpFacilitator(baseUrl: string, fetchImpl: typeof fetch = fetch): Facilitator {
  let kinds: { at: number; value: Set<string> } | undefined;
  const post = async <T>(path: string, p: PaymentPayload, r: PaymentRequirements): Promise<T> => {
    const res = await fetchImpl(`${baseUrl}/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ x402Version: X402_VERSION, paymentPayload: p, paymentRequirements: r }),
      signal: AbortSignal.timeout(path === "settle" ? SETTLE_TIMEOUT_MS : VERIFY_TIMEOUT_MS),
    });
    const body = (await res.json().catch(() => ({}))) as T;
    if (!res.ok && typeof body !== "object") throw new Error(`facilitator /${path}: HTTP ${res.status}`);
    return body;
  };
  return {
    async supported() {
      if (kinds && Date.now() - kinds.at < 10 * 60_000) return kinds.value;
      const res = await fetchImpl(`${baseUrl}/supported`, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`facilitator /supported: HTTP ${res.status}`);
      const j = (await res.json()) as { kinds?: { x402Version?: number; scheme?: string; network?: string }[] };
      const value = new Set(
        (j.kinds ?? []).filter((k) => k.x402Version === X402_VERSION && k.scheme === "exact" && k.network).map((k) => k.network!),
      );
      kinds = { at: Date.now(), value };
      return value;
    },
    verify: (p, r) => post<VerifyResponse>("verify", p, r),
    settle: (p, r) => post<SettleResponse>("settle", p, r),
  };
}

/** Build the one `accepts` entry for a priced tool from the stage name's records. */
export async function resolveOffer(args: {
  client: PublicClient;
  stage: string;
  price: ToolPrice;
  supportedNetworks: Set<string>;
  paymentClient(chainId: bigint): PublicClient | undefined;
}): Promise<Decoded<PaymentRequirements>> {
  const { client, stage, price } = args;
  const pref = decodePaymentPreference(await readData(client, stage, PAYMENT_PREFERENCE_KEY));
  if (!pref.ok) return { ok: false, reason: `payment-preference is malformed and ignored (ENSIP-31): ${pref.reason}` };
  const skipped: string[] = [];
  for (const entry of pref.entries) {
    const chainId = evmChainId(entry);
    const token = evmAddress(entry);
    if (chainId === undefined) {
      skipped.push("non-EVM entry");
      continue;
    }
    if (!token) {
      skipped.push(`native asset on ${chainId} (x402 exact needs a token)`);
      continue;
    }
    if (!args.supportedNetworks.has(caip2(chainId))) {
      skipped.push(`${caip2(chainId)} not settled by the facilitator`);
      continue;
    }
    const pc = args.paymentClient(chainId);
    if (!pc) {
      skipped.push(`no RPC for ${caip2(chainId)}`);
      continue;
    }
    const payTo = decodeEvmAddrBytes(await readAddr(client, stage, evmCoinType(chainId)));
    if (!payTo) return { ok: false, reason: `${stage} has no addr for ${caip2(chainId)} (coinType ${evmCoinType(chainId)})` };
    const read = <F extends "name" | "version" | "symbol" | "decimals">(functionName: F) =>
      readContract(pc, { address: token, abi: tokenAbi, functionName });
    const [name, version, symbol, decimals] = await Promise.all([read("name"), read("version"), read("symbol"), read("decimals")]);
    if (symbol !== price.symbol || decimals !== price.decimals) {
      return {
        ok: false,
        reason: `agent-context prices in ${price.symbol}/${price.decimals} dp but payment-preference names ${symbol}/${decimals} dp at ${token}`,
      };
    }
    return {
      ok: true,
      value: {
        scheme: "exact",
        network: caip2(chainId),
        amount: price.amount,
        asset: getAddress(token),
        payTo,
        maxTimeoutSeconds: PAYMENT_WINDOW_SECONDS,
        extra: { name, version },
      },
    };
  }
  return { ok: false, reason: `payment-preference has no entry this cast can be paid in (${skipped.join("; ") || "empty"})` };
}

/** Cached offer: the payee and asset are re-read from ENS at most once a minute. */
export function offerCache(load: () => Promise<Decoded<PaymentRequirements>>, ttlMs = 60_000) {
  let cached: { at: number; value: Decoded<PaymentRequirements> } | undefined;
  let inflight: Promise<Decoded<PaymentRequirements>> | undefined;
  return async (): Promise<Decoded<PaymentRequirements>> => {
    if (cached && Date.now() - cached.at < ttlMs) return cached.value;
    inflight ??= load()
      .then((value) => {
        cached = { at: Date.now(), value };
        return value;
      })
      .finally(() => {
        inflight = undefined;
      });
    return inflight;
  };
}

export function paymentClients(urls: Map<bigint, string>) {
  const made = new Map<bigint, PublicClient>();
  return (chainId: bigint) => {
    const url = urls.get(chainId);
    if (!url) return undefined;
    if (!made.has(chainId)) made.set(chainId, createPublicClient({ transport: http(url) }) as PublicClient);
    return made.get(chainId);
  };
}

/** The payment the client sent must be for exactly what we offer; the facilitator then checks the signature and funds. */
export function matchesOffer(p: PaymentPayload, r: PaymentRequirements): string | undefined {
  if (p.x402Version !== X402_VERSION) return `x402Version ${String(p.x402Version)} (expected ${X402_VERSION})`;
  const a = p.accepted;
  if (!a || typeof a !== "object") return "payment has no `accepted` requirements";
  if (a.scheme !== r.scheme || a.network !== r.network) return `payment is for ${a.scheme} on ${a.network}`;
  if (a.amount !== r.amount) return `payment amount ${a.amount} ≠ price ${r.amount}`;
  const same = (x: unknown, y: string) => typeof x === "string" && x.toLowerCase() === y.toLowerCase();
  if (!same(a.asset, r.asset)) return `payment asset ${a.asset} ≠ ${r.asset}`;
  if (!same(a.payTo, r.payTo)) return `payment payTo ${a.payTo} ≠ the stage's payee ${r.payTo}`;
  return undefined;
}
