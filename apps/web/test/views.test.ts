import { describe, expect, it } from "vitest";
import { parseEndpoint, parseOnStage, summarizeCallLog, type CallLogEntry, type TimelineEntry } from "@understudy/ens";
import { audienceStats, callRows, endpointView, formatUnits, isLoopbackUrl, memberLabel, paymentTxUrl, timelineRows, urlReach } from "../app/_lib/views";

const STAGE = "scribe.understudy.eth";
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";

function entry(i: number, raw: string, extra: Partial<TimelineEntry> = {}): TimelineEntry {
  return {
    blockNumber: BigInt(100 + i),
    logIndex: 0,
    txHash: `0x${String(i).padStart(64, "0")}`,
    sender: "0x0000000000000000000000000000000000000001",
    record: { ...parseOnStage(raw), raw },
    flags: [],
    ...extra,
  } as TimelineEntry;
}
const onStage = (member: string, term: number) => JSON.stringify({ member, term, since: 1796476006 + term, reason: `r${term}` });

describe("timelineRows", () => {
  it("labels everything before the term-0 bootstrap as the T0 spike, newest first", () => {
    const rows = timelineRows([
      entry(0, JSON.stringify({ member: "spike-A", term: 1, since: 1, reason: "T0 spike multicall" }), { flags: ["spike-A has no addr: can't check who wrote it"] }),
      entry(1, ""),
      entry(2, onStage(`lead.${STAGE}`, 0), { endpoint: "http://localhost:8701/mcp" }),
      entry(3, onStage(`u1.${STAGE}`, 1), { endpoint: "https://u1.example/mcp", senderIsMember: true }),
    ]);
    expect(rows.map((r) => r.phase)).toEqual(["takeover", "bootstrap", "spike", "spike"]);
    expect(rows[0]).toMatchObject({ member: `u1.${STAGE}`, term: 1, endpointReach: "public", senderIsMember: true, block: "103" });
    expect(rows[1]).toMatchObject({ endpointReach: "loopback" });
    expect(rows[3]!.flags).toHaveLength(1); // flags are kept, never hidden
  });

  it("shows clears and malformed records as such after the bootstrap", () => {
    const rows = timelineRows([entry(0, onStage(`lead.${STAGE}`, 0)), entry(1, "{not json"), entry(2, "")]);
    expect(rows.map((r) => r.phase)).toEqual(["cleared", "malformed", "bootstrap"]);
  });

  it("without a bootstrap, nothing is called a spike", () => {
    expect(timelineRows([entry(0, onStage(`u1.${STAGE}`, 3))]).map((r) => r.phase)).toEqual(["takeover"]);
  });
});

describe("endpoints", () => {
  it("tells loopback runs from public endpoints, and surfaces malformed ones", () => {
    expect(isLoopbackUrl("http://localhost:8703/mcp")).toBe(true);
    expect(isLoopbackUrl("http://127.0.0.1:1/mcp")).toBe(true);
    expect(isLoopbackUrl("http://cast.localhost/mcp")).toBe(true);
    expect(isLoopbackUrl("https://u1.understudy.show/mcp")).toBe(false);
    expect(endpointView(parseEndpoint("http://localhost:8703/mcp"))).toEqual({ kind: "local", url: "http://localhost:8703/mcp", where: "loopback" });
    expect(endpointView(parseEndpoint("https://a.example/mcp"))).toEqual({ kind: "public", url: "https://a.example/mcp" });
    expect(endpointView(parseEndpoint(""))).toEqual({ kind: "empty" });
    expect(endpointView(parseEndpoint("http://evil.example/mcp")).kind).toBe("malformed");
  });

  it("never treats a private address as public (fix 4)", () => {
    for (const url of [
      "https://10.0.0.5/mcp",
      "https://172.16.0.1/mcp",
      "https://172.31.255.255/mcp",
      "https://192.168.1.10/mcp",
      "https://169.254.169.254/mcp", // cloud metadata
      "https://100.64.0.1/mcp",
      "https://0.0.0.0/mcp",
      "https://[fd00::1]/mcp",
      "https://[fe80::1]/mcp",
      "https://[::ffff:10.0.0.1]/mcp",
      "https://[::]/mcp",
      "https://printer.local/mcp",
      "https://db.internal/mcp",
      "https://nas.home.arpa/mcp",
    ]) {
      expect([url, urlReach(url)]).toEqual([url, "private"]);
    }
    for (const url of ["https://2130706433/mcp", "https://0x7f.1/mcp", "https://[::1]/mcp", "https://[::ffff:127.0.0.1]/mcp"]) {
      expect([url, urlReach(url)]).toEqual([url, "loopback"]);
    }
    for (const url of ["https://172.32.0.1/mcp", "https://8.8.8.8/mcp", "https://[2001:db8::1]/mcp", "https://u1.understudy.show/mcp", "https://local.example/mcp"]) {
      expect([url, urlReach(url)]).toEqual([url, "public"]);
    }
    expect(endpointView(parseEndpoint("https://10.0.0.5/mcp"))).toEqual({ kind: "local", url: "https://10.0.0.5/mcp", where: "private" });
  });

  it("member labels", () => {
    expect(memberLabel(`u2.${STAGE}`, STAGE)).toBe("u2");
    expect(memberLabel("spike-A", STAGE)).toBe("spike-A");
  });
});

