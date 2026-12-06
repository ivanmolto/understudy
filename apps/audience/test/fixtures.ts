import { namehash } from "viem/ens";
import { getAddress, type Address } from "viem";
import { NETWORKS, evmInterop, type AgentContext, type StageView } from "@understudy/ens";

export const STAGE = "scribe.understudy.eth";
export const USDC: Address = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
export const TREASURY: Address = getAddress("0x4aaf000000000000000000000000000000000b64");
export const ROGUE: Address = getAddress("0x00000000000000000000000000000000000bad00");
export const ENDPOINT = "https://u1.example/mcp";
export const CAST = [
  { member: `lead.${STAGE}`, priority: 0 },
  { member: `u1.${STAGE}`, priority: 1 },
  { member: `u2.${STAGE}`, priority: 2 },
];
/** The consent expiry every listed fixture wallet has (and that fixture endorsements sign). */
export const LISTED_UNTIL = 9_999_999_999n;

export const ROLE: AgentContext = {
  version: 1,
  name: "Scribe",
  description: "Briefs a page.",
  prompt: "p",
  promptHash: "0x00",
  tools: [{ name: "brief", description: "Brief one page.", input: { url: "https URL" }, price: { amount: "10000", decimals: 6, symbol: "USDC" } }],
};

/** A StageView as resolveStage would return it, with the given hot wallets listed and verified. */
export function stageView(over: { listed?: Address[]; endpoint?: string; payTo?: Address; block?: bigint; role?: AgentContext; preference?: StageView["payment"]["preference"] } = {}): StageView {
  const listed = over.listed ?? [];
  const endpoint = over.endpoint ?? ENDPOINT;
  return {
    name: STAGE,
    node: namehash(STAGE),
    network: NETWORKS.sepolia,
    resolver: "0x0000000000000000000000000000000000000001",
    blockNumber: over.block ?? 100n,
    context: { raw: "{}", role: { ok: true, value: over.role ?? ROLE } },
    endpoints: {
      mcp: { ok: true, url: endpoint },
      a2a: { ok: true, url: undefined },
      web: { ok: true, url: "https://understudy.show" },
    } as StageView["endpoints"],
    onStage: { ok: true, value: { member: `u1.${STAGE}`, term: 4, since: 1, reason: "r" }, raw: "{}" },
    cast: { ok: true, value: CAST, raw: JSON.stringify(CAST) },
    payment: {
      raw: "0x",
      preference: over.preference ?? { ok: true, entries: [evmInterop(84532n, USDC)] },
      payees: [{ chainId: 84532n, coinType: 0x80000000n | 84532n, address: over.payTo ?? TREASURY }],
    },
    ownedAccounts: [
      {
        chainId: 11155111n,
        list: { ok: true, value: listed },
        accounts: listed.map((account) => ({ account, check: { ok: true as const, expiresAt: LISTED_UNTIL, via: "ecrecover" as const } })),
      },
    ],
    accountsChains: { ok: true, value: [] },
    registrations: [],
  };
}
