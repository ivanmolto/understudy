import { NETWORKS, txUrl, type Network } from "@understudy/ens";
import { Ago, AutoRefresh, Clock } from "./_components/live";
import { MainnetNote, Nav, ReadError } from "./_components/nav";
import { PullThePlug } from "./_components/pull-the-plug";
import { RogueServer } from "./_components/rogue-server";
import { readAudience, readHealth, readStage, readTimeline, redisFor, settle, stageFor, type Health, type StageRead } from "./_lib/chain";
import { netFrom, webConfig } from "./_lib/config";
import { explainReadError } from "./_lib/records-view";
import { plugState, type PlugState } from "./_lib/plug";
import { memberLabel, paymentTxUrl, type CallRow, type TimelineRow } from "./_lib/views";
import type { AudienceRead } from "./_lib/chain";

// Every request reads the chain and the Audience log; nothing on this page is built ahead of time.
export const dynamic = "force-dynamic";

const short = (a: string, n = 6) => (a.length > 2 * n + 2 ? `${a.slice(0, n + 2)}…${a.slice(-n)}` : a);

export default async function StagePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const net = netFrom((await searchParams).net);
  const live = net === "sepolia";
  const cfg = webConfig();
  const redis = redisFor(cfg);
  const name = stageFor(cfg, net);
  const network = NETWORKS[net];

  // The health probe chains off the stage read only, so a member that doesn't answer (up to 3 s, the moment of a
  // takeover) runs alongside the timeline and Audience reads instead of after them.
  const stageRead = settle(readStage(cfg, net));
  const [stage, health, timeline, audience, plug] = await Promise.all([
    stageRead,
    stageRead.then((s) => (s.ok ? readHealth(s.value.endpointView) : undefined)),
    settle(readTimeline(cfg, net)),
    live ? settle(readAudience(cfg)) : Promise.resolve(undefined),
    live && redis ? settle(plugState(redis)) : Promise.resolve(undefined),
  ]);

  return (
    <main className="page">
      <AutoRefresh seconds={15} />
      <Nav path="/" net={net} />
      <header className="top">
        <p className="pitch">When your agent goes down, the show goes on.</p>
        <p className="muted small">
          Clients only ever resolve <span className="mono">{name}</span> on {live ? "Sepolia" : "mainnet"}. Behind it, a lead and two understudies on three
          hosts; when the one on stage stops answering, the next in line rewrites the name’s endpoint and every client follows.
          {stage.ok && (
            <>
              {" "}
              Block <span className="mono">{stage.value.blockNumber}</span>, refreshed every 15 s.
            </>
          )}
        </p>
      </header>
      {!live && <MainnetNote />}

      {stage.ok ? (
        <OnStage stage={stage.value} health={health} name={name} plug={plug} configured={Boolean(cfg.killSecret && redis)} cooldownSeconds={cfg.cooldownSeconds} live={live} />
      ) : (
        <ReadError e={explainReadError(stage.error, name, net)} />
      )}

      {!live ? null : audience?.ok ? (
        audience.value ? (
          <Stats audience={audience.value} />
        ) : (
          <section className="card muted">The Audience log isn’t configured on this deployment (Upstash).</section>
        )
      ) : (
        <section className="card error">Couldn’t read the Audience log: {audience?.ok === false ? audience.error : "?"}</section>
      )}

      <div className="columns">
        <section className="card">
          <h2>Takeovers</h2>
          <p className="muted small">
            Every write to <code>understudy-on-stage</code> on the stage’s resolver (<code>TextUpdated</code> events), newest first. Each write’s
            sender is checked against the <code>addr</code> of the member it names.
          </p>
          {timeline.ok ? (
            <Timeline rows={timeline.value} stage={name} network={network} />
          ) : !stage.ok && explainReadError(stage.error, name, net).missing ? (
            <p className="muted">No resolver, no writes to show.</p>
          ) : (
            <p className="error">Couldn’t read the resolver’s logs: {timeline.error}</p>
          )}
        </section>

        {live && (
        <section className="card">
          <h2>Audience calls</h2>
          <p className="muted small">
            A paying client calls <code>brief()</code> every 20 s: it resolves the stage name, pays by name (ENSIP-31 → <code>addr</code> → x402), and checks
            the answer’s signature against the stage’s ENSIP-28 owned accounts.
          </p>
          {audience?.ok && audience.value ? <Calls rows={audience.value.rows} stage={name} /> : <p className="muted">No calls to show.</p>}
        </section>
        )}
      </div>

      <footer className="muted small foot">
        Everything here is read live from Sepolia: ENS records through the UniversalResolverV2, the stage’s PermissionedResolver logs, and the
        Audience’s call log. No hard-coded values: the site only knows the stage name, and the endpoints, payee and signers all come from ENS.
      </footer>
    </main>
  );
}

