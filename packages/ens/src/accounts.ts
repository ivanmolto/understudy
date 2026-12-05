/**
 * ENSIP-28 owned accounts (ensips/28.md @7f1a35f, draft). Field types are exactly the ENSIP text:
 *   Consent { bytes32 node; uint256 accountChainId; address account; uint256 expiresAt }
 *   domain  { name: "ENS Name Owned Accounts", version: "1", chainId: <chain the name's records are on> }
 *   (no verifyingContract)
 * An owned account is NEVER a payment address: payments use payment-preference + addr(coinType) only.
 */
import {
  concatHex,
  decodeAbiParameters,
  encodeAbiParameters,
  getAddress,
  hashTypedData,
  hexToBytes,
  isAddressEqual,
  padHex,
  recoverAddress,
  sliceHex,
  zeroAddress,
  type Address,
  type Client,
  type Hex,
  type LocalAccount,
} from "viem";
import { getCode, readContract } from "viem/actions";
import { namehash } from "viem/ens";
import { erc1271Abi } from "./abi.js";

export const ACCOUNTS_CHAINS_KEY = "accounts-chains";

const chainIdText = (chainId: number | bigint) => {
  const id = BigInt(chainId);
  if (id <= 0n) throw new Error("chain id must be positive");
  return id.toString(10);
};

/** `accounts[<chain-id>]`, chain id base-10 without leading zeros. */
export const accountsKey = (chainId: number | bigint) => `accounts[${chainIdText(chainId)}]`;

/** `accounts[<chain-id>][<account lowercase hex>]`. */
export const proofKey = (chainId: number | bigint, account: Address) =>
  `${accountsKey(chainId)}[${getAddress(account).toLowerCase()}]`;

// ---------- account list: consecutive 32-byte words, address in the low 20 bytes ----------

export function encodeAccountList(accounts: readonly Address[]): Hex {
  if (accounts.length === 0) return "0x";
  return concatHex(accounts.map((a) => padHex(getAddress(a).toLowerCase() as Hex, { size: 32 })));
}

export type Decoded<T> = { ok: true; value: T } | { ok: false; reason: string };

export function decodeAccountList(value: Hex): Decoded<Address[]> {
  const n = (value.length - 2) / 2;
  if (!Number.isInteger(n) || n % 32 !== 0) return { ok: false, reason: `length ${n} is not a multiple of 32` };
  const out: Address[] = [];
  for (let i = 0; i < n; i += 32) {
    const word = sliceHex(value, i, i + 32);
    if (BigInt(sliceHex(word, 0, 12)) !== 0n) return { ok: false, reason: `word ${i / 32} has non-zero high bytes` };
    out.push(getAddress(sliceHex(word, 12, 32)));
  }
  return { ok: true, value: out };
}

/** Why a chain id list is unusable as `accounts-chains` (zero or repeated ids), or undefined if it is fine. */
function badChainIds(chainIds: readonly bigint[]): string | undefined {
  const seen = new Set<bigint>();
  for (const [i, c] of chainIds.entries()) {
    if (c <= 0n) return `chain id ${i} is zero`;
    if (seen.has(c)) return `chain id ${c} is listed twice`;
    seen.add(c);
  }
  return undefined;
}

/** `accounts-chains` = abi.encode(uint256 chainId1, uint256 chainId2, ...). Ids must be non-zero and distinct. */
export function encodeAccountsChains(chainIds: readonly bigint[]): Hex {
  const bad = badChainIds(chainIds);
  if (bad) throw new Error(`invalid accounts-chains: ${bad}`);
  if (chainIds.length === 0) return "0x";
  return concatHex(chainIds.map((c) => padHex(`0x${c.toString(16)}`, { size: 32 })));
}

/** A zero or repeated chain id makes the whole record malformed (surfaced, never repaired). */
export function decodeAccountsChains(value: Hex): Decoded<bigint[]> {
  const n = (value.length - 2) / 2;
  if (!Number.isInteger(n) || n % 32 !== 0) return { ok: false, reason: `length ${n} is not a multiple of 32` };
  const out: bigint[] = [];
  for (let i = 0; i < n; i += 32) out.push(BigInt(sliceHex(value, i, i + 32)));
  const bad = badChainIds(out);
  return bad ? { ok: false, reason: bad } : { ok: true, value: out };
}

// ---------- proof record: abi.encode(uint256 expiresAt, bytes signature) ----------

export type Proof = { expiresAt: bigint; signature: Hex };

export const encodeProof = ({ expiresAt, signature }: Proof): Hex =>
  encodeAbiParameters([{ type: "uint256" }, { type: "bytes" }], [expiresAt, signature]);

export function decodeProof(value: Hex): Decoded<Proof> {
  if (value === "0x") return { ok: false, reason: "proof record absent or empty" };
  try {
    const [expiresAt, signature] = decodeAbiParameters([{ type: "uint256" }, { type: "bytes" }], value);
    return { ok: true, value: { expiresAt, signature } };
  } catch (e) {
    return { ok: false, reason: `proof is not abi.encode(uint256, bytes): ${(e as Error).message.split("\n")[0]}` };
  }
}

// ---------- consent message ----------

export const CONSENT_DOMAIN_NAME = "ENS Name Owned Accounts";
export const CONSENT_DOMAIN_VERSION = "1";
export const CONSENT_TYPES = {
  Consent: [
    { name: "node", type: "bytes32" },
    { name: "accountChainId", type: "uint256" },
    { name: "account", type: "address" },
    { name: "expiresAt", type: "uint256" },
  ],
} as const;

