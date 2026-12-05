/**
 * The Stage Manager (plan T5): the owner's deterministic automation for ENSIP-28. Not an AI; one instance per stage.
 * It lists cast members' hot wallets (`accounts[<chainId>]` + proof keys, via `writeOwnedAccount`) when a bundle
 * carries the wallet's own consent and a current cast member's endorsement, and prunes lapsed wallets every 5 minutes.
 * Writes and prunes share ONE serial queue. Sepolia only: on mainnet the Stage Manager neither runs nor holds a role.
 *
 * Boot fails closed (exit 78) unless the RPC is Sepolia and the key holds root ROLE_SET_DATA on the stage's resolver
 * (T3's `grantStageManager`); `roles(ROOT, sm)` is logged.
 *
 * Liveness matters: members can only switch to a new hot wallet through this service, and each wallet's consent lasts
 * 2 h while members rotate every 30 min. Down for more than ~90 min, members' newest wallets lapse and clients reject
 * their answers. Run it on its own host with an always-restart policy, and watch /health (`warnings`, balance, runway).
 * Each rotation costs ≈ 1M gas on the PermissionedResolver (≈ 2.9k gas per stored byte): the balance is re-read after
 * every tx and a low balance is logged and shown.
 */
import { appendFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, formatEther, http, isAddressEqual, type PublicClient } from "viem";
import { getBalance, getChainId } from "viem/actions";
import { sepolia } from "viem/chains";
import {
  ACCOUNTS_CHAINS_KEY,
  NETWORKS,
  ROLE,
  ROOT_RESOURCE,
  accountsKey,
  createSerialQueue,
  readCastKeys,
  decodeAccountList,
  decodeAccountsChains,
  encodeProof,
  findResolver,
  nowSeconds,
  proofKey,
  pruneExpiredAccounts,
  readData,
  readRoles,
  writeOwnedAccount,
} from "@understudy/ens";
import { ConfigError, loadRootEnv, readConfig } from "./config.js";
import { StageManager } from "./manager.js";
import { createStageManagerServer } from "./server.js";

const EX_CONFIG = 78;
const NOTES_LOG = resolve(dirname(fileURLToPath(import.meta.url)), "../../../notes/LOG.md");
const LOW_BALANCE_WEI = 2_000_000_000_000_000n; // 0.002 ETH

loadRootEnv();

const log = (line: string) => console.log(`${new Date().toISOString()} [stage-manager] ${line}`);
/** Tx lines also go to notes/LOG.md on a local run (CLAUDE.md: log every tx hash); hosts have no notes/. */
const txLog = (line: string) => {
  log(line);
  if (existsSync(dirname(NOTES_LOG)) && process.env.SM_NOTES_LOG !== "0") {
    appendFileSync(NOTES_LOG, `- ${new Date().toISOString()} [T5 stage-manager] ${line}\n`);
  }
};

function stop(code: number, why: string): never {
  log(`⛔ ${why}`);
  process.exit(code);
}

