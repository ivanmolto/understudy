import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { decodeFunctionResult, parseAbi, type Hex } from "viem";
import {
  CAST_KEYS,
  ROLE,
  ROOT_RESOURCE,
  adminOf,
  keyResource,
} from "../src/index.js";
import { decodeRolesChanged, type RawLog } from "./role-events.js";

/**
 * Every expectation below comes from the Sepolia stage resolver, not from src/roles.ts:
 * raw EACRolesChanged logs of role txs, and eth_call results of its ROOT_RESOURCE() and decodeSetter().
 * Recorded by scripts/record-role-fixture.ts; each tx hash can be checked on Etherscan.
 */
type Call = { calldata: Hex; result: Hex };
type Fixture = {
  resolver: Hex;
  txs: Record<
    | "grantCastSetText"
    | "revokeCastB"
    | "grantSetDataProofKey"
    | "grantRootSetDataAdmin"
    | "retireSpike",
    { hash: Hex; logs: RawLog[] }
  >;
  calls: {
    rootResource: Call;
    decodeSetter: Record<"setText" | "setData" | "setAddress", Call>;
  };
};
const fx: Fixture = JSON.parse(
  readFileSync(
    new URL("./fixtures/sepolia-roles.json", import.meta.url),
    "utf8",
  ),
);

const resolverAbi = parseAbi([
  "function ROOT_RESOURCE() view returns (uint256)",
  "function decodeSetter(bytes setter) pure returns (bytes arg, uint256 resource, uint256 roleBitmap)",
]);
const decodeSetter = (c: Call) => {
  const [, resource, roleBitmap] = decodeFunctionResult({
    abi: resolverAbi,
    functionName: "decodeSetter",
    data: c.result,
  });
  return { resource, roleBitmap };
};
const events = (tx: keyof Fixture["txs"]) => {
  const logs = fx.txs[tx].logs;
  for (const l of logs)
    expect(l.address, `${tx} log not from the stage resolver`).toBe(
      fx.resolver,
    );
  return logs.map(decodeRolesChanged);
};

describe("role bits match the deployed PermissionedResolver", () => {
  it("decodeSetter on-chain maps setText, setData and setAddress to ROLE", () => {
    expect(decodeSetter(fx.calls.decodeSetter.setText).roleBitmap).toBe(
      ROLE.SET_TEXT,
    );
    expect(decodeSetter(fx.calls.decodeSetter.setData).roleBitmap).toBe(
      ROLE.SET_DATA,
    );
    expect(decodeSetter(fx.calls.decodeSetter.setAddress).roleBitmap).toBe(
      ROLE.SET_ADDRESS,
    );
  });

  it("per-key setter resources are keccak256(key), as decodeSetter computes them", () => {
    expect(decodeSetter(fx.calls.decodeSetter.setText).resource).toBe(
      keyResource("agent-endpoint[mcp]"),
    );
    expect(decodeSetter(fx.calls.decodeSetter.setData).resource).toBe(
      keyResource("payment-preference"),
    );
  });

  it("ROOT_RESOURCE matches the resolver's ROOT_RESOURCE()", () => {
    expect(
      decodeFunctionResult({
        abi: resolverAbi,
        functionName: "ROOT_RESOURCE",
        data: fx.calls.rootResource.result,
      }),
    ).toBe(ROOT_RESOURCE);
  });
});

describe("T0's on-chain grants are the bitmaps T3 expects", () => {
  it("grantSetterRoles(setText) gave each cast key exactly 0x10 on exactly the three CAST_KEYS", () => {
    const ev = events("grantCastSetText");
    expect(ev).toHaveLength(6);
    for (const e of ev) {
      expect(e.oldRoleBitmap).toBe(0n);
      expect(e.newRoleBitmap).toBe(ROLE.SET_TEXT);
      expect(e.newRoleBitmap).toBe(0x10n);
    }
    const accounts = [...new Set(ev.map((e) => e.account))];
    expect(accounts).toHaveLength(2);
    const castResources = CAST_KEYS.map(keyResource).sort();
    for (const account of accounts) {
      expect(
        ev
          .filter((e) => e.account === account)
          .map((e) => e.resource)
          .sort(),
      ).toEqual(castResources);
    }
  });

  it("revokeRoles took SET_TEXT on agent-endpoint[mcp] back to 0x0 and nothing else", () => {
    const [e, ...rest] = events("revokeCastB");
    expect(rest).toHaveLength(0);
    expect(e?.resource).toBe(keyResource("agent-endpoint[mcp]"));
    expect(e?.oldRoleBitmap).toBe(ROLE.SET_TEXT);
    expect(e?.newRoleBitmap).toBe(0n);
  });

  it("a per-key setData grant is exactly 0x1000000, the bitmap the Stage Manager gets at root", () => {
    const [e] = events("grantSetDataProofKey");
    expect(e?.newRoleBitmap).toBe(ROLE.SET_DATA);
    expect(e?.newRoleBitmap).toBe(0x1000000n);
  });

  it("grantRootRoles(SET_DATA_ADMIN) lands on ROOT_RESOURCE as adminOf(SET_DATA) = 1 << 152", () => {
    const [e] = events("grantRootSetDataAdmin");
    expect(e?.resource).toBe(ROOT_RESOURCE);
    expect(e?.newRoleBitmap).toBe(adminOf(ROLE.SET_DATA));
    expect(e?.newRoleBitmap).toBe(1n << 152n);
  });

  it("after the retire, spike keys A and B are 0x0 on every cast key they were granted", () => {
    const last = new Map<string, bigint>();
    for (const tx of [
      "grantCastSetText",
      "revokeCastB",
      "retireSpike",
    ] as const) {
      for (const e of events(tx))
        last.set(`${e.account}:${e.resource}`, e.newRoleBitmap);
    }
    expect(last.size).toBe(6);
    expect([...last.values()].every((b) => b === 0n)).toBe(true);
  });
});
