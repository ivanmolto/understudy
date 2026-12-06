/**
 * Hot-wallet rotation (plan T5, briefing "Rotation (ENSIP-28)"). At boot and then every 30 min:
 *   1. make a candidate wallet (in memory only);
 *   2. the candidate signs its ENSIP-28 consent (expiry 2 h) and the cast key endorses it (makeConsentBundle);
 *   3. hand the bundle to the Stage Manager, which verifies it and lists the wallet on-chain;
 *   4. read the listing back from chain and verify the proof ourselves (never trust the Stage Manager's word);
 *   5. only then sign answers with the candidate. The old wallet stays listed until its consent lapses (≤ 2 h), so
 *      answers signed just before the switch still verify.
 * A failed step keeps the current wallet and retries with backoff (or after the Stage Manager's Retry-After).
 */
import type { Address, Hex, LocalAccount } from "viem";
import { bundleToJson, makeConsentBundle, type ConsentBundle, type ConsentCheck, type Logger } from "@understudy/ens";
import type { HotWallet } from "./hot-wallet.js";

export class StageManagerError extends Error {
  override name = "StageManagerError";
  constructor(message: string, readonly retryAfterMs?: number) {
    super(message);
  }
}

export type SubmitAnswer = { hash?: Hex; already?: boolean };

export type RotationDeps = {
  hot: HotWallet;
  castKey: LocalAccount;
  stage: string;
  recordsChainId: bigint;
  /** Chain whose `accounts[<chainId>]` lists the wallet. Hot wallets are EOAs: the records chain. */
  accountChainId: bigint;
  submit: (bundle: ConsentBundle) => Promise<SubmitAnswer>;
  /** Read the account's listing and proof from chain and verify it (ENSIP-28 steps 1–4). */
  confirm: (account: Address) => Promise<ConsentCheck & { listed: boolean }>;
  now: () => bigint;
  sleep: (ms: number) => Promise<void>;
  log: Logger;
  consentSeconds: bigint;
  rotateMs: number;
  /** Delays between failed attempts; the last repeats. */
  backoffMs: number[];
  /** Read-backs after the Stage Manager answers (RPC nodes can lag the one that mined the tx). */
  confirmAttempts: number;
  confirmEveryMs: number;
};

export type RotationResult =
  | { ok: true; account: Address; expiresAt: bigint; hash?: Hex }
  | { ok: false; error: string; retryAfterMs?: number };

export class Rotation {
  private stopped = false;
  last?: RotationResult & { at: string };

  constructor(private readonly d: RotationDeps) {}

  async rotateOnce(): Promise<RotationResult> {
    const { d } = this;
    const next = d.hot.candidate();
    const expiresAt = d.now() + d.consentSeconds;
    let answer: SubmitAnswer;
    let bundle: ConsentBundle;
    try {
      bundle = await makeConsentBundle(next, d.castKey, {
        recordsChainId: d.recordsChainId,
        name: d.stage,
        accountChainId: d.accountChainId,
        expiresAt,
      });
      answer = await d.submit(bundle);
    } catch (e) {
      const err = e as Error & { retryAfterMs?: number };
      return { ok: false, error: `Stage Manager: ${err.message}`, retryAfterMs: err.retryAfterMs };
    }
    let check: (ConsentCheck & { listed: boolean }) | undefined;
    for (let i = 0; i < d.confirmAttempts; i++) {
      if (i > 0) await d.sleep(d.confirmEveryMs);
      try {
        check = await d.confirm(next.address);
      } catch (e) {
        check = { ok: false, listed: false, reason: (e as Error).message.split("\n")[0] ?? "read failed" };
      }
      if (check.listed && check.ok) break;
    }
    if (!check?.listed || !check.ok) {
      const why = !check?.listed ? "not in the list" : `proof doesn't verify (${check.ok ? "" : check.reason})`;
      return { ok: false, error: `Stage Manager answered${answer.hash ? ` (tx ${answer.hash})` : ""} but ${next.address} is ${why} on-chain` };
    }
    if (check.expiresAt !== expiresAt) {
      return { ok: false, error: `${next.address} is listed with expiry ${check.expiresAt}, not the ${expiresAt} it signed` };
    }
    d.hot.adopt(next, expiresAt, {
      accountChainId: d.accountChainId.toString(10),
      expiresAt: expiresAt.toString(10),
      signature: bundle.endorsement,
    });
    return { ok: true, account: next.address, expiresAt, hash: answer.hash };
  }

  /** Rotate now, then every `rotateMs`; on failure retry with backoff. Runs until stop(). */
  async run() {
    const { d } = this;
    let failures = 0;
    while (!this.stopped) {
      const r = await this.rotateOnce();
      this.last = { ...r, at: new Date().toISOString() };
      if (r.ok) {
        failures = 0;
        d.log(`🔑 hot wallet ${r.account} listed under ENSIP-28 until ${new Date(Number(r.expiresAt) * 1000).toISOString()}${r.hash ? ` (tx ${r.hash})` : ""}; signing with it now`);
        await d.sleep(d.rotateMs);
        continue;
      }
      const delay = r.retryAfterMs ?? d.backoffMs[Math.min(failures, d.backoffMs.length - 1)]!;
      failures++;
      d.log(`⚠️ rotation failed (${failures} in a row): ${r.error}; ${walletStanding(d.hot.listedUntil, d.now(), d.rotateMs)}; retrying in ${Math.round(delay / 1000)}s`);
      await d.sleep(delay);
    }
  }

  stop() {
    this.stopped = true;
  }
}

/**
 * How long the wallet the member signs with stays verifiable, for logs. Clients reject answers once it lapses, so an
 * outage of the Stage Manager longer than (consent − rotation period) ≈ 90 min makes this member's answers fail.
 */
export function walletStanding(listedUntil: bigint | undefined, now: bigint, rotateMs: number): string {
  if (listedUntil === undefined) return "🚨 not listed yet: clients reject this member's answers";
  const left = Number(listedUntil - now);
  if (left <= 0) return "🚨 the current wallet's consent has lapsed: clients reject this member's answers until a rotation succeeds";
  const warn = left * 1000 <= rotateMs ? " ⚠️ less than one rotation period left: is the Stage Manager up?" : "";
  return `current wallet valid ${left}s more${warn}`;
}

/** POST the bundle to the Stage Manager; 200 → its answer, anything else → StageManagerError (with Retry-After). */
export function stageManagerClient(baseUrl: string, stage: string, timeoutMs = 120_000, fetchImpl: typeof fetch = fetch) {
  const url = new URL("consent", baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`).toString();
  return async (bundle: ConsentBundle): Promise<SubmitAnswer> => {
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ stage, bundle: bundleToJson(bundle) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      const err = e as Error & { cause?: { code?: string } };
      throw new StageManagerError(err.name === "TimeoutError" ? `no answer in ${timeoutMs / 1000}s` : (err.cause?.code ?? err.message));
    }
    let body: { listed?: boolean; hash?: Hex; already?: boolean; error?: string; retryAfterSeconds?: number } = {};
    try {
      body = (await res.json()) as typeof body;
    } catch {
      /* reported below */
    }
    if (res.status === 200 && body.listed === true) return { hash: body.hash, already: body.already };
    const retry = Number(res.headers.get("retry-after") ?? body.retryAfterSeconds);
    throw new StageManagerError(`HTTP ${res.status}: ${body.error ?? "no reason given"}`, Number.isFinite(retry) && retry > 0 ? retry * 1000 : undefined);
  };
}
