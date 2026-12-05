import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  createWalletClient,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionData,
  http,
  keccak256,
  parseAbi,
  toBytes,
  toHex,
  type Abi,
  type Address,
  type Hex,
  type PrivateKeyAccount,
} from "viem";
import { sepolia } from "viem/chains";
import { namehash, packetToBytes } from "viem/ens";
import { env } from "./env.js";
import { log, txLink } from "./log.js";

/** Briefing address table, Sepolia column (verified against ensdomains/contracts-v2@07e55a05 deployments/sepolia). */
export const ADDR = {
  ethRegistry: "0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4",
  universalResolver: "0x24e1d8e068620b647ca097f961a61055f4f42d72",
  verifiableFactory: "0xda70306c98e97ece36f997a21368e53298572991",
  permissionedResolverImpl: "0x115eb53f0c60696633855f90b138178fb40b2b2c",
  userRegistryImpl: "0x9bd8a88719068d09ecee662f36c0e3856708366a",
  ethRegistrar: "0xf633e7fc17e2bbe0d0965d18ec1821dcb754a3d3",
} as const satisfies Record<string, Address>;

export const SEPOLIA_CHAIN_ID = 11155111;
export const BASE_SEPOLIA_CHAIN_ID = 84532;

/** PermissionedResolverLib roles (admin = role << 128). */
export const RROLE = {
  SET_ADDRESS: 1n << 0n,
  SET_TEXT: 1n << 4n,
  SET_DATA: 1n << 24n,
  admin: (r: bigint) => r << 128n,
};
/** RegistryRolesLib roles (admin = role << 128). */
export const GROLE = {
  UNREGISTER: 1n << 12n,
  RENEW: 1n << 16n,
  SET_SUBREGISTRY: 1n << 20n,
  SET_RESOLVER: 1n << 24n,
  CAN_TRANSFER_ADMIN: (1n << 28n) << 128n,
  admin: (r: bigint) => r << 128n,
};
/** Every role and admin role (one bit per nybble), as ens-cli uses for a fresh proxy's owner. */
export const ALL_ROLES = BigInt(`0x${"1".repeat(64)}`);

/** Owner bitmap for the stage subname token (ens-cli default). Nobody else gets registry roles. */
export const OWNER_SUBNAME_ROLES = (() => {
  const base = GROLE.UNREGISTER | GROLE.RENEW | GROLE.SET_SUBREGISTRY | GROLE.SET_RESOLVER;
  return base | GROLE.admin(base) | GROLE.CAN_TRANSFER_ADMIN;
})();

/** The only keys cast members may write (CLAUDE.md). */
export const CAST_KEYS = ["agent-endpoint[mcp]", "agent-endpoint[a2a]", "understudy-on-stage"] as const;

export const pub = createPublicClient({ chain: sepolia, transport: http(env.rpc()) });
export const walletOf = (account: PrivateKeyAccount) =>
  createWalletClient({ account, chain: sepolia, transport: http(env.rpc()) });

export const dns = (name: string): Hex => toHex(packetToBytes(name));
export const keyResource = (key: string): bigint => BigInt(keccak256(toBytes(key)));
export const saltFor = (kind: string, name: string): bigint =>
  BigInt(
    keccak256(
      encodeAbiParameters(
        [{ type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }],
        [keccak256(toBytes(kind)), namehash(name), 0n],
      ),
    ),
  );

export type Call = { address: Address; abi: Abi; functionName: string; args: readonly unknown[] };

/** Simulate, send, wait; log the tx hash to notes/LOG.md. Throws if the tx reverts. */
export async function send(account: PrivateKeyAccount, call: Call, label: string) {
  const { request } = await pub.simulateContract({ account, ...(call as any) });
  const hash = await walletOf(account).writeContract(request as any);
  const receipt = await pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`${label}: tx reverted ${hash}`);
  log(`✅ ${label} — ${account.address} — ${txLink(hash)}`);
  return receipt;
}

function revertName(e: unknown): string {
  if (e instanceof BaseError) {
    const r = e.walk((x) => x instanceof ContractFunctionRevertedError);
    if (r instanceof ContractFunctionRevertedError) return r.data?.errorName ?? r.reason ?? r.shortMessage;
    return e.shortMessage;
  }
  return String(e);
}

/** Prove a refusal by simulation (eth_call from that account): it must revert. */
export async function expectRevert(account: Address, call: Call, label: string): Promise<string> {
  try {
    await pub.simulateContract({ account, ...(call as any) });
  } catch (e) {
    const name = revertName(e);
    log(`❌ (as expected) ${label} — from ${account} — reverted: ${name}`);
    return name;
  }
  throw new Error(`UNEXPECTED SUCCESS: ${label} from ${account} would have gone through`);
}

/**
 * Broadcast a call that must revert, so the refusal is visible on Etherscan (costs a little gas).
 * Simulates first (the revert name comes from there), then sends with a fixed gas limit, since gas estimation of a
 * reverting call fails. Throws if the tx is mined successfully.
 */
export async function sendExpectingRevert(account: PrivateKeyAccount, call: Call, label: string) {
  const name = await expectRevert(account.address, call, `${label} (simulated before broadcast)`);
  const data = encodeFunctionData({ abi: call.abi, functionName: call.functionName, args: call.args });
  const hash = await walletOf(account).sendTransaction({ to: call.address, data, gas: 200_000n });
  const receipt = await pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== "reverted") throw new Error(`UNEXPECTED SUCCESS on-chain: ${label} ${hash}`);
  log(`❌ (as expected, on-chain) ${label} — from ${account.address} — reverted: ${name} — ${txLink(hash)}`);
  return hash;
}

/** Prove an allowed write by simulation only (no gas). */
export async function expectAllowed(account: Address, call: Call, label: string) {
  await pub.simulateContract({ account, ...(call as any) });
  log(`✅ (simulated) ${label} — from ${account}`);
}

const profileAbi = parseAbi([
  "function text(bytes32 node, string key) view returns (string)",
  "function data(bytes32 node, string key) view returns (bytes)",
  "function addr(bytes32 node, uint256 coinType) view returns (bytes)",
]);
const urAbi = parseAbi([
  "function resolve(bytes name, bytes data) view returns (bytes, address)",
  "function findResolver(bytes name) view returns (address resolver, bytes32 node, uint256 offset)",
]);

async function urCall(name: string, fn: "text" | "data" | "addr", arg: string | bigint) {
  const data = encodeFunctionData({ abi: profileAbi, functionName: fn, args: [namehash(name), arg] as any });
  const [result] = await pub.readContract({
    address: ADDR.universalResolver,
    abi: urAbi,
    functionName: "resolve",
    args: [dns(name), data],
  });
  return decodeFunctionResult({ abi: profileAbi, functionName: fn, data: result }) as unknown;
}

/** Reads go through UniversalResolverV2, like any client would. */
export const read = {
  text: (name: string, key: string) => urCall(name, "text", key) as Promise<string>,
  data: (name: string, key: string) => urCall(name, "data", key) as Promise<Hex>,
  addr: (name: string, coinType: bigint) => urCall(name, "addr", coinType) as Promise<Hex>,
  resolver: async (name: string) =>
    (await pub.readContract({ address: ADDR.universalResolver, abi: urAbi, functionName: "findResolver", args: [dns(name)] }))[0],
};

export const hasCode = async (a: Address) => ((await pub.getCode({ address: a })) ?? "0x") !== "0x";
export const hex = (n: bigint) => `0x${n.toString(16)}`;