function OnStage({
  stage,
  health,
  name,
  plug,
  configured,
  cooldownSeconds,
  live,
}: {
  live: boolean;
  stage: StageRead;
  health: Health | undefined;
  name: string;
  plug: { ok: true; value: PlugState } | { ok: false; error: string } | undefined;
  configured: boolean;
  cooldownSeconds: number;
}) {
  const on = stage.onStage;
  const ep = stage.endpointView;
  const member = on.ok ? (on.value?.member ?? null) : null;
  const disabledReason = !configured
    ? "Not configured on this deployment."
    : ep.kind === "local"
      ? `The stage names ${ep.where === "loopback" ? "a local run" : "a private address"}: not reachable from here.`
      : ep.kind !== "public"
        ? "No valid endpoint on stage."
        : undefined;
  const last = plug?.ok ? plug.value.last : null;

  return (
    <section className="card hero">
      <div className="hero-main">
        <p className="eyebrow">On stage now</p>
        {!on.ok ? (
          <p className="error">
            <code>understudy-on-stage</code> is malformed ({on.reason}): <code className="raw">{on.raw}</code>
          </p>
        ) : !on.value ? (
          <p className="member-name muted">Nobody</p>
        ) : (
          <>
            <p className="member-name">{memberLabel(on.value.member, name)}</p>
            <p className="mono small muted">{on.value.member}</p>
            <p className="term">
              Term <strong>{on.value.term}</strong> · since <Ago at={on.value.since * 1000} />
            </p>
            {on.value.reason && <blockquote className="reason">{on.value.reason}</blockquote>}
          </>
        )}

        <dl className="facts">
          <dt>
            <code>agent-endpoint[mcp]</code>
          </dt>
          <dd>
            {ep.kind === "empty" && <span className="muted">empty</span>}
            {ep.kind === "malformed" && (
              <span className="error">
                malformed ({ep.reason}): <code>{ep.raw}</code>
              </span>
            )}
            {(ep.kind === "local" || ep.kind === "public") && <code className="url">{ep.url}</code>}
            {health && <HealthBadge health={health} />}
          </dd>
          <dt>Understudies, in order</dt>
          <dd>
            {stage.cast.ok ? (
              stage.line && stage.line.length ? (
                <span className="line">
                  {stage.line.map((m, i) => (
                    <span key={m} className="wing">
                      {i > 0 && <span className="arrow"> → </span>}
                      {memberLabel(m, name)}
                    </span>
                  ))}
                </span>
              ) : (
                <span className="muted">none</span>
              )
            ) : (
              <span className="error">
                <code>understudy-cast</code> is malformed ({stage.cast.reason})
              </span>
            )}
          </dd>
        </dl>
      </div>

      {live ? (
        <div className="hero-side">
          <PullThePlug disabledReason={disabledReason} retryAfter={plug?.ok ? plug.value.retryAfter : 0} member={member && memberLabel(member, name)} cooldownSeconds={cooldownSeconds} />
          {plug && !plug.ok && <p className="error small">Cooldown unavailable: {plug.error}</p>}
          {last && (
            <p className="muted small">
              Last pulled <Ago at={last.at} /> on {last.member ? memberLabel(last.member, name) : "?"}
              {last.term !== null && ` (term ${last.term})`}.
            </p>
          )}
          <RogueServer />
        </div>
      ) : (
        <div className="hero-side">
          <p className="muted small">No “Pull the plug” here: nobody runs on mainnet. The live cast, its takeovers and the paying Audience are on Sepolia.</p>
        </div>
      )}
    </section>
  );
}

function HealthBadge({ health }: { health: Health }) {
  if (health.state === "up")
    return (
      <span className="badge ok">
        answering{health.member ? ` as ${health.member.split(".")[0]}` : ""} · {health.ms} ms
      </span>
    );
  if (health.state === "down") return <span className="badge err">not answering ({health.error})</span>;
  return <span className="badge dim">{health.why}</span>;
}

function Stats({ audience }: { audience: AudienceRead }) {
  const s = audience.stats;
  const rate = s.successRate === null ? "—" : `${(s.successRate * 100).toFixed(1)}%`;
  return (
    <section className="stats">
      <div className="stat">
        <span className="stat-value">{rate}</span>
        <span className="stat-label">
          answered, verified and paid · last {s.calls} calls{s.from !== undefined && <> (since <Ago at={s.from} />)</>}
        </span>
      </div>
      <div className="stat">
        <span className="stat-value">{s.failovers}</span>
        <span className="stat-label">takeovers the Audience lived through</span>
      </div>
      <div className="stat">
        <span className={s.rejected ? "stat-value err" : "stat-value"}>{s.rejected}</span>
        <span className="stat-label">answers rejected (signer not an owned account)</span>
      </div>
      <div className="stat">
        <span className="stat-value">{s.paidLabel.length ? s.paidLabel.map((p) => p.split(" on ")[0]).join(" + ") : "0"}</span>
        <span className="stat-label">paid by name in {s.paid} calls</span>
      </div>
      <div className="stat">
        <span className="stat-value">{s.p50 === null ? "—" : `${(s.p50 / 1000).toFixed(1)} s`}</span>
        <span className="stat-label">median answer time</span>
      </div>
      {s.to !== undefined && Date.now() - s.to > 120_000 && (
        <p className="small muted">
          The Audience isn’t calling right now: its last call was <Ago at={s.to} />. These figures are from its last run.
        </p>
      )}
      {audience.skipped > 0 && <p className="error small">{audience.skipped} log entries didn’t parse and are not counted.</p>}
    </section>
  );
}

