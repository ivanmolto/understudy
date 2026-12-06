/**
 * Pure view models for the `/` page: chain reads and the Audience log in, plain serializable rows out. No I/O here, so
 * everything the page claims is testable (test/views.test.ts).
 */
import type { CallLogEntry, CallLogSummary, Endpoint, TimelineEntry } from "@understudy/ens";

/** Where an address points, seen from the server: a loopback run, a private network, or the public internet. */
export type Reach = "loopback" | "private" | "public";

/** IPv4 literal (WHATWG URL has already normalized `0x7f.1`, `2130706433`, … to dotted decimal). */
function ipv4Reach(h: string): Reach | undefined {
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
  if (!m) return undefined;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (a === 127) return "loopback";
  if (a === 0 || a === 10 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) {
    return "private";
  }
  return "public";
}

/** IPv6 literal, brackets stripped (URL has compressed it, so `::1` and `::ffff:a00:1` are canonical). */
function ipv6Reach(h: string): Reach {
  if (h === "::1") return "loopback";
  if (h === "::") return "private";
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h);
  if (mapped) {
    const hi = parseInt(mapped[1]!, 16);
    const lo = parseInt(mapped[2]!, 16);
    return ipv4Reach(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`) ?? "private";
  }
  const first = parseInt(h.split(":")[0] || "0", 16);
  if ((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80) return "private"; // fc00::/7 unique-local, fe80::/10 link-local
  return "public";
}

/**
 * Whether the server may call a URL. Loopback and private addresses (RFC 1918, CGNAT, link-local, IPv6 ULA, `.local`,
 * `.internal`, `.home.arpa`) are shown and never called. A public name that *resolves* to a private address isn't caught
 * here (that needs a DNS lookup); the endpoint is still only writable by cast keys.
 */
export function urlReach(url: string): Reach {
  let h: string;
  try {
    h = new URL(url).hostname.toLowerCase();
  } catch {
    return "private"; // not a URL: never call it
  }
  if (h === "localhost" || h.endsWith(".localhost")) return "loopback";
  if (h.startsWith("[") && h.endsWith("]")) return ipv6Reach(h.slice(1, -1));
  const v4 = ipv4Reach(h);
  if (v4) return v4;
  if (h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".home.arpa")) return "private";
  return "public";
}

/** A loopback URL (a local run of the cast): shown, never called from the server. */
export function isLoopbackUrl(url: string): boolean {
  return urlReach(url) === "loopback";
}

export type EndpointView =
  | { kind: "empty" }
  | { kind: "malformed"; raw: string; reason: string }
  /** Not reachable from the server: a local run (loopback) or a private address. Never probed, never killed. */
  | { kind: "local"; url: string; where: "loopback" | "private" }
  | { kind: "public"; url: string };

export function endpointView(e: Endpoint): EndpointView {
  if (!e.ok) return { kind: "malformed", raw: e.raw, reason: e.reason };
  if (!e.url) return { kind: "empty" };
  const reach = urlReach(e.url);
  return reach === "public" ? { kind: "public", url: e.url } : { kind: "local", url: e.url, where: reach };
}

/** The visitor-facing line for an endpoint the server won't call. */
export function unreachableLabel(where: "loopback" | "private"): string {
  return where === "loopback" ? "local run — not reachable from here" : "private address — not reachable from here";
}

/** The member's label under the stage name (`u2.scribe.understudy.eth` → `u2`), or the full name if it isn't one. */
export function memberLabel(member: string, stage: string): string {
  const suffix = `.${stage}`;
  return member.endsWith(suffix) ? member.slice(0, -suffix.length) : member;
}

export type TimelineRow = {
  key: string;
  block: string;
  txHash: string;
  sender: string;
  /**
   * spike: written during the T0 spike, before the term-0 bootstrap (not part of the show). bootstrap: the owner's
   * term-0 write. takeover: a member took the stage. cleared / malformed: shown as such, never repaired.
   */
  phase: "spike" | "bootstrap" | "takeover" | "cleared" | "malformed";
  member?: string;
  term?: number;
  /** Unix seconds, as written in the record. */
  since?: number;
  reason?: string;
  endpoint?: string;
  /** Where the endpoint written with this takeover points; "public" is the only one the server would call. */
  endpointReach?: Reach;
  senderIsMember?: boolean;
  flags: string[];
};

/** Timeline rows, newest first. Everything before the first term-0 write is labelled as the T0 spike. */
export function timelineRows(entries: readonly TimelineEntry[]): TimelineRow[] {
  const bootstrap = entries.findIndex((e) => e.record.ok && e.record.value?.term === 0);
  const rows = entries.map((e, i): TimelineRow => {
    const base = {
      key: `${e.txHash}:${e.logIndex}`,
      block: e.blockNumber.toString(),
      txHash: e.txHash,
      sender: e.sender,
      endpoint: e.endpoint,
      endpointReach: e.endpoint !== undefined ? urlReach(e.endpoint) : undefined,
      senderIsMember: e.senderIsMember,
      flags: e.flags,
    };
    const spike = bootstrap > 0 && i < bootstrap;
    if (!e.record.ok) return { ...base, phase: spike ? "spike" : "malformed" };
    const v = e.record.value;
    if (!v) return { ...base, phase: spike ? "spike" : "cleared" };
    return {
      ...base,
      phase: spike ? "spike" : v.term === 0 ? "bootstrap" : "takeover",
      member: v.member,
      term: v.term,
      since: v.since,
      reason: v.reason,
    };
  });
  return rows.reverse();
}

export type CallRow = {
  key: string;
  at: number;
  url: string;
  ok: boolean;
  verified: boolean;
  paid: boolean;
  /** The member proven from ENS, else what the answer claimed (marked unproven). */
  member: string | null;
  memberProven: boolean;
  term: number | null;
  signer: string | null;
  latencyMs: number;
  failedAt?: string;
  note?: string;
  /** e.g. "0.01 USDC"; raw base units when the asset isn't the configured USDC. */
  amount?: string;
  paymentTx?: string;
  paymentNetwork?: string;
};

/** Base units → decimal string, without float rounding. */
export function formatUnits(value: string, decimals: number): string {
  const neg = value.startsWith("-");
  const digits = (neg ? value.slice(1) : value).padStart(decimals + 1, "0");
  const int = digits.slice(0, digits.length - decimals);
  const frac = digits.slice(digits.length - decimals).replace(/0+$/, "");
  return `${neg ? "-" : ""}${int}${frac ? `.${frac}` : ""}`;
}

function amountLabel(amount: string, asset: string, usdc: string | undefined): string {
  return usdc && asset.toLowerCase() === usdc.toLowerCase() ? `${formatUnits(amount, 6)} USDC` : `${amount} units of ${asset}`;
}

export function callRows(entries: readonly CallLogEntry[], usdc: string | undefined): CallRow[] {
  return entries.map((e, i) => ({
    key: `${e.at}:${i}`,
    at: e.at,
    url: e.url,
    ok: e.ok,
    verified: e.verified,
    paid: e.paid,
    member: e.member ?? e.memberClaim ?? null,
    memberProven: e.member !== null && e.member !== undefined,
    term: e.onStage?.term ?? null,
    signer: e.signer,
    latencyMs: e.latencyMs,
    failedAt: e.failedAt,
    note: e.error ?? e.verifyNote,
    amount: e.payment ? amountLabel(e.payment.amount, e.payment.asset, usdc) : undefined,
    paymentTx: e.payment?.transaction,
    paymentNetwork: e.payment?.network,
  }));
}

export type AudienceStats = {
  calls: number;
  ok: number;
  successRate: number | null;
  rejected: number;
  paid: number;
  paidLabel: string[];
  p50: number | null;
  failovers: number;
  from?: number;
  to?: number;
};

export function audienceStats(s: CallLogSummary, usdc: string | undefined): AudienceStats {
  return {
    calls: s.calls,
    ok: s.ok,
    successRate: s.calls ? s.successRate : null,
    rejected: s.rejected,
    paid: s.paid,
    paidLabel: Object.entries(s.amounts).map(([k, v]) => {
      const [asset = "", network = ""] = k.split("@");
      return `${amountLabel(v.toString(), asset, usdc)} on ${network}`;
    }),
    p50: s.latencyMs?.p50 ?? null,
    failovers: s.failovers.length,
    from: s.from,
    to: s.to,
  };
}

/** Explorer for a CAIP-2 payment network named in the call log; undefined when we don't know one. */
export function paymentTxUrl(network: string | undefined, tx: string | undefined): string | undefined {
  if (!network || !tx) return undefined;
  const explorers: Record<string, string> = {
    "eip155:84532": "https://sepolia.basescan.org",
    "eip155:8453": "https://basescan.org",
  };
  const base = explorers[network];
  return base ? `${base}/tx/${tx}` : undefined;
}
