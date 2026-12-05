/**
 * The understudy's watch and audition (plan T4, briefing "Runtime behaviour"). Pure logic over injected effects, so the
 * failover rules are unit-tested without a chain:
 *
 *  - Watch: every tick, read the stage from ENS and probe the on-stage endpoint's /health. 3 consecutive failures
 *    start an audition. A failure is: no answer within the timeout, a non-2xx answer, an answer that doesn't name the
 *    on-stage member (a holding page, or another member's server behind that URL), an endpoint record that is empty
 *    or malformed while someone is on stage (clients can't reach anyone either way), or an on-stage member the owner
 *    has removed from `understudy-cast` (a revoked member: its server may still answer, possibly run by whoever holds
 *    its leaked key, so it is not probed at all).
 *  - Place in line: derived from `understudy-cast`, walking from right after the on-stage member (lineUp). Never
 *    written by the cast.
 *  - Backoff: place × step (step ≥ 2 Sepolia blocks). First in line goes at once.
 *  - Re-check: re-read the stage and probe once more; stand down if the term moved or the on-stage member answers.
 *  - Take the stage: one multicall (takeStage, which re-checks the term once more right before sending). The reason
 *    line is drafted by the LLM from the first failed probe on, so it is ready by the write; if it isn't, the fixed
 *    fallback is used. The draft never delays the write.
 *  - Post-write check (inside takeStage): won only if the record names this member at the new term after mining.
 *  - Curtain call: nothing here writes on boot; a fresh process needs 3 failed probes like any understudy.
 */
import {
  lineUp,
  placeInLine,
  type CastEntry,
  type Decoded,
  type Endpoint,
  type OnStage,
  type TakeStageResult,
} from "@understudy/ens";

export type StageRead = {
  onStage: Decoded<OnStage | undefined>;
  endpoint: Endpoint;
  cast: Decoded<CastEntry[]>;
  blockNumber: bigint;
};

export type Probe = { ok: true; member?: string } | { ok: false; error: string };

export type ReasonContext = { me: string; onStage: OnStage; failures: string[] };

export type AuditionDeps = {
  me: string;
  readStage(): Promise<StageRead>;
  probe(url: string): Promise<Probe>;
  takeStage(expectedTerm: number, reason: string): Promise<TakeStageResult>;
  /** The LLM's one-line reason (it carries its own timeout); may reject. */
  draftReason(ctx: ReasonContext): Promise<string>;
  sleep(ms: number): Promise<void>;
  log(line: string): void;
  failuresToAudition: number;
  stepMs: number;
};

export type TickOutcome =
  | { state: "on-stage"; term: number }
  | { state: "no-stage"; why: string }
  | { state: "healthy"; term: number; member: string }
  | { state: "suspect"; term: number; member: string; failures: number }
  | { state: "not-in-line"; why: string }
  | { state: "stood-down"; why: string }
  | { state: "took-stage"; result: TakeStageResult & { outcome: "won" | "lost" } }
  | { state: "error"; error: string };

/** Fixed fallback reason: used whenever the LLM's line isn't ready at write time. */
export function fallbackReason(me: string, onStage: OnStage, failures: readonly string[]): string {
  const last = failures.at(-1) ?? "no answer";
  return `${onStage.member} missed ${failures.length} health checks (${last}); ${me} takes the stage.`;
}

/** What `promise` has settled to right now, without waiting: undefined if it is still pending or rejected. */
async function ifSettled<T>(promise: Promise<T> | undefined): Promise<T | undefined> {
  if (!promise) return undefined;
  const pending = Symbol("pending");
  // `promise` must come first and unwrapped: a `.catch()` around it would settle a microtask later and always lose.
  try {
    const v = await Promise.race([promise, Promise.resolve(pending)]);
    return v === pending ? undefined : (v as T);
  } catch {
    return undefined;
  }
}

export function healthUrl(endpointUrl: string): string {
  return new URL("health", endpointUrl).toString();
}

export class Understudy {
  private failures: string[] = [];
  private watchedTerm: number | undefined;
  private reasonDraft: Promise<string> | undefined;
  /** Last stage read, for /health. */
  last: { onStage?: OnStage; endpoint?: string; blockNumber?: bigint } = {};

  constructor(private readonly d: AuditionDeps) {}

  private reset(term?: number) {
    this.failures = [];
    this.reasonDraft = undefined;
    this.watchedTerm = term;
  }

  get failureCount() {
    return this.failures.length;
  }

  async tick(): Promise<TickOutcome> {
    try {
      return await this.step();
    } catch (e) {
      const error = (e as Error).message.split("\n")[0] ?? String(e);
      this.d.log(`⚠️ watch tick failed: ${error}`);
      return { state: "error", error };
    }
  }

