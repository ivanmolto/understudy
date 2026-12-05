/**
 * The mainnet go-gate in sendTx, offline: a mock EIP-1193 provider answers eth_chainId and eth_call and records every
 * other method. Any method beyond those two means sendTx went down the broadcast path.
 */
import { describe, expect, it } from "vitest";
import { createClient, createWalletClient, custom, encodeFunctionData, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  MainnetNotApproved,
  describeCall,
  dnsEncode,
  encodeOnStage,
  permissionedResolverAbi,
  sendTx,
  setTextCall,
  type MainnetPlan,
} from "../src/index.js";

const STAGE = "scribe.understudy.eth";
const RESOLVER = "0x3C797f10B61512ec83Da849a50bE903b58F5957f";
const SEPOLIA_ID = 11155111;
const BROADCAST = new Error("BROADCAST_PATH_REACHED");

function provider(chainId: number) {
  const seen: string[] = [];
  const transport = custom({
    async request({ method }: { method: string }) {
      seen.push(method);
      if (method === "eth_chainId") return `0x${chainId.toString(16)}`;
      if (method === "eth_call") return "0x";
      throw BROADCAST;
    },
  });
  return { transport, seen, broadcasted: () => seen.some((m) => m !== "eth_chainId" && m !== "eth_call") };
}

const account = privateKeyToAccount(generatePrivateKey());
const takeover: Hex = encodeFunctionData({
  abi: permissionedResolverAbi,
  functionName: "multicall",
  args: [[
    setTextCall(STAGE, "agent-endpoint[mcp]", "https://u1.example/mcp"),
    setTextCall(STAGE, "understudy-on-stage", encodeOnStage({ member: "u1.scribe.understudy.eth", term: 3, since: 1, reason: "r" })),
  ]],
});

function setup(clientChain: number, signerChain = clientChain) {
  const c = provider(clientChain);
  const s = provider(signerChain);
  return {
    client: createClient({ transport: c.transport }),
    signer: createWalletClient({ account, transport: s.transport }),
    broadcasted: () => c.broadcasted() || s.broadcasted(),
  };
}

describe("sendTx mainnet go-gate", () => {
  const tx = { to: RESOLVER, data: takeover, label: "takeStage test" } as const;

  it("refuses mainnet with no gate, and never reaches the broadcast path", async () => {
    const { client, signer, broadcasted } = setup(1);
    await expect(sendTx(client, signer, tx)).rejects.toBeInstanceOf(MainnetNotApproved);
    expect(broadcasted()).toBe(false);
  });

  it("refuses mainnet when the gate says no or throws", async () => {
    for (const gate of [async () => false, async () => { throw new Error("stdin closed"); }]) {
      const { client, signer, broadcasted } = setup(1);
      await expect(sendTx(client, signer, tx, { mainnetGo: gate })).rejects.toBeInstanceOf(MainnetNotApproved);
      expect(broadcasted()).toBe(false);
    }
  });

  it("treats only a literal true as go", async () => {
    const { client, signer, broadcasted } = setup(1);
    const gate = (async () => "go") as unknown as () => Promise<boolean>;
    await expect(sendTx(client, signer, tx, { mainnetGo: gate })).rejects.toBeInstanceOf(MainnetNotApproved);
    expect(broadcasted()).toBe(false);
  });

  it("shows the decoded plan, and broadcasts only after go", async () => {
    const { client, signer, broadcasted } = setup(1);
    const plans: MainnetPlan[] = [];
    await expect(
      sendTx(client, signer, tx, { mainnetGo: async (p) => (plans.push(p), true) }),
    ).rejects.toThrow(); // the mock refuses to actually send
    expect(broadcasted()).toBe(true);
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({ chainId: 1, from: account.address, to: RESOLVER, data: takeover, label: "takeStage test" });
    expect(plans[0]!.decoded[0]).toBe("multicall (2 calls):");
    expect(plans[0]!.decoded[1]).toContain(`setText(name="${STAGE}"`);
    expect(plans[0]!.decoded[1]).toContain('key="agent-endpoint[mcp]"');
  });

  it("does not gate Sepolia", async () => {
    const { client, signer, broadcasted } = setup(SEPOLIA_ID);
    let asked = false;
    await expect(sendTx(client, signer, tx, { mainnetGo: async () => ((asked = true), false) })).rejects.toThrow();
    expect(asked).toBe(false);
    expect(broadcasted()).toBe(true);
  });

  it("refuses when the signer and the read client are on different chains", async () => {
    for (const [c, s] of [[SEPOLIA_ID, 1], [1, SEPOLIA_ID]] as const) {
      const { client, signer, broadcasted } = setup(c, s);
      await expect(sendTx(client, signer, tx, { mainnetGo: async () => true })).rejects.toThrow(/signer is on chain .* but reads are on chain/);
      expect(broadcasted()).toBe(false);
    }
  });

  it("refuses chains outside the briefing table", async () => {
    const { client, signer, broadcasted } = setup(8453);
    await expect(sendTx(client, signer, tx, { mainnetGo: async () => true })).rejects.toThrow(/briefing/);
    expect(broadcasted()).toBe(false);
  });
});

describe("describeCall", () => {
  it("expands the setter inside grantSetterRoles and shows role bitmaps in hex", () => {
    const grant = encodeFunctionData({
      abi: permissionedResolverAbi,
      functionName: "grantSetterRoles",
      args: [setTextCall(STAGE, "understudy-on-stage", ""), account.address],
    });
    expect(describeCall(grant)).toEqual([
      `grantSetterRoles(setter ↓, account=${account.address})`,
      `  setText(name="${STAGE}" (${dnsEncode(STAGE)}), key="understudy-on-stage", value="")`,
    ]);
    const root = encodeFunctionData({ abi: permissionedResolverAbi, functionName: "grantRootRoles", args: [1n << 24n, account.address] });
    expect(describeCall(root)).toEqual([`grantRootRoles(roleBitmap=0x1000000, account=${account.address})`]);
  });

  it("says plainly when calldata is not decodable", () => {
    expect(describeCall("0xdeadbeef00")[0]).toMatch(/not decodable.*0xdeadbeef/);
  });
});
