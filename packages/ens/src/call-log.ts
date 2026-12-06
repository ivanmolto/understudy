/**
 * The Audience call log (plan T6): one capped Redis list on Upstash, newest first. The Audience writes one entry per
 * call; understudy.show reads the same list (T8a) to show the live calls with their signature check ✅/❌. Everything
 * in an entry was observed by the Audience (ENS reads at one block, the answer, the payment); nothing is made up.
 */
import type { SignedResponse } from "./response.js";
import type { Upstash } from "./upstash.js";

export const CALL_LOG_KEY = "understudy:audience:calls";
export const CALL_LOG_VERSION = 1;
/** ~11 hours at one call every 20 s: the overnight run plus the morning. */
export const CALL_LOG_DEFAULT_MAX = 2000;

export type CallLogEntry = {
  v: typeof CALL_LOG_VERSION;
  /** Unix ms when the call started. */
  at: number;
  stage: string;
  /** The page asked for in brief(url). */
  url: string;
  /** Sepolia block the stage was resolved at. */
  block: string;
  /** agent-endpoint[mcp] as resolved (null when empty or malformed). */
  endpoint: string | null;
  /** understudy-on-stage at that block. */
  onStage: { member: string; term: number } | null;
  /**
   * The member that answered, PROVEN from ENS (proveMember: the cast key's endorsement of the signing wallet is that
   * member's `addr`). null when there was no answer or the claim couldn't be proven; the claim itself is `memberClaim`.
   */
  member: string | null;
  /** The member the signed answer says it is (unproven on its own: ENSIP-28 doesn't say whose a wallet is). */
  memberClaim?: string | null;
  signer: string | null;
  /**
   * The signer is a verified ENSIP-28 owned account of the stage (consent valid), the payload is for this call, and
   * its member claim isn't contradicted by ENS.
   */
  verified: boolean;
  /** Why it didn't verify (or the re-read that made it verify, or why the member stays unproven). */
  verifyNote?: string;
  /**
   * Paid over x402 to the payee resolved by name (ENSIP-31 + addr), and the settlement tx checked on the payment chain:
   * it succeeded and the token moved exactly that amount from the Audience to that payee, using the Audience's own
   * EIP-3009 authorization (checkSettlement).
   */
  paid: boolean;
  /** The settlement the member reported; `block` is set once it was confirmed on the payment chain. */
  payment: { network: string; asset: string; payTo: string; amount: string; transaction: string; block?: string } | null;
  latencyMs: number;
  /** Answered, verified, and paid (or the tool is free). */
  ok: boolean;
  /** Which step failed: resolve, endpoint, offer, pay, answer, verify. */
  failedAt?: string;
  error?: string;
  /** A short excerpt of the answer, for the call log on the site. */
  excerpt?: string;
  /** The model the answer names (`none (extractive)` when the member answered without an LLM). */
  model?: string;
};

export async function pushCallLog(redis: Upstash, entry: CallLogEntry, max = CALL_LOG_DEFAULT_MAX, key = CALL_LOG_KEY) {
  await redis.pipeline([
    ["LPUSH", key, JSON.stringify(entry)],
    ["LTRIM", key, 0, max - 1],
  ]);
}

/** Newest first. Entries that don't parse are skipped and counted, never repaired. */
export async function readCallLog(
  redis: Upstash,
  count = 100,
  key = CALL_LOG_KEY,
): Promise<{ entries: CallLogEntry[]; skipped: number }> {
  const raw = await redis.command<unknown>(["LRANGE", key, 0, Math.max(0, count - 1)]);
  const entries: CallLogEntry[] = [];
  let skipped = 0;
  for (const r of Array.isArray(raw) ? raw : []) {
    const e = parseCallLogEntry(r);
    if (e) entries.push(e);
    else skipped++;
  }
  return { entries, skipped };
}

export function parseCallLogEntry(raw: unknown): CallLogEntry | undefined {
  if (typeof raw !== "string") return undefined;
  let j: unknown;
  try {
    j = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof j !== "object" || j === null) return undefined;
  const e = j as Partial<CallLogEntry>;
  if (e.v !== CALL_LOG_VERSION || typeof e.at !== "number" || typeof e.ok !== "boolean" || typeof e.stage !== "string") return undefined;
  if (typeof e.verified !== "boolean" || typeof e.paid !== "boolean" || typeof e.latencyMs !== "number") return undefined;
  return e as CallLogEntry;
}

