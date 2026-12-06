/**
 * Server-side configuration of understudy.show. Read only in server code (pages, route handlers): the kill secret and
 * the Upstash token never reach the browser.
 *
 * Only *where to look* is configured here (RPCs, the stage name, Upstash). What is on stage, the endpoint, the cast and
 * the call log all come from ENS and the Audience log at request time.
 */
import { upstashFromEnv, type UpstashCreds } from "@understudy/ens";

/** Public Sepolia RPC that serves eth_getLogs over wide ranges (50,000 blocks); Alchemy's free tier allows 10. */
const PUBLIC_SEPOLIA = "https://ethereum-sepolia-rpc.publicnode.com";
/** Second Sepolia RPC, used only when the first fails. Tenderly's gateway serves historical state (publicnode doesn't). */
const FALLBACK_SEPOLIA = "https://sepolia.gateway.tenderly.co";
const PUBLIC_MAINNET = "https://ethereum-rpc.publicnode.com";
const PUBLIC_BASE_SEPOLIA = "https://sepolia.base.org";

/** Which ENS deployment a page reads. Sepolia runs the live show; mainnet holds the records only (T9). */
export type NetKey = "sepolia" | "mainnet";

/**
 * Always Sepolia: mainnet was dropped (Ivan, Sun 6 Dec) — no mainnet stage name was registered, so a mainnet view
 * would only show an empty name. `?net=mainnet` from an old link falls back to Sepolia. The mainnet code paths stay
 * typed but unreachable.
 */
export function netFrom(_v: string | string[] | undefined): NetKey {
  return "sepolia";
}

export type WebConfig = {
  stage: string;
  rpcUrl: string;
  /** Tried when `rpcUrl` fails (HTTP error, network error, timeout); never for a revert. */
  rpcFallbackUrl: string;
  logsRpcUrl: string;
  upstash: UpstashCreds | undefined;
  killSecret: string | undefined;
  cooldownSeconds: number;
  /** USDC on Base Sepolia (the payment-preference asset), only to label amounts in the call log. */
  usdcBaseSepolia: string | undefined;
  /** Mainnet records (T9): the same stage name unless MAINNET_STAGE_NAME says otherwise. */
  mainnet: { stage: string; rpcUrl: string; logsRpcUrl: string };
  /** For the treasury's balance on /pay (the payment chain named in payment-preference). */
  baseSepoliaRpcUrl: string;
};

export function webConfig(env: Record<string, string | undefined> = process.env): WebConfig {
  const ns = env.ENS_NAMESPACE || "understudy";
  const cooldown = Number(env.PLUG_COOLDOWN_SECONDS || 180);
  return {
    stage: env.STAGE_NAME || `scribe.${ns}.eth`,
    rpcUrl: env.SEPOLIA_RPC_URL || PUBLIC_SEPOLIA,
    rpcFallbackUrl: env.SEPOLIA_FALLBACK_RPC_URL || FALLBACK_SEPOLIA,
    logsRpcUrl: env.SEPOLIA_LOGS_RPC_URL || PUBLIC_SEPOLIA,
    upstash: upstashFromEnv(env),
    killSecret: env.CAST_KILL_SECRET || undefined,
    cooldownSeconds: Number.isFinite(cooldown) && cooldown >= 30 ? Math.floor(cooldown) : 180,
    usdcBaseSepolia: env.USDC_BASE_SEPOLIA || undefined,
    mainnet: {
      stage: env.MAINNET_STAGE_NAME || env.STAGE_NAME || `scribe.${ns}.eth`,
      rpcUrl: env.MAINNET_RPC_URL || PUBLIC_MAINNET,
      logsRpcUrl: env.MAINNET_LOGS_RPC_URL || env.MAINNET_RPC_URL || PUBLIC_MAINNET,
    },
    baseSepoliaRpcUrl: env.BASE_SEPOLIA_RPC_URL || PUBLIC_BASE_SEPOLIA,
  };
}
