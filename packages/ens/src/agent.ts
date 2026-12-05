import type { Address } from "viem";
import { encodeInteropAddress, evmInterop } from "./interop.js";

/** ENSIP-26 (ensips/26.md @7f1a35f) text keys. */
export const AGENT_CONTEXT_KEY = "agent-context";
export const ENDPOINT_PROTOCOLS = ["mcp", "a2a", "web"] as const;
export type EndpointProtocol = (typeof ENDPOINT_PROTOCOLS)[number];
export const endpointKey = (protocol: EndpointProtocol) => `agent-endpoint[${protocol}]` as const;

/**
 * ENSIP-26: an `agent-endpoint[...]` value MUST be a valid URL. Empty = not set.
 * Understudy is stricter than the ENSIP, because clients pay (x402) and trust whatever answers at this URL:
 * only `https:` is accepted, plus plain `http:` on a loopback host (localhost, *.localhost, 127.0.0.1, [::1]) for local
 * runs. URLs carrying credentials are refused. Anything else is reported as malformed with a reason and never called.
 */
export type Endpoint = { ok: true; url: string | undefined } | { ok: false; raw: string; reason: string };

const isLoopback = (host: string) =>
  host === "localhost" || host.endsWith(".localhost") || host === "127.0.0.1" || host === "[::1]";

export function parseEndpoint(raw: string): Endpoint {
  if (raw === "") return { ok: true, url: undefined };
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, raw, reason: "not a URL" };
  }
  if (u.username !== "" || u.password !== "") return { ok: false, raw, reason: "URL must not carry credentials" };
  if (u.protocol === "https:") return { ok: true, url: raw };
  if (u.protocol === "http:") {
    return isLoopback(u.hostname)
      ? { ok: true, url: raw }
      : { ok: false, raw, reason: "plain http is only allowed on localhost; endpoints must be https" };
  }
  return { ok: false, raw, reason: `unsupported scheme ${u.protocol} (https only)` };
}

/** ENSIP-25 key (ensips/25.md @7f1a35f): `agent-registration[<ERC-7930 registry>][<agentId>]`. */
export function agentRegistrationKey(registryChainId: number | bigint, registry: Address, agentId: string): string {
  if (agentId === "" || /[[\]]/.test(agentId)) throw new Error("agentId must be non-empty and must not contain [ or ]");
  return `agent-registration[${encodeInteropAddress(evmInterop(registryChainId, registry)).toLowerCase()}][${agentId}]`;
}