export type CallLogSummary = {
  calls: number;
  ok: number;
  /** ok / calls, 0..1 (NaN with no calls). */
  successRate: number;
  verified: number;
  rejected: number;
  paid: number;
  /** Total paid, per asset+network, in base units. */
  amounts: Record<string, bigint>;
  failedAt: Record<string, number>;
  latencyMs: { p50: number; p95: number } | undefined;
  /** Term changes seen by the Audience, oldest first, with the calls that failed between the old and new member. */
  failovers: { at: number; fromTerm: number | null; toTerm: number; fromMember: string | null; toMember: string; failedCalls: number }[];
  members: Record<string, number>;
  from?: number;
  to?: number;
};

const pct = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!;

/** Summary over entries in any order (sorted by time here). */
export function summarizeCallLog(entries: readonly CallLogEntry[]): CallLogSummary {
  const es = [...entries].sort((a, b) => a.at - b.at);
  const s: CallLogSummary = {
    calls: es.length,
    ok: 0,
    successRate: Number.NaN,
    verified: 0,
    rejected: 0,
    paid: 0,
    amounts: {},
    failedAt: {},
    latencyMs: undefined,
    failovers: [],
    members: {},
    from: es[0]?.at,
    to: es.at(-1)?.at,
  };
  let last: { term: number; member: string } | null = null;
  let failedSinceLastOk = 0;
  for (const e of es) {
    if (e.ok) s.ok++;
    if (e.verified) s.verified++;
    if (e.signer && !e.verified) s.rejected++;
    if (e.paid && e.payment) {
      s.paid++;
      const k = `${e.payment.asset}@${e.payment.network}`;
      s.amounts[k] = (s.amounts[k] ?? 0n) + BigInt(e.payment.amount);
    }
    if (e.failedAt) s.failedAt[e.failedAt] = (s.failedAt[e.failedAt] ?? 0) + 1;
    if (e.member && e.verified) s.members[e.member] = (s.members[e.member] ?? 0) + 1;
    if (e.onStage) {
      if (last && e.onStage.term !== last.term) {
        s.failovers.push({
          at: e.at,
          fromTerm: last.term,
          toTerm: e.onStage.term,
          fromMember: last.member,
          toMember: e.onStage.member,
          failedCalls: failedSinceLastOk,
        });
      }
      last = { term: e.onStage.term, member: e.onStage.member };
    }
    failedSinceLastOk = e.ok ? 0 : failedSinceLastOk + 1;
  }
  if (es.length) s.successRate = s.ok / es.length;
  const lat = es.filter((e) => e.ok).map((e) => e.latencyMs).sort((a, b) => a - b);
  if (lat.length) s.latencyMs = { p50: pct(lat, 50), p95: pct(lat, 95) };
  return s;
}

// ---------- kept answers (the rogue-server replay on understudy.show) ----------

/**
 * One real answer per hot wallet, kept verbatim as the Audience received and verified it. understudy.show's rogue
 * server replays one whose wallet the stage has since pruned, to show that a genuine cast signature stops counting once
 * ENS stops listing the wallet. Answers are public anyway (any paying client gets them); no key is ever kept.
 */
export const ANSWER_LOG_KEY = "understudy:audience:answers";
export const ANSWER_LOG_VERSION = 1;
/** ~4 days of rotations (3 members, one new wallet each per 30 min). */
export const ANSWER_LOG_MAX = 600;

export type KeptAnswer = {
  v: typeof ANSWER_LOG_VERSION;
  /** Unix ms when the Audience received it. */
  at: number;
  /** The member it was proven to come from (null if unproven). */
  member: string | null;
  signed: SignedResponse;
};

export async function pushKeptAnswer(redis: Upstash, a: KeptAnswer, max = ANSWER_LOG_MAX, key = ANSWER_LOG_KEY) {
  await redis.pipeline([
    ["LPUSH", key, JSON.stringify(a)],
    ["LTRIM", key, 0, max - 1],
  ]);
}

/** Newest first; entries that don't parse are dropped. */
export async function readKeptAnswers(redis: Upstash, count = ANSWER_LOG_MAX, key = ANSWER_LOG_KEY): Promise<KeptAnswer[]> {
  const raw = await redis.command<unknown>(["LRANGE", key, 0, Math.max(0, count - 1)]);
  const out: KeptAnswer[] = [];
  for (const r of Array.isArray(raw) ? raw : []) {
    if (typeof r !== "string") continue;
    try {
      const a = JSON.parse(r) as Partial<KeptAnswer>;
      const s = a.signed as Partial<SignedResponse> | undefined;
      if (a.v !== ANSWER_LOG_VERSION || typeof a.at !== "number" || !s || typeof s.payload !== "object" || s.payload === null) continue;
      if (typeof s.signedBy !== "string" || typeof s.sig !== "string") continue;
      out.push(a as KeptAnswer);
    } catch {
      // not JSON: skip
    }
  }
  return out;
}
