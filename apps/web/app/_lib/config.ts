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

export type WebConfig = {
  stage: string;
  rpcUrl: string;
  logsRpcUrl: string;
  upstash: UpstashCreds | undefined;
  killSecret: string | undefined;
  cooldownSeconds: number;
  /** USDC on Base Sepolia (the payment-preference asset), only to label amounts in the call log. */
  usdcBaseSepolia: string | undefined;
};

export function webConfig(env: Record<string, string | undefined> = process.env): WebConfig {
  const ns = env.ENS_NAMESPACE || "understudy";
  const cooldown = Number(env.PLUG_COOLDOWN_SECONDS || 180);
  return {
    stage: env.STAGE_NAME || `scribe.${ns}.eth`,
    rpcUrl: env.SEPOLIA_RPC_URL || PUBLIC_SEPOLIA,
    logsRpcUrl: env.SEPOLIA_LOGS_RPC_URL || PUBLIC_SEPOLIA,
    upstash: upstashFromEnv(env),
    killSecret: env.CAST_KILL_SECRET || undefined,
    cooldownSeconds: Number.isFinite(cooldown) && cooldown >= 30 ? Math.floor(cooldown) : 180,
    usdcBaseSepolia: env.USDC_BASE_SEPOLIA || undefined,
  };
}
