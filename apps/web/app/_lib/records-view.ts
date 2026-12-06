/**
 * Pure helpers for /cast, /pay and /resolve: role bitmaps named and checked against the design, ENSIP-31 entries made
 * readable, the payment ledger totalled. No I/O (test/records-view.test.ts).
 */
import { encodeInteropAddress, evmAddress, evmChainId, type InteropAddress, type PaymentPreference } from "@understudy/ens";

const ROLE_NAMES: [bigint, string][] = [
  [1n << 0n, "SET_ADDRESS"],
  [1n << 4n, "SET_TEXT"],
  [1n << 24n, "SET_DATA"],
  [1n << 28n, "LINK"],
];

/**
 * A read error in words a visitor can act on. UniversalResolverV2 reverts `resolve` / `findResolver` when the name has
 * no resolver, i.e. it isn't registered on that network or has none set: that's `missing`, a state of the name (shown
 * calmly), not a failure of the page. On mainnet it's the expected state until the records are written there.
 */
export function explainReadError(error: string, name: string, net: "sepolia" | "mainnet"): { text: string; missing: boolean } {
  const where = net === "mainnet" ? "mainnet" : "Sepolia";
  if (/ResolverNotFound|"(resolve|findResolver)" reverted/.test(error)) {
    const live = net === "mainnet" ? " The live show — takeovers, payments, rotations — runs on Sepolia." : "";
    return { missing: true, text: `${name} isn’t on ${where} ENS: it isn’t registered there, or has no resolver.${live}` };
  }
  return { missing: false, text: `Couldn’t read ${name} on ${where}: ${error}` };
}

export const bitmapHex = (b: bigint) => `0x${b.toString(16)}`;

/** Names of the known roles in a bitmap; admin roles (role << 128) as `admin(X)`; unknown bits as hex. */
export function roleNames(bitmap: bigint): string[] {
  const out: string[] = [];
  let rest = bitmap;
  for (const [bit, name] of ROLE_NAMES) {
    if (bitmap & bit) {
      out.push(name);
      rest &= ~bit;
    }
    if (bitmap & (bit << 128n)) {
      out.push(`admin(${name})`);
      rest &= ~(bit << 128n);
    }
  }
  if (rest) out.push(`other ${bitmapHex(rest)}`);
  return out;
}

/** The design (T3 DoD): a cast key holds exactly ROLE_SET_TEXT (0x10) on each cast record and nothing at root. */
export function castKeyFindings(roles: readonly { key: string; bitmap: bigint }[]): string[] {
  const out: string[] = [];
  for (const r of roles) {
    if (r.key === "root") {
      if (r.bitmap !== 0n) out.push(`holds ${bitmapHex(r.bitmap)} at root: a cast key should hold nothing there`);
    } else if (r.bitmap !== 1n << 4n) {
      out.push(`${bitmapHex(r.bitmap)} on ${r.key}, expected exactly 0x10 (SET_TEXT)`);
    }
  }
  return out;
}

const CHAINS: Record<string, string> = {
  "1": "Ethereum",
  "8453": "Base",
  "84532": "Base Sepolia",
  "11155111": "Sepolia",
  "10": "OP Mainnet",
  "42161": "Arbitrum One",
};

export const chainLabel = (chainId: bigint | number | undefined) =>
  chainId === undefined ? "non-EVM chain" : `${CHAINS[String(chainId)] ?? "chain"} (${chainId})`;

export type PrefRow = {
  index: number;
  /** The entry's own ERC-7930 bytes. */
  hex: string;
  chainId?: bigint;
  chain: string;
  /** Token contract, or undefined for the chain's native asset (zero-length address). */
  token?: string;
  native: boolean;
};

export function prefRows(pref: PaymentPreference): PrefRow[] {
  if (!pref.ok) return [];
  return pref.entries.map((e: InteropAddress, index) => {
    const chainId = evmChainId(e);
    return {
      index,
      hex: encodeInteropAddress(e),
      chainId,
      chain: chainLabel(chainId),
      token: e.address.length ? (evmAddress(e) ?? `0x${Buffer.from(e.address).toString("hex")}`) : undefined,
      native: e.address.length === 0,
    };
  });
}