const PHASE_LABEL: Record<TimelineRow["phase"], string> = {
  spike: "spike (T0)",
  bootstrap: "bootstrap",
  takeover: "takeover",
  cleared: "cleared",
  malformed: "malformed",
};

function Timeline({ rows, stage, network }: { rows: TimelineRow[]; stage: string; network: Network }) {
  if (!rows.length) return <p className="muted">No writes yet.</p>;
  return (
    <ol className="timeline">
      {rows.map((r, i) => (
        <li key={r.key} className={`tl tl-${r.phase}${i === 0 && r.phase === "takeover" ? " tl-current" : ""}`}>
          <div className="tl-head">
            {r.term !== undefined && <span className="term-badge">term {r.term}</span>}
            <span className="tl-member">{r.member ? memberLabel(r.member, stage) : PHASE_LABEL[r.phase]}</span>
            {r.member && r.phase !== "takeover" && <span className="tag">{PHASE_LABEL[r.phase]}</span>}
            {r.since !== undefined && (
              <span className="muted small">
                <Ago at={r.since * 1000} />
              </span>
            )}
          </div>
          {r.reason && <p className="tl-reason">{r.reason}</p>}
          <p className="small tl-meta">
            {r.endpoint && (
              <>
                <code className="url">{r.endpoint}</code>
                {r.endpointReach === "loopback" && <span className="tag">local run</span>}
                {r.endpointReach === "private" && <span className="tag">private address</span>}{" "}
              </>
            )}
            <a href={txUrl(network, r.txHash)} target="_blank" rel="noreferrer" className="mono">
              {short(r.txHash, 4)}
            </a>{" "}
            <span className="muted">block {r.block}</span>
            {r.senderIsMember === true && <span className="check ok"> · sent by {r.member ? memberLabel(r.member, stage) : "the member"}’s own key ✓</span>}
          </p>
          {r.flags.length > 0 && (
            <ul className={r.phase === "spike" ? "flags muted" : "flags"}>
              {r.flags.map((f) => (
                <li key={f}>⚠ {f}</li>
              ))}
            </ul>
          )}
          {r.phase === "spike" && <p className="muted small">Written while proving the roles before the show opened (test keys, since retired).</p>}
        </li>
      ))}
    </ol>
  );
}

function hostPath(url: string): string {
  try {
    const u = new URL(url);
    return `${u.hostname}${u.pathname === "/" ? "" : u.pathname}`;
  } catch {
    return url;
  }
}

function Calls({ rows, stage }: { rows: CallRow[]; stage: string }) {
  if (!rows.length) return <p className="muted">No calls yet.</p>;
  return (
    <ol className="calls">
      {rows.map((c) => {
        const payUrl = paymentTxUrl(c.paymentNetwork, c.paymentTx);
        return (
          <li key={c.key} className={c.ok ? "call" : "call call-failed"}>
            <span className={c.verified ? "sig ok" : "sig err"} title={c.verified ? "signature verified against ENSIP-28" : "not verified"}>
              {c.verified ? "✅" : "❌"}
            </span>
            <div className="call-body">
              <p className="call-head">
                <span className="muted small">
                  <Clock at={c.at} />
                </span>{" "}
                <span className="call-url">{hostPath(c.url)}</span>
              </p>
              <p className="small muted">
                {c.member ? (
                  <>
                    {memberLabel(c.member, stage)}
                    {!c.memberProven && " (unproven)"}
                  </>
                ) : (
                  "no answer"
                )}
                {c.term !== null && ` · term ${c.term}`}
                {c.signer && (
                  <>
                    {" "}
                    · signed by <span className="mono">{short(c.signer, 4)}</span>
                  </>
                )}
                {` · ${(c.latencyMs / 1000).toFixed(1)} s`}
                {c.amount && (
                  <>
                    {" · "}
                    {c.paid ? "paid " : "payment unconfirmed: "}
                    {payUrl ? (
                      <a href={payUrl} target="_blank" rel="noreferrer">
                        {c.amount}
                      </a>
                    ) : (
                      c.amount
                    )}
                  </>
                )}
              </p>
              {!c.ok && (
                <p className="small error">
                  failed at {c.failedAt ?? "?"}
                  {c.note ? `: ${c.note.slice(0, 160)}` : ""}
                </p>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