/** "valid for at most the two years preceding it": two calendar years, leap day included. */
export const MAX_CONSENT_WINDOW = 731n * 24n * 3600n;

export type ConsentParams = {
  /** The chain the name's records are on (domain chainId): 11155111 for the Sepolia stage. */
  recordsChainId: number | bigint;
  /** ENS name whose records list the account (node = namehash(name)). */
  name: string;
  /** The chain the listed account is on (the `<chain-id>` of the record key). */
  accountChainId: number | bigint;
  account: Address;
  expiresAt: bigint;
};

export const consentTypedData = (p: ConsentParams) =>
  ({
    domain: { name: CONSENT_DOMAIN_NAME, version: CONSENT_DOMAIN_VERSION, chainId: BigInt(p.recordsChainId) },
    types: CONSENT_TYPES,
    primaryType: "Consent",
    message: {
      node: namehash(p.name),
      accountChainId: BigInt(p.accountChainId),
      account: getAddress(p.account),
      expiresAt: p.expiresAt,
    },
  }) as const;

export const consentDigest = (p: ConsentParams): Hex => hashTypedData(consentTypedData(p));

export const nowSeconds = () => BigInt(Math.floor(Date.now() / 1000));

/**
 * The listed account signs its own consent. For the cast this is the fresh hot wallet, which hands the bundle to
 * the Stage Manager; the Stage Manager never signs consent for anyone.
 */
export async function signConsent(
  signer: LocalAccount,
  p: Omit<ConsentParams, "account">,
): Promise<ConsentParams & Proof & { proof: Hex }> {
  if (!signer.signTypedData) throw new Error("signer cannot sign typed data");
  const params = { ...p, account: signer.address };
  const timing = checkProofTiming(p.expiresAt, nowSeconds());
  if (timing) throw new Error(`refusing to sign: ${timing}`);
  const signature = await signer.signTypedData(consentTypedData(params));
  return { ...params, signature, proof: encodeProof({ expiresAt: p.expiresAt, signature }) };
}

/** ENSIP-28 verification step 3. Returns the reason the proof is rejected, or undefined if its timing is fine. */
export function checkProofTiming(expiresAt: bigint, now: bigint): string | undefined {
  if (expiresAt === 0n) return "expiresAt is zero";
  if (now >= expiresAt) return `expired at ${expiresAt} (now ${now})`;
  if (expiresAt - now > MAX_CONSENT_WINDOW) return `expiresAt ${expiresAt} is more than two years ahead`;
  return undefined;
}

export type ConsentCheck = { ok: true; expiresAt: bigint; via: "ecrecover" | "erc1271" } | { ok: false; reason: string };

/**
 * ENSIP-28 verification steps 3–4 for ONE account. `proof` is the raw record value or a decoded proof.
 * `accountClient` must be connected to the account's chain (`accountChainId`): with it, an account that has code is
 * checked through ERC-1271 first, as the ENSIP requires. Without it the account is checked by ecrecover only, which is
 * right for the cast's hot wallets (fresh EOAs) and fails closed for contract accounts.
 * `accountBlockNumber` pins the code and ERC-1271 reads to a block on the ACCOUNT's chain (resolveStage passes its own
 * block when the account chain is the records chain); omitted, they read at latest.
 */
export async function verifyConsent(args: {
  recordsChainId: number | bigint;
  name: string;
  accountChainId: number | bigint;
  account: Address;
  proof: Hex | Proof;
  now?: bigint;
  accountClient?: Client;
  accountBlockNumber?: bigint;
}): Promise<ConsentCheck> {
  const decoded = typeof args.proof === "string" ? decodeProof(args.proof) : { ok: true as const, value: args.proof };
  if (!decoded.ok) return decoded;
  const { expiresAt, signature } = decoded.value;
  if (hexToBytes(signature).length === 0) return { ok: false, reason: "signature is empty" };
  const timing = checkProofTiming(expiresAt, args.now ?? nowSeconds());
  if (timing) return { ok: false, reason: timing };

  const digest = consentDigest({ ...args, expiresAt });
  if (args.accountClient) {
    const blockNumber = args.accountBlockNumber;
    const code = await getCode(args.accountClient, { address: args.account, blockNumber });
    if (code && code !== "0x") {
      try {
        const magic = await readContract(args.accountClient, {
          address: args.account,
          abi: erc1271Abi,
          functionName: "isValidSignature",
          args: [digest, signature],
          blockNumber,
        });
        return magic === "0x1626ba7e"
          ? { ok: true, expiresAt, via: "erc1271" }
          : { ok: false, reason: `ERC-1271 returned ${magic}` };
      } catch (e) {
        return { ok: false, reason: `ERC-1271 call failed: ${(e as Error).message.split("\n")[0]}` };
      }
    }
  }
  let recovered: Address;
  try {
    recovered = await recoverAddress({ hash: digest, signature });
  } catch (e) {
    return { ok: false, reason: `bad signature: ${(e as Error).message.split("\n")[0]}` };
  }
  if (isAddressEqual(recovered, zeroAddress) || !isAddressEqual(recovered, args.account)) {
    return { ok: false, reason: `signature recovers to ${recovered}, not ${getAddress(args.account)}` };
  }
  return { ok: true, expiresAt, via: "ecrecover" };
}