/** Sum of base-unit amounts per asset@network. */
export function ledgerTotals(rows: readonly { amount: string; asset: string; network: string; confirmed: boolean }[]) {
  const totals = new Map<string, { asset: string; network: string; confirmed: bigint; unconfirmed: bigint; count: number }>();
  for (const r of rows) {
    const k = `${r.asset.toLowerCase()}@${r.network}`;
    const t = totals.get(k) ?? { asset: r.asset, network: r.network, confirmed: 0n, unconfirmed: 0n, count: 0 };
    let v: bigint;
    try {
      v = BigInt(r.amount);
    } catch {
      continue;
    }
    if (r.confirmed) t.confirmed += v;
    else t.unconfirmed += v;
    t.count += 1;
    totals.set(k, t);
  }
  return [...totals.values()];
}

/** U+200E (a left-to-right mark ENS normalization puts after quoted text) and `{hex}` code-point notes. */
const LRM = /‎/g;
const codePoint = (hex: string) => `U+${hex.toUpperCase().padStart(4, "0")}`;

/** One character from ENSIP-15's notation: `"x"‎ {78}` (visible) or `{200D}` (invisible). */
function describeChar(quoted: string | undefined, hex: string): string {
  const cp = parseInt(hex, 16);
  if (cp === 0x20) return "a space";
  if (quoted === undefined) return `an invisible character (${codePoint(hex)})`;
  return `“${quoted}”`;
}

/**
 * ENS normalization (ENSIP-15, via viem's `normalize`) errors in plain words. Its messages are precise but carry
 * notation meant for developers: `Invalid label "a b"‎: disallowed character: " "‎ {20}`. Anything unrecognised is
 * shown with that notation stripped.
 */
export function explainNameError(message: string): string {
  const m = message.split("\n")[0]!.replace(LRM, "").trim();
  const labelled = /^Invalid label "(.*?)": (.*)$/.exec(m);
  const label = labelled?.[1];
  const rest = labelled ? labelled[2]! : m;
  const where = label === undefined ? "This name" : label === "" ? "It" : `The label “${label.replace(/\{([0-9A-F]+)\}/gi, (_, h: string) => `‹${codePoint(h)}›`)}”`;

  let why: string | undefined;
  let r: RegExpExecArray | null;
  if ((r = /^disallowed character: (?:"(.*)" )?\{([0-9A-F]+)\}$/i.exec(rest))) why = `${where} contains ${describeChar(r[1], r[2]!)}, which ENS names can’t have`;
  else if (rest === "empty label") why = "It has an empty label: two dots in a row, or a dot at the start or end";
  else if (rest === "underscore allowed only at start") why = `${where} has “_” after the start; underscores are only allowed at the start of a label`;
  else if ((r = /^illegal mixture: (.+?) \+ (.+?) "(.*)" \{([0-9A-F]+)\}$/i.exec(rest)))
    why = `${where} mixes ${r[1]} and ${r[2]} characters (${describeChar(r[3], r[4]!)}), which ENS refuses because it’s how look-alike names are made`;
  else if ((r = /^invalid label extension: "(.*)"$/.exec(rest))) why = `${where} has “--” as its 3rd and 4th characters (“${r[1]}”), which ENS reserves`;
  else if (rest === "illegal placement: leading combining mark") why = `${where} starts with a combining mark (an accent with no letter before it)`;
  else if (/^illegal placement/.test(rest)) why = `${where} has a character in a place ENS doesn’t allow (${rest.replace(/^illegal placement: /, "")})`;

  if (why) return `Not a valid ENS name. ${why}.`;
  return `Not a valid ENS name: ${m.replace(/\s*\{[0-9A-F]+\}/gi, "")}`;
}
