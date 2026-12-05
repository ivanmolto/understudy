import { describe, expect, it } from "vitest";
import { encodeCast, encodeOnStage, lineUp, parseCast, parseOnStage, placeInLine } from "../src/index.js";

const LEAD = "lead.scribe.understudy.eth";
const U1 = "u1.scribe.understudy.eth";
const U2 = "u2.scribe.understudy.eth";
const CAST = [
  { member: U2, priority: 3 },
  { member: LEAD, priority: 1 },
  { member: U1, priority: 2 },
];

describe("understudy-on-stage", () => {
  it("round-trips and normalizes the reason to one line", () => {
    const raw = encodeOnStage({ member: U1, term: 4, since: 1796000000, reason: "lead stopped\n answering  " });
    expect(parseOnStage(raw)).toEqual({
      ok: true,
      value: { member: U1, term: 4, since: 1796000000, reason: "lead stopped answering" },
    });
  });

  it("reads empty as nobody on stage", () => {
    expect(parseOnStage("")).toEqual({ ok: true, value: undefined });
  });

  it("reports malformed records instead of guessing", () => {
    for (const raw of [
      "{",
      "[]",
      '{"member":"","term":1,"since":1,"reason":""}',
      '{"member":"a","term":-1,"since":1,"reason":""}',
      '{"member":"a","term":1.5,"since":1,"reason":""}',
      '{"member":"a","term":"1","since":1,"reason":""}',
      '{"member":"a","term":1,"reason":""}',
      `{"member":"a","term":1,"since":1,"reason":"${"x".repeat(281)}"}`,
    ]) {
      expect(parseOnStage(raw).ok, raw).toBe(false);
    }
  });
});

describe("understudy-cast and the line", () => {
  it("parses and sorts by priority", () => {
    const c = parseCast(encodeCast(CAST));
    expect(c.ok && c.value.map((e) => e.member)).toEqual([LEAD, U1, U2]);
  });

  it("rejects duplicates and bad entries", () => {
    expect(parseCast(JSON.stringify([...CAST, { member: LEAD, priority: 9 }])).ok).toBe(false);
    expect(parseCast(JSON.stringify([...CAST, { member: "x", priority: 1 }])).ok).toBe(false);
    expect(parseCast('[{"member":"x"}]').ok).toBe(false);
    expect(parseCast("{}").ok).toBe(false);
    expect(() => encodeCast([...CAST, { member: LEAD, priority: 9 }])).toThrow();
  });

  it("walks from right after the on-stage member and wraps around", () => {
    expect(lineUp(CAST, LEAD)).toEqual([U1, U2]);
    expect(lineUp(CAST, U1)).toEqual([U2, LEAD]);
    expect(lineUp(CAST, U2)).toEqual([LEAD, U1]);
  });

  it("uses plain priority order when nobody or a stranger is on stage", () => {
    expect(lineUp(CAST, undefined)).toEqual([LEAD, U1, U2]);
    expect(lineUp(CAST, "rogue.eth")).toEqual([LEAD, U1, U2]);
  });

  it("gives every member the same place; the on-stage member has none", () => {
    expect(placeInLine(CAST, U1, U2)).toBe(0);
    expect(placeInLine(CAST, U1, LEAD)).toBe(1);
    expect(placeInLine(CAST, U1, U1)).toBeUndefined();
    expect(placeInLine(CAST, U1, "stranger")).toBeUndefined();
  });
});
