/**
 * One-line text for a failed chain read, shown on the page. viem's first line ("HTTP request failed.") alone doesn't say
 * why, so the HTTP status (or the network error code) and the RPC's host are added. The URL itself is never shown: an
 * RPC URL can carry an API key in its path.
 */
import { BaseError, HttpRequestError } from "viem";

const URL_RE = /https?:\/\/\S+/g;

export function readErrorText(e: unknown): string {
  const first = (e instanceof Error ? e.message : String(e)).split("\n")[0]!.replace(URL_RE, "<url>").trim() || "error";
  const http = e instanceof BaseError ? (e.walk((x) => x instanceof HttpRequestError) as HttpRequestError | null) : null;
  if (!http) return first;
  const why = http.status ? `HTTP ${http.status}` : (networkCode(http.cause) ?? "no response");
  const host = hostOf(http.url);
  return `${first} (${why}${host ? ` from ${host}` : ""})`;
}

/** The deepest `code` string in a fetch failure's cause chain (ECONNRESET, UND_ERR_SOCKET, ...). */
function networkCode(cause: unknown): string | undefined {
  let code: string | undefined;
  for (let c = cause as { code?: unknown; cause?: unknown } | undefined, i = 0; c && i < 5; c = c.cause as typeof c, i++) {
    if (typeof c.code === "string") code = c.code;
  }
  return code;
}

function hostOf(url: string | undefined): string | undefined {
  try {
    return url ? new URL(url).host : undefined;
  } catch {
    return undefined;
  }
}
