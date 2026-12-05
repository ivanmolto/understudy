import {
  decodeFunctionResult,
  encodeFunctionData,
  getAddress,
  toHex,
  type Address,
  type Client,
  type Hex,
} from "viem";
import { getChainId, readContract } from "viem/actions";
import { namehash, packetToBytes } from "viem/ens";
import { profileAbi, universalResolverAbi } from "./abi.js";
import { networkByChainId, type Network } from "./networks.js";

/** DNS wire-format name, as ENSv2 setters and UniversalResolverV2 take it. */
export const dnsEncode = (name: string): Hex => toHex(packetToBytes(name));

export type ReadOpts = { blockNumber?: bigint };

/** The briefing network the client is connected to (a Sepolia fork reports 11155111 and maps to Sepolia). */
export async function networkOf(client: Client): Promise<Network> {
  return networkByChainId(client.chain?.id ?? (await getChainId(client)));
}

/** UniversalResolverV2.resolve(name, profile calldata) → the resolver's raw answer. */
async function urResolve(client: Client, name: string, data: Hex, opts: ReadOpts): Promise<Hex> {
  const network = await networkOf(client);
  const [result] = await readContract(client, {
    address: network.universalResolver,
    abi: universalResolverAbi,
    functionName: "resolve",
    args: [dnsEncode(name), data],
    blockNumber: opts.blockNumber,
  });
  return result;
}

/** Reads go through UniversalResolverV2, like any client would. Unset records read as "" / "0x". */
export async function readText(client: Client, name: string, key: string, opts: ReadOpts = {}): Promise<string> {
  const data = encodeFunctionData({ abi: profileAbi, functionName: "text", args: [namehash(name), key] });
  return decodeFunctionResult({ abi: profileAbi, functionName: "text", data: await urResolve(client, name, data, opts) });
}

export async function readData(client: Client, name: string, key: string, opts: ReadOpts = {}): Promise<Hex> {
  const data = encodeFunctionData({ abi: profileAbi, functionName: "data", args: [namehash(name), key] });
  return decodeFunctionResult({ abi: profileAbi, functionName: "data", data: await urResolve(client, name, data, opts) });
}

export async function readAddr(client: Client, name: string, coinType: bigint, opts: ReadOpts = {}): Promise<Hex> {
  const data = encodeFunctionData({ abi: profileAbi, functionName: "addr", args: [namehash(name), coinType] });
  return decodeFunctionResult({ abi: profileAbi, functionName: "addr", data: await urResolve(client, name, data, opts) });
}

/** The resolver UniversalResolverV2 finds for `name`: the stage's own PermissionedResolver proxy. */
export async function findResolver(client: Client, name: string, opts: ReadOpts = {}): Promise<Address> {
  const network = await networkOf(client);
  const [resolver] = await readContract(client, {
    address: network.universalResolver,
    abi: universalResolverAbi,
    functionName: "findResolver",
    args: [dnsEncode(name)],
    blockNumber: opts.blockNumber,
  });
  return getAddress(resolver);
}