describe("call log rows", () => {
  const base: CallLogEntry = {
    v: 1,
    at: 1_796_518_349_444,
    stage: STAGE,
    url: "https://docs.ens.domains/",
    block: "12279166",
    endpoint: "https://u2.example/mcp",
    onStage: { member: `u2.${STAGE}`, term: 6 },
    member: `u2.${STAGE}`,
    signer: "0x99Ef4310192e111a77824430292a2185A6F57f28",
    verified: true,
    paid: true,
    payment: { network: "eip155:84532", asset: USDC, payTo: "0x4aAFbEc3bbD2688C8A48C9cE375eeE75c681B64E", amount: "10000", transaction: "0xabc" },
    latencyMs: 1875,
    ok: true,
  };

  it("formats USDC amounts exactly and links the settlement", () => {
    const [row] = callRows([base], USDC);
    expect(row).toMatchObject({ amount: "0.01 USDC", memberProven: true, term: 6, verified: true });
    expect(paymentTxUrl(row!.paymentNetwork, row!.paymentTx)).toBe("https://sepolia.basescan.org/tx/0xabc");
    expect(paymentTxUrl("eip155:999", "0xabc")).toBeUndefined();
  });

  it("marks an unproven member claim and keeps the failure note", () => {
    const [row] = callRows([{ ...base, member: null, memberClaim: `u1.${STAGE}`, ok: false, verified: false, failedAt: "verify", verifyNote: "signer not listed" }], USDC);
    expect(row).toMatchObject({ member: `u1.${STAGE}`, memberProven: false, failedAt: "verify", note: "signer not listed" });
  });

  it("does not label an unknown asset as USDC", () => {
    const [row] = callRows([{ ...base, payment: { ...base.payment!, asset: "0x0000000000000000000000000000000000000002" } }], USDC);
    expect(row!.amount).toBe("10000 units of 0x0000000000000000000000000000000000000002");
  });

  it("stats come from the Audience's own summary", () => {
    const s = audienceStats(summarizeCallLog([base, { ...base, at: base.at + 20_000, ok: false, paid: false, payment: null, failedAt: "endpoint" }]), USDC);
    expect(s).toMatchObject({ calls: 2, ok: 1, successRate: 0.5, paid: 1, paidLabel: ["0.01 USDC on eip155:84532"] });
    expect(audienceStats(summarizeCallLog([]), USDC).successRate).toBeNull();
  });

  it("formatUnits", () => {
    expect(formatUnits("10000", 6)).toBe("0.01");
    expect(formatUnits("880000", 6)).toBe("0.88");
    expect(formatUnits("12000000", 6)).toBe("12");
    expect(formatUnits("0", 6)).toBe("0");
  });
});
