import { describe, expect, it } from "vitest";
import { decodeFunctionData, getAddress, type Hex } from "viem";
import {
  NETWORKS,
  PAYMENT_PREFERENCE_KEY,
  encodeOnStage,
  evmCoinType,
  parseAgentContext,
  parseCast,
  parseOnStage,
  permissionedResolverAbi,
} from "@understudy/ens";
import { OWNER_SUBNAME_ROLES, bootstrapOnStage, desiredStageRecords, recordCalls, registrationUri, type CurrentRecords } from "../lib/plan.js";

const STAGE = "scribe.understudy.eth";
const USDC_BASE_SEPOLIA = getAddress("0x036CbD53842c5426634e7929541eC2318f3dCF7e");
const TREASURY = getAddress("0x00000000000000000000000000000000000071ea");
const members = [
  { label: "lead", priority: 1, key: getAddress("0x0000000000000000000000000000000000000001") },
  { label: "u1", priority: 2, key: getAddress("0x0000000000000000000000000000000000000002") },
  { label: "u2", priority: 3, key: getAddress("0x0000000000000000000000000000000000000003") },
];
const desired = desiredStageRecords({
  stageName: STAGE,
  members,
  treasury: TREASURY,
  paymentChainId: 84532,
  paymentToken: USDC_BASE_SEPOLIA,
  agent: { chainId: 11155111, registry: NETWORKS.sepolia.erc8004Identity, agentId: 42n },
  webUrl: "https://understudy.show",
});

const empty: CurrentRecords = { text: () => "", data: () => "0x", addr: () => "0x" };
const asWritten = (): CurrentRecords => ({
  text: (k) => desired.texts.find(([key]) => key === k)?.[1] ?? "",
  data: (k) => desired.data.find(([key]) => key === k)?.[1] ?? "0x",
  addr: (c) => (desired.addrs.find(([coin]) => coin === c)?.[1].toLowerCase() ?? "0x") as Hex,
});

describe("desiredStageRecords", () => {
  const text = (k: string) => desired.texts.find(([key]) => key === k)?.[1];

  it("publishes a role that parses", () => {
    const role = parseAgentContext(text("agent-context")!);
    expect(role.ok && role.value?.tools.map((t) => t.name)).toEqual(["brief"]);
  });

  it("lists the cast in priority order, by ENS name", () => {
    const cast = parseCast(text("understudy-cast")!);
    expect(cast.ok && cast.value).toEqual([
      { member: "lead.scribe.understudy.eth", priority: 1 },
      { member: "u1.scribe.understudy.eth", priority: 2 },
      { member: "u2.scribe.understudy.eth", priority: 3 },
    ]);
  });

  it("writes the same payment-preference bytes T0 wrote on Sepolia (USDC on Base Sepolia)", () => {
    expect(desired.data).toEqual([[PAYMENT_PREFERENCE_KEY, "0x0001000003014a3414036cbd53842c5426634e7929541ec2318f3dcf7e"]]);
  });

  it("puts the treasury on Base Sepolia's coin type", () => {
    expect(desired.addrs).toEqual([[evmCoinType(84532), TREASURY]]);
    expect(evmCoinType(84532)).toBe(0x80014a34n);
  });

  it("keys ENSIP-25 by the ERC-7930 address of the Sepolia ERC-8004 registry", () => {
    expect(text("agent-registration[0x0001000003aa36a7148004a818bfb912233c491871b3d84c89a494bd9e][42]")).toBe("1");
  });

  it("never writes a cast key or an ENSIP-28 key (those belong to the cast and the Stage Manager)", () => {
    const keys = [...desired.texts, ...desired.data].map(([k]) => k);
    expect(keys).not.toContain("agent-endpoint[mcp]");
    expect(keys).not.toContain("understudy-on-stage");
    expect(keys.some((k) => k.startsWith("accounts"))).toBe(false);
  });
});

describe("recordCalls", () => {
  it("writes every record on a fresh stage", () => {
    const { calls, changes } = recordCalls(STAGE, desired, empty);
    expect(calls).toHaveLength(desired.texts.length + desired.data.length + desired.addrs.length);
    expect(changes).toHaveLength(calls.length);
    const fns = calls.map((c) => decodeFunctionData({ abi: permissionedResolverAbi, data: c }).functionName);
    expect(fns).toEqual(["setText", "setText", "setText", "setText", "setData", "setAddress"]);
  });

  it("writes nothing when the stage already holds them (re-run is a no-op)", () => {
    expect(recordCalls(STAGE, desired, asWritten())).toEqual({ calls: [], changes: [] });
  });

  it("replaces T0's placeholder treasury (the owner key) and nothing else", () => {
    const cur = asWritten();
    const { calls, changes } = recordCalls(STAGE, desired, { ...cur, addr: () => "0x1cd15f8e9e88e3d461e70de644afeb2260543f55" });
    expect(changes).toEqual([`addr(0x80014a34) = ${TREASURY}`]);
    const { args } = decodeFunctionData({ abi: permissionedResolverAbi, data: calls[0]! });
    expect(args?.[1]).toBe(0x80014a34n);
    expect(args?.[2]).toBe(TREASURY.toLowerCase());
  });

  it("rewrites a malformed addr record rather than trusting it", () => {
    const { changes } = recordCalls(STAGE, desired, { ...asWritten(), addr: () => "0x1234" });
    expect(changes).toHaveLength(1);
  });
});

describe("registrationUri (ERC-8004 registration file)", () => {
  it("points at the ENS stage name and names its own agentId", () => {
    const uri = registrationUri({ stageName: STAGE, chainId: 11155111, registry: NETWORKS.sepolia.erc8004Identity, agentId: 42n, webUrl: "https://understudy.show" });
    expect(uri.startsWith("data:application/json;base64,")).toBe(true);
    const file = JSON.parse(Buffer.from(uri.split(",")[1]!, "base64").toString("utf8"));
    expect(file.type).toBe("https://eips.ethereum.org/EIPS/eip-8004#registration-v1");
    expect(file.services).toContainEqual({ name: "ENS", endpoint: STAGE, version: "v1" });
    expect(file.registrations).toEqual([{ agentId: 42, agentRegistry: "eip155:11155111:0x8004A818BFB912233c491871b3d84c89A494BD9e" }]);
    expect(JSON.stringify(file)).not.toMatch(/mcp/i); // the live endpoint comes from ENS, never from the registry
  });
});

describe("bootstrap on-stage record and registry roles", () => {
  it("is term 0 for the lead and round-trips", () => {
    const rec = bootstrapOnStage("lead.scribe.understudy.eth", 1796457136);
    const parsed = parseOnStage(encodeOnStage(rec));
    expect(parsed.ok && parsed.value).toEqual(rec);
    expect(rec.term).toBe(0);
  });

  it("mints member names with T0's owner bitmap: unregister, renew, subregistry, resolver (+ admins), transfer admin", () => {
    // base 1<<12 | 1<<16 | 1<<20 | 1<<24 = 0x1111000; admins = base << 128; CAN_TRANSFER_ADMIN = (1<<28) << 128.
    expect(OWNER_SUBNAME_ROLES).toBe((0x11111000n << 128n) | 0x1111000n);
  });
});
