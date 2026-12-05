import type { Address } from "viem";

/**
 * The briefing's address table (understudy-briefing.md, "Addresses"). Only these addresses are used.
 * Token addresses are NOT here: they come from `.env` (REGISTRATION_PAYMENT_TOKEN, USDC_BASE_SEPOLIA) and are
 * passed in by the apps.
 */
export type Network = {
  key: "sepolia" | "mainnet";
  chainId: number;
  explorer: string;
  ethRegistry: Address;
  rootRegistry: Address;
  universalResolver: Address;
  verifiableFactory: Address;
  permissionedResolverImpl: Address;
  userRegistryImpl: Address;
  ethRegistrar: Address;
  erc8004Identity: Address;
  erc8004Reputation: Address;
};

export const NETWORKS = {
  sepolia: {
    key: "sepolia",
    chainId: 11155111,
    explorer: "https://sepolia.etherscan.io",
    ethRegistry: "0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4",
    rootRegistry: "0xb458d6a3a77919449d03e7a6903c26827c1ec43f",
    universalResolver: "0x24e1d8e068620b647ca097f961a61055f4f42d72",
    verifiableFactory: "0xda70306c98e97ece36f997a21368e53298572991",
    permissionedResolverImpl: "0x115eb53f0c60696633855f90b138178fb40b2b2c",
    userRegistryImpl: "0x9bd8a88719068d09ecee662f36c0e3856708366a",
    ethRegistrar: "0xf633e7fc17e2bbe0d0965d18ec1821dcb754a3d3",
    erc8004Identity: "0x8004A818BFB912233c491871b3d84c89A494BD9e",
    erc8004Reputation: "0x8004B663056A597Dffe9eCcC1965A193B7388713",
  },
  mainnet: {
    key: "mainnet",
    chainId: 1,
    explorer: "https://etherscan.io",
    ethRegistry: "0xf60aba43e1f7f3dab1186ff03b561401c9df85e2",
    rootRegistry: "0x2553c09be6447beffdb86fa622ad41fb8f77a91e",
    universalResolver: "0x06fdd07f007adac667177b46ab2eb9a75132cfd5",
    verifiableFactory: "0x77510ba162dfea3d8989e3f0928a691b345730d2",
    permissionedResolverImpl: "0x565b0f456a04ac9b48758190e90030623cff57c5",
    userRegistryImpl: "0xfaa23592aca10a6d8875b18ea86954e8eb6d8d72",
    ethRegistrar: "0xd6d8369e55c94ae8afa714e6cf7ab5be54d5cc81",
    erc8004Identity: "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432",
    // Briefing marks this one "(verify)": check on-chain before T9 uses it.
    erc8004Reputation: "0x8004BAa17C55a88189AE136b182e5fdA19dE9b63",
  },
} as const satisfies Record<string, Network>;

export const BASE_SEPOLIA_CHAIN_ID = 84532;

export function networkByChainId(chainId: number): Network {
  const n = Object.values(NETWORKS).find((x) => x.chainId === chainId);
  if (!n) throw new Error(`chain ${chainId} is not in the briefing address table`);
  return n;
}

export const txUrl = (network: Network, hash: string) => `${network.explorer}/tx/${hash}`;