  private async step(): Promise<TickOutcome> {
    const { me } = this.d;
    const s = await this.d.readStage();
    this.last = {
      onStage: s.onStage.ok ? s.onStage.value : undefined,
      endpoint: s.endpoint.ok ? s.endpoint.url : undefined,
      blockNumber: s.blockNumber,
    };
    if (!s.onStage.ok) {
      this.reset();
      return { state: "no-stage", why: `understudy-on-stage is malformed: ${s.onStage.reason}` };
    }
    const onStage = s.onStage.value;
    if (!onStage) {
      this.reset();
      return { state: "no-stage", why: "nobody on stage (the owner's bootstrap writes term 0)" };
    }
    if (onStage.member === me) {
      this.reset(onStage.term);
      return { state: "on-stage", term: onStage.term };
    }
    if (this.watchedTerm !== onStage.term) this.reset(onStage.term);

    const probe = await this.probeStage(s, onStage);
    if (probe.ok) {
      if (this.failures.length) this.d.log(`${onStage.member} answers again (term ${onStage.term}) after ${this.failures.length} failed probes`);
      this.reset(onStage.term);
      return { state: "healthy", term: onStage.term, member: onStage.member };
    }
    this.failures.push(probe.error);
    this.d.log(`probe ${this.failures.length}/${this.d.failuresToAudition} of ${onStage.member} failed: ${probe.error}`);
    if (this.failures.length === 1) {
      const ctx = { me, onStage, failures: this.failures };
      this.reasonDraft = this.d.draftReason(ctx);
      this.reasonDraft.catch(() => undefined); // a failed draft just means the fallback is used
    }
    if (this.failures.length < this.d.failuresToAudition) {
      return { state: "suspect", term: onStage.term, member: onStage.member, failures: this.failures.length };
    }
    return this.audition(s, onStage);
  }

  /** Is the member the stage names answering at the stage's endpoint? */
  private async probeStage(s: StageRead, onStage: OnStage): Promise<Probe> {
    if (s.cast.ok && !s.cast.value.some((c) => c.member === onStage.member)) {
      return { ok: false, error: `${onStage.member} is no longer in understudy-cast` };
    }
    if (!s.endpoint.ok) return { ok: false, error: `agent-endpoint[mcp] is malformed: ${s.endpoint.reason}` };
    if (!s.endpoint.url) return { ok: false, error: "agent-endpoint[mcp] is empty" };
    const p = await this.d.probe(healthUrl(s.endpoint.url));
    if (!p.ok) return p;
    if (p.member !== onStage.member) {
      return { ok: false, error: p.member ? `the endpoint answers as ${p.member}` : "the endpoint answers without naming a member" };
    }
    return p;
  }

  private async audition(s: StageRead, onStage: OnStage): Promise<TickOutcome> {
    const { me } = this.d;
    if (!s.cast.ok) return { state: "not-in-line", why: `understudy-cast is malformed: ${s.cast.reason}` };
    const place = placeInLine(s.cast.value, onStage.member, me);
    if (place === undefined) return { state: "not-in-line", why: `${me} is not in understudy-cast` };
    const line = lineUp(s.cast.value, onStage.member);
    const wait = place * this.d.stepMs;
    this.d.log(`🎭 audition: term ${onStage.term}, line [${line.join(", ")}], my place ${place}, waiting ${wait / 1000}s`);
    if (wait > 0) await this.d.sleep(wait);

    const again = await this.d.readStage();
    const now = again.onStage.ok ? again.onStage.value : undefined;
    if (!again.onStage.ok || !now || now.term !== onStage.term) {
      const why = !again.onStage.ok
        ? `understudy-on-stage became malformed: ${again.onStage.reason}`
        : `term moved to ${now?.term ?? "(empty)"}${now ? ` (${now.member})` : ""}`;
      this.reset(now?.term);
      this.d.log(`stood down: ${why}`);
      return { state: "stood-down", why };
    }
    const recheck = await this.probeStage(again, onStage);
    if (recheck.ok) {
      this.reset(onStage.term);
      const why = `${onStage.member} answers again`;
      this.d.log(`stood down: ${why}`);
      return { state: "stood-down", why };
    }

    const drafted = await ifSettled(this.reasonDraft);
    const reason = drafted?.trim() ? drafted : fallbackReason(me, onStage, [...this.failures, recheck.error]);
    this.d.log(`taking the stage from ${onStage.member} at term ${onStage.term} (${drafted ? "LLM" : "fallback"} reason): ${reason}`);
    const result = await this.d.takeStage(onStage.term, reason);
    this.reset(result.outcome === "stood-down" ? result.current?.term : result.after?.term);
    if (result.outcome === "stood-down") {
      this.d.log(`stood down at write time: ${result.why}`);
      return { state: "stood-down", why: result.why };
    }
    this.d.log(
      result.outcome === "won"
        ? `🌟 on stage at term ${result.wrote.term} (tx ${result.hash}, block ${result.blockNumber})`
        : `lost the race: ${result.after ? `${result.after.member} holds term ${result.after.term}` : "record unreadable"} (my tx ${result.hash}); standing down`,
    );
    return { state: "took-stage", result };
  }
}
