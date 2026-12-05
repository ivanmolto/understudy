/**
 * Understudy's own text records on the stage name (briefing "Namespace layout"):
 *   understudy-on-stage  JSON {member, term, since, reason}   [cast]
 *   understudy-cast      JSON [{member, priority}]            [owner]
 * `member` is the cast member's ENS name (e.g. lead.scribe.understudy.eth). Malformed records are reported with a
 * reason and never repaired or guessed.
 */
import type { Decoded } from "./accounts.js";

export const ON_STAGE_KEY = "understudy-on-stage";
export const CAST_KEY = "understudy-cast";

export const MAX_REASON_LENGTH = 280;

export type OnStage = {
  member: string;
  /** Increments by exactly 1 on every takeover. */
  term: number;
  /** Unix seconds when this member took the stage. */
  since: number;
  /** One line in plain language. */
  reason: string;
};

export type CastEntry = { member: string; priority: number };

const isMember = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 255;
const isUint = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** Empty record → `value: undefined` (nobody on stage). */
export function parseOnStage(raw: string): Decoded<OnStage | undefined> {
  if (raw === "") return { ok: true, value: undefined };
  let j: unknown;
  try {
    j = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "not JSON" };
  }
  if (typeof j !== "object" || j === null || Array.isArray(j)) return { ok: false, reason: "not a JSON object" };
  const o = j as Record<string, unknown>;
  if (!isMember(o.member)) return { ok: false, reason: "member must be a non-empty string" };
  if (!isUint(o.term)) return { ok: false, reason: "term must be a non-negative integer" };
  if (!isUint(o.since)) return { ok: false, reason: "since must be unix seconds" };
  if (typeof o.reason !== "string" || o.reason.length > MAX_REASON_LENGTH) {
    return { ok: false, reason: `reason must be a string of at most ${MAX_REASON_LENGTH} chars` };
  }
  return { ok: true, value: { member: o.member, term: o.term, since: o.since, reason: o.reason } };
}

/** One line, at most MAX_REASON_LENGTH chars. */
export const normalizeReason = (reason: string) => reason.replace(/\s+/g, " ").trim().slice(0, MAX_REASON_LENGTH);

export function encodeOnStage(v: OnStage): string {
  if (!isMember(v.member) || !isUint(v.term) || !isUint(v.since)) throw new Error("invalid on-stage record");
  return JSON.stringify({ member: v.member, term: v.term, since: v.since, reason: normalizeReason(v.reason) });
}

/** Sorted by priority, lowest number first (the lead). Duplicate members or priorities make the record malformed. */
export function parseCast(raw: string): Decoded<CastEntry[]> {
  if (raw === "") return { ok: true, value: [] };
  let j: unknown;
  try {
    j = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "not JSON" };
  }
  if (!Array.isArray(j)) return { ok: false, reason: "not a JSON array" };
  const out: CastEntry[] = [];
  for (const [i, e] of j.entries()) {
    if (typeof e !== "object" || e === null) return { ok: false, reason: `entry ${i} is not an object` };
    const { member, priority } = e as Record<string, unknown>;
    if (!isMember(member)) return { ok: false, reason: `entry ${i}: member must be a non-empty string` };
    if (!isUint(priority)) return { ok: false, reason: `entry ${i}: priority must be a non-negative integer` };
    out.push({ member, priority });
  }
  if (new Set(out.map((e) => e.member)).size !== out.length) return { ok: false, reason: "duplicate member" };
  if (new Set(out.map((e) => e.priority)).size !== out.length) return { ok: false, reason: "duplicate priority" };
  return { ok: true, value: out.sort((a, b) => a.priority - b.priority) };
}

export function encodeCast(cast: readonly CastEntry[]): string {
  const sorted = [...cast].sort((a, b) => a.priority - b.priority);
  const check = parseCast(JSON.stringify(sorted));
  if (!check.ok) throw new Error(`invalid cast: ${check.reason}`);
  return JSON.stringify(sorted.map(({ member, priority }) => ({ member, priority })));
}

/**
 * The line of understudies, derived from ENS only: walk the cast in priority order starting right after the on-stage
 * member, wrapping around, skipping the on-stage member. If nobody (or a non-member) is on stage, the line is the
 * cast in priority order. Every member computes the same line.
 */
export function lineUp(cast: readonly CastEntry[], onStageMember: string | undefined): string[] {
  const sorted = [...cast].sort((a, b) => a.priority - b.priority).map((e) => e.member);
  const at = onStageMember === undefined ? -1 : sorted.indexOf(onStageMember);
  if (at < 0) return sorted;
  return [...sorted.slice(at + 1), ...sorted.slice(0, at)];
}

/** 0-based place in line (backoff = place × step), or undefined if `me` is on stage or not in the cast. */
export function placeInLine(cast: readonly CastEntry[], onStageMember: string | undefined, me: string): number | undefined {
  const i = lineUp(cast, onStageMember).indexOf(me);
  return i < 0 ? undefined : i;
}
