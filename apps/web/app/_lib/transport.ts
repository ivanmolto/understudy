import { fallback, http, type Transport } from "viem";

/**
 * The records RPC, with a second one behind it. With one RPC, a failure lasting longer than viem's retries (~1 s) put
 * "HTTP request failed" on the page. Now the first RPC gets one quick retry, then the second answers. A revert is
 * thrown at once, never retried on the other RPC.
 */
export function recordsTransport(rpc: string, backup: string | undefined): Transport {
  if (!backup || backup === rpc) return http(rpc, { timeout: 10_000 });
  return fallback([http(rpc, { timeout: 6_000, retryCount: 1 }), http(backup, { timeout: 10_000, retryCount: 2 })], { retryCount: 0 });
}