async function main() {
  let cfg;
  try {
    cfg = readConfig();
  } catch (e) {
    if (e instanceof ConfigError) stop(EX_CONFIG, e.message);
    throw e;
  }
  const client = createPublicClient({ chain: sepolia, transport: http(cfg.rpcUrl) }) as PublicClient;
  const signer = createWalletClient({ account: cfg.key, chain: sepolia, transport: http(cfg.rpcUrl) });
  const sm = cfg.key.address;
  log(`booting the Stage Manager ${sm} for ${cfg.stage}`);

  const chainId = await getChainId(client);
  if (chainId !== NETWORKS.sepolia.chainId) stop(EX_CONFIG, `the RPC is chain ${chainId}: the Stage Manager runs on Sepolia only`);
  const recordsChainId = BigInt(chainId);
  const resolver = await findResolver(client, cfg.stage);
  const rootRoles = await readRoles(client, resolver, ROOT_RESOURCE, sm);
  log(`resolver ${resolver}; roles(ROOT, ${sm}) = 0x${rootRoles.toString(16)}`);
  if ((rootRoles & ROLE.SET_DATA) === 0n) stop(EX_CONFIG, `${sm} lacks root ROLE_SET_DATA on ${cfg.stage}'s resolver (T3 grantStageManager)`);
  const bootedAt = Date.now();
  let balance = await getBalance(client, { address: sm });
  log(`balance ${formatEther(balance)} ETH${balance < LOW_BALANCE_WEI ? " ⚠️ low: top up with fund-cast" : ""}`);

  const manager = new StageManager({
    stage: cfg.stage,
    recordsChainId,
    queue: createSerialQueue(),
    write: (bundle) =>
      writeOwnedAccount({ client, stageManager: signer, name: cfg.stage, bundle, maxWindowSeconds: cfg.maxWindowSeconds, log: txLog }),
    isListed: async (bundle) => {
      const [proof, list] = await Promise.all([
        readData(client, cfg.stage, proofKey(bundle.accountChainId, bundle.account)),
        readData(client, cfg.stage, accountsKey(bundle.accountChainId)),
      ]);
      const accounts = decodeAccountList(list);
      return (
        proof.toLowerCase() === encodeProof(bundle).toLowerCase() &&
        accounts.ok &&
        accounts.value.some((a) => isAddressEqual(a, bundle.account))
      );
    },
    prune: (accountChainId) => pruneExpiredAccounts({ client, stageManager: signer, name: cfg.stage, accountChainId, log: txLog }),
    pruneChains: async () => {
      const chains = decodeAccountsChains(await readData(client, cfg.stage, ACCOUNTS_CHAINS_KEY));
      if (!chains.ok) log(`⚠️ ${ACCOUNTS_CHAINS_KEY} is malformed (${chains.reason}): pruning the records chain only`);
      return [...new Set([recordsChainId, ...(chains.ok ? chains.value : [])])];
    },
    castKeys: () => readCastKeys(client, cfg.stage),
    afterTx: async () => {
      balance = await getBalance(client, { address: sm, blockTag: "latest" });
      if (balance < LOW_BALANCE_WEI) log(`⚠️ balance ${formatEther(balance)} ETH is low: top up with fund-cast`);
    },
    now: nowSeconds,
    log,
    maxWindowSeconds: cfg.maxWindowSeconds,
    minIntervalMs: cfg.minIntervalMs,
    maxPending: cfg.maxPending,
  });

  await manager.refreshCast();
  const cast = manager.state.cast;
  // Exit 1, not 78: an RPC blip at boot should be restarted by the host, not treated as bad config.
  if (!cast || "error" in cast) stop(1, `can't read the cast keys of ${cfg.stage}${cast && "error" in cast ? `: ${cast.error}` : ""}`);
  log(`cast keys (understudy-cast → addr → role on understudy-on-stage): ${cast.keys.join(", ") || "none"}`);

  /** Hours the balance lasts at the fee rate seen since boot (undefined before the first tx). */
  const runwayHours = () => {
    const spent = manager.feesWei;
    if (spent === 0n) return undefined;
    const hours = (Date.now() - bootedAt) / 3_600_000;
    return Math.round((Number(balance) / (Number(spent) / hours)) * 10) / 10;
  };

  const server = createStageManagerServer({
    stage: cfg.stage,
    manager,
    health: () => {
      const warnings: string[] = [];
      if (balance < LOW_BALANCE_WEI) warnings.push(`balance ${formatEther(balance)} ETH is low: top up with fund-cast`);
      const runway = runwayHours();
      if (runway !== undefined && runway < 6) warnings.push(`balance lasts ≈ ${runway} h at the fee rate since boot`);
      const s = manager.state;
      if (s.cast && "error" in s.cast) warnings.push(`can't read the cast keys: ${s.cast.error}`);
      if (s.lastPrune && "error" in s.lastPrune) warnings.push(`last prune failed: ${s.lastPrune.error}`);
      return {
        ok: true,
        role: "stage-manager",
        stage: cfg.stage,
        stageManager: sm,
        resolver,
        rootRolesAtBoot: `0x${rootRoles.toString(16)}`,
        pruneIntervalSeconds: cfg.pruneIntervalMs / 1000,
        balanceEth: formatEther(balance),
        runwayHours: runway ?? null,
        warnings,
        ...s,
      };
    },
    log,
  });
  await new Promise<void>((r) => server.listen(cfg.port, r));
  log(`serving POST /consent, GET /health on :${cfg.port}; pruning every ${cfg.pruneIntervalMs / 1000}s`);

  const prune = () => manager.prune().catch(() => {}); // logged and kept in state by the manager
  void prune();
  const timer = setInterval(prune, cfg.pruneIntervalMs);

  const shutdown = (sig: string) => {
    log(`${sig}: closing`);
    clearInterval(timer);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2_000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main().catch((e: Error) => {
  log(`💥 ${e.stack ?? e.message}`);
  process.exit(1);
});
