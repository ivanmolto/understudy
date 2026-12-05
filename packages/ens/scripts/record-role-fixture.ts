/**
 * Records the on-chain evidence that test/roles.test.ts checks ROLE, adminOf, ROOT_RESOURCE, keyResource and
 * CAST_KEYS against: the EACRolesChanged logs of role txs on the Sepolia stage resolver, plus eth_call
 * results of the resolver's own ROOT_RESOURCE() and decodeSetter(). Read-only: no keys, no broadcasts.
 *
 *   pnpm --filter @understudy/ens fixture:roles       (SEPOLIA_RPC_URL optional; defaults to a public RPC)
 */
import { writeFileSync } from "node:fs";
import {
  createPublicClient,
  encodeFunctionData,
  getAddress,
  http,
  parseAbi,
  toHex,
  type Hex,
} from "viem";
import { sepolia } from "viem/chains";
import { packetToBytes } from "viem/ens";
import { EAC_ROLES_CHANGED_TOPIC } from "../test/role-events.js";

const OUT = new URL("../test/fixtures/sepolia-roles.json", import.meta.url);
const STAGE_NAME = "scribe.understudy.eth";

/** T0 txs (notes/LOG.md), all sent by the owner straight to the stage's PermissionedResolver. */
const TXS = {
  grantCastSetText:
    "0x28e89c5252969a1bfc8bce0e5402e4bbb12e727bf7e521d488d5148837c0a197",
  revokeCastB:
    "0x7a3f2bdbf49e953a43f27466016b0a693d80725c32e8fad530875e9e02273ac8",
  grantSetDataProofKey:
    "0xe60922ba6395dbbc91779b59fd04969a85dceeefd884618d23bc4993366fad61",
  grantRootSetDataAdmin:
    "0x32fea0b77232518aca91d541ae3ed9649d05a8fe1c8508cb5618f5d70a13e5d6",
  retireSpike:
    "0x83eb068bc34b48995891ca176ead351d1629bb967d486880f89f73ac632d233d",
} as const satisfies Record<string, Hex>;

const resolverAbi = parseAbi([
  "function ROOT_RESOURCE() view returns (uint256)",
  "function decodeSetter(bytes setter) pure returns (bytes arg, uint256 resource, uint256 roleBitmap)",
  "function setText(bytes name, string key, string value)",
  "function setData(bytes name, string key, bytes value)",
  "function setAddress(bytes name, uint256 coinType, bytes addressBytes)",
]);

const client = createPublicClient({
  chain: sepolia,
  transport: http(
    process.env.SEPOLIA_RPC_URL ||
      "https://ethereum-sepolia-rpc.publicnode.com",
  ),
});

const txs: Record<string, unknown> = {};
let resolver: Hex | undefined;
for (const [label, hash] of Object.entries(TXS)) {
  const receipt = await client.getTransactionReceipt({ hash });
  if (receipt.status !== "success" || !receipt.to)
    throw new Error(`${label}: tx ${hash} did not succeed`);
  const to = getAddress(receipt.to);
  if (resolver && resolver !== to)
    throw new Error(
      `${label}: sent to ${to}, expected the stage resolver ${resolver}`,
    );
  resolver = to;
  txs[label] = {
    hash,
    blockNumber: Number(receipt.blockNumber),
    logs: receipt.logs
      .filter((l) => l.topics[0] === EAC_ROLES_CHANGED_TOPIC)
      .map(({ address, topics, data }) => ({
        address: getAddress(address),
        topics,
        data,
      })),
  };
}
if (!resolver) throw new Error("no txs");

const blockNumber = await client.getBlockNumber();
const call = async (data: Hex) => {
  const { data: result } = await client.call({
    to: resolver,
    data,
    blockNumber,
  });
  if (!result)
    throw new Error(`empty eth_call result for ${data.slice(0, 10)}`);
  return { calldata: data, result };
};
const name = toHex(packetToBytes(STAGE_NAME));
const setter = (data: Hex) =>
  call(
    encodeFunctionData({
      abi: resolverAbi,
      functionName: "decodeSetter",
      args: [data],
    }),
  );

const fixture = {
  note: "Recorded from Sepolia by scripts/record-role-fixture.ts. Re-run it to refresh; do not edit by hand.",
  chainId: sepolia.id,
  resolver,
  stageName: STAGE_NAME,
  txs,
  calls: {
    blockNumber: Number(blockNumber),
    rootResource: await call(
      encodeFunctionData({ abi: resolverAbi, functionName: "ROOT_RESOURCE" }),
    ),
    decodeSetter: {
      setText: await setter(
        encodeFunctionData({
          abi: resolverAbi,
          functionName: "setText",
          args: [name, "agent-endpoint[mcp]", ""],
        }),
      ),
      setData: await setter(
        encodeFunctionData({
          abi: resolverAbi,
          functionName: "setData",
          args: [name, "payment-preference", "0x"],
        }),
      ),
      setAddress: await setter(
        encodeFunctionData({
          abi: resolverAbi,
          functionName: "setAddress",
          args: [name, 60n, "0x"],
        }),
      ),
    },
  },
};

writeFileSync(OUT, `${JSON.stringify(fixture, null, 2)}\n`);
console.log(
  `wrote ${OUT.pathname} (resolver ${resolver}, eth_calls at block ${blockNumber})`,
);
