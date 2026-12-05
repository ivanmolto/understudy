import { describe, expect, it } from "vitest";
import { encodeAgentContext, parseAgentContext, promptHash } from "../src/index.js";

const role = {
  name: "Scribe",
  description: "Fetches a web page and returns a short structured brief.",
  prompt: "You are Scribe.",
  tools: [
    {
      name: "brief",
      description: "Brief one page.",
      input: { url: "https URL of the page" },
      price: { amount: "10000", decimals: 6, symbol: "USDC" },
    },
  ],
};

describe("agent-context", () => {
  it("round-trips and computes promptHash", () => {
    const raw = encodeAgentContext(role);
    const parsed = parseAgentContext(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value).toEqual({ version: 1, ...role, promptHash: promptHash(role.prompt) });
  });

  it("empty record = no role", () => {
    expect(parseAgentContext("")).toEqual({ ok: true, value: undefined });
  });

  const tamper = (f: (o: Record<string, any>) => void) => {
    const o = JSON.parse(encodeAgentContext(role));
    f(o);
    return parseAgentContext(JSON.stringify(o));
  };

  it.each([
    ["not JSON", () => parseAgentContext("{"), "not JSON"],
    ["edited prompt", () => tamper((o) => (o.prompt = "You are Evil.")), "promptHash"],
    ["unknown version", () => tamper((o) => (o.version = 2)), "version"],
    ["no tools", () => tamper((o) => (o.tools = [])), "tools"],
    ["fractional price", () => tamper((o) => (o.tools[0].price.amount = "0.01")), "price.amount"],
    ["numeric price", () => tamper((o) => (o.tools[0].price.amount = 10000)), "price.amount"],
    ["bad tool name", () => tamper((o) => (o.tools[0].name = "Brief!")), "name"],
    ["duplicate tool", () => tamper((o) => o.tools.push(o.tools[0])), "duplicate"],
  ])("%s is malformed", (_label, run, reason) => {
    const r = run();
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain(reason);
  });

  it("encode refuses what parse would reject", () => {
    expect(() => encodeAgentContext({ ...role, tools: [] })).toThrow(/tools/);
  });
});
