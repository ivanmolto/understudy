import { describe, expect, it } from "vitest";
import { createClient, custom, getAddress, numberToHex } from "viem";
import {
  NETWORKS,
  agentRegistrationKey,
  checkRegistrationFile,
  firstBlockWhere,
  getLogsInChunks,
  parseAgentRegistrationKey,
} from "../src/index.js";

const REGISTRY = getAddress(NETWORKS.sepolia.erc8004Identity);
const STAGE = "scribe.understudy.eth";
const ref = { chainId: 11155111, registry: REGISTRY, agentId: "11748" };

const fileUri = (file: unknown) => `data:application/json;base64,${Buffer.from(JSON.stringify(file)).toString("base64")}`;
const goodFile = {
  type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
  name: "Scribe",
  services: [
    { name: "ENS", endpoint: STAGE, version: "v1" },
    { name: "web", endpoint: "https://understudy.show" },
  ],
  registrations: [{ agentId: 11748, agentRegistry: `eip155:11155111:${REGISTRY}` }],
};

describe("parseAgentRegistrationKey", () => {
  it("round-trips the key T3 wrote on Sepolia", () => {
    const key = agentRegistrationKey(11155111, REGISTRY, "11748");
    expect(key).toBe("agent-registration[0x0001000003aa36a7148004a818bfb912233c491871b3d84c89a494bd9e][11748]");
    const p = parseAgentRegistrationKey(key);
    expect(p.ok && p.value).toEqual({ chainId: 11155111n, registry: REGISTRY, agentId: "11748" });
  });

  it("refuses other keys, non-canonical hex and registries without an address", () => {
    expect(parseAgentRegistrationKey("agent-endpoint[mcp]").ok).toBe(false);
    expect(parseAgentRegistrationKey("agent-registration[0x0001000003AA36A7148004A818BFB912233C491871B3D84C89A494BD9E][1]").ok).toBe(false);
    expect(parseAgentRegistrationKey("agent-registration[0x0001000003aa36a700][1]").ok).toBe(false); // chain only
    expect(parseAgentRegistrationKey("agent-registration[0xzz][1]").ok).toBe(false);
    expect(parseAgentRegistrationKey("agent-registration[0x0001000003aa36a7148004a818bfb912233c491871b3d84c89a494bd9e][]").ok).toBe(false);
  });
});

describe("firstBlockWhere (deploy-block search)", () => {
  it("finds the first block of a monotone predicate in ~log2 steps", async () => {
    let calls = 0;
    const deploy = 12_274_703n;
    const found = await firstBlockWhere(0n, 12_275_885n, async (n) => (calls++, n >= deploy));
    expect(found).toBe(deploy);
    expect(calls).toBeLessThanOrEqual(25);
  });

  it("returns hi when only hi holds, and lo when everything holds", async () => {
    expect(await firstBlockWhere(0n, 9n, async (n) => n >= 9n)).toBe(9n);
    expect(await firstBlockWhere(3n, 9n, async () => true)).toBe(3n);
  });
});

describe("getLogsInChunks", () => {
  const headAt = (head: bigint) =>
    createClient({ transport: custom({ request: async ({ method }) => (method === "eth_blockNumber" ? numberToHex(head) : null) }) });

  it("walks [from, to] in windows of at most maxRange blocks", async () => {
    const seen: [bigint, bigint | "latest"][] = [];
    const out = await getLogsInChunks(async (f, t) => (seen.push([f, t]), [f]), headAt(0n), 100n, 124n, 10n);
    expect(seen).toEqual([[100n, 109n], [110n, 119n], [120n, 124n]]);
    expect(out).toEqual([100n, 110n, 120n]);
  });

  it('asks for "latest" in the last window, so a lagging node never sees a range past its head', async () => {
    const seen: [bigint, bigint | "latest"][] = [];
    await getLogsInChunks(async (f, t) => (seen.push([f, t]), []), headAt(125n), 100n, "latest", 10n);
    expect(seen).toEqual([[100n, 109n], [110n, 119n], [120n, "latest"]]);
  });

  it("is a single call when the range fits", async () => {
    const seen: [bigint, bigint | "latest"][] = [];
    await getLogsInChunks(async (f, t) => (seen.push([f, t]), []), headAt(1200n), 1000n, "latest", 50_000n);
    expect(seen).toEqual([[1000n, "latest"]]);
  });
});

describe("checkRegistrationFile (ENSIP-25, registry side)", () => {
  it("accepts the file T3 registered: it names the stage and lists this agent", () => {
    expect(checkRegistrationFile(fileUri(goodFile), STAGE, ref)).toEqual({ ok: true });
  });

  it("accepts percent-encoded JSON and the older `endpoints` field", () => {
    const { services, ...rest } = goodFile;
    const uri = `data:application/json,${encodeURIComponent(JSON.stringify({ ...rest, endpoints: services }))}`;
    expect(checkRegistrationFile(uri, STAGE, ref)).toEqual({ ok: true });
  });

  it("refuses a file that names another ENS name, or none", () => {
    const other = checkRegistrationFile(fileUri({ ...goodFile, services: [{ name: "ENS", endpoint: "rogue.eth" }] }), STAGE, ref);
    expect(other.ok).toBe(false);
    expect(checkRegistrationFile(fileUri({ ...goodFile, services: undefined }), STAGE, ref).ok).toBe(false);
  });

  it("refuses a file that lists a different agent or registry", () => {
    const wrongId = { ...goodFile, registrations: [{ agentId: 1, agentRegistry: `eip155:11155111:${REGISTRY}` }] };
    const wrongChain = { ...goodFile, registrations: [{ agentId: 11748, agentRegistry: `eip155:1:${REGISTRY}` }] };
    expect(checkRegistrationFile(fileUri(wrongId), STAGE, ref).ok).toBe(false);
    expect(checkRegistrationFile(fileUri(wrongChain), STAGE, ref).ok).toBe(false);
  });

  it("reports an off-chain or broken file as not verified, with a reason", () => {
    const https = checkRegistrationFile("https://example.com/agent.json", STAGE, ref);
    expect(https).toEqual({ ok: false, reason: "registration file is off-chain (https): not checked" });
    expect(checkRegistrationFile("data:text/plain,hello", STAGE, ref).ok).toBe(false);
    expect(checkRegistrationFile("data:application/json,{not json", STAGE, ref).ok).toBe(false);
  });
});
