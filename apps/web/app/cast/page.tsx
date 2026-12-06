import type { Metadata } from "next";
import { txUrl, type StageView } from "@understudy/ens";
import { Ago, AutoRefresh, Countdown } from "../_components/live";
import { MainnetNote, Nav, ReadError } from "../_components/nav";
import { settle, stageFor } from "../_lib/chain";
import { netFrom, webConfig, type NetKey } from "../_lib/config";
import { ROLE, hasRole, readCastView, readSignerMembers, type CastRead, type MemberRow, type WriterRow } from "../_lib/records";
import { bitmapHex, castKeyFindings, chainLabel, explainReadError, roleNames } from "../_lib/records-view";
import { memberLabel } from "../_lib/views";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "The cast · Understudy" };

const short = (a: string, n = 6) => (a.length > 2 * n + 2 ? `${a.slice(0, n + 2)}…${a.slice(-n)}` : a);

export default async function CastPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const net = netFrom((await searchParams).net);
  const cfg = webConfig();
  const stage = stageFor(cfg, net);
  const [cast, signers] = await Promise.all([settle(readCastView(net)), settle(readSignerMembers())]);
  const signerMap = signers.ok ? signers.value : new Map<string, { member: string; at: number }>();

  return (
    <main className="page">
      <AutoRefresh seconds={30} />
      <Nav path="/cast" net={net} />
      <header className="page-head">
        <h1>The cast</h1>
        <p className="muted">
          Who may write to <span className="mono">{stage}</span>, read on-chain: each member’s cast key (the <code>addr</code> of its own name), its role
          bitmap on the stage’s PermissionedResolver, and the hot wallets the stage name lists as ENSIP-28 owned accounts.
        </p>
      </header>
      {net === "mainnet" && <MainnetNote />}

      {!cast.ok ? (
        <ReadError e={explainReadError(cast.error, stage, net)} />
      ) : (
        <CastBody cast={cast.value} stage={stage} net={net} signers={signerMap} />
      )}

      <footer className="muted small foot">
        Roles from <code>roles(resource, account)</code> on the stage’s resolver; owned accounts verified with EIP-712 <code>ecrecover</code> against
        their ENSIP-28 consent at block <span className="mono">{cast.ok ? cast.value.view.blockNumber.toString() : "?"}</span>.
      </footer>
    </main>
  );
}

function CastBody({ cast, stage, net, signers }: { cast: CastRead; stage: string; net: NetKey; signers: Map<string, { member: string; at: number }> }) {
  const { view } = cast;
  const on = view.onStage.ok ? view.onStage.value?.member : undefined;
  return (
    <>
      <section className="card">
        <h2>Members</h2>
        <p className="muted small">
          Order from <code>understudy-cast</code> (written by the owner only). Resolver <a href={`${view.network.explorer}/address/${view.resolver}`} target="_blank" rel="noreferrer" className="mono">{short(view.resolver, 4)}</a>, one proxy for this stage name.
        </p>
        {!view.cast.ok ? (
          <p className="error">
            <code>understudy-cast</code> is malformed ({view.cast.reason}): <code className="raw">{view.cast.raw}</code>
          </p>
        ) : cast.members.length === 0 ? (
          <p className="muted">No cast listed.</p>
        ) : (
          <div className="member-grid">
            {cast.members.map((m) => (
              <Member key={m.member} m={m} stage={stage} onStage={m.member === on} explorer={view.network.explorer} />
            ))}
          </div>
        )}
      </section>

      <Writers writers={cast.writers} explorer={view.network.explorer} />

      <OwnedAccounts view={view} signers={signers} stage={stage} net={net} />

      <section className="card">
        <h2>Rotations on-chain</h2>
        <p className="muted small">
          Every write to <code>accounts[&lt;chainId&gt;]</code> (<code>DataUpdated</code> events), newest first: a member’s new hot wallet added, or lapsed ones
          pruned. Each member rotates every 30 min; consents last 2 h.
        </p>
        {cast.historyError ? (
          <p className="error">Couldn’t read the resolver’s logs: {cast.historyError}</p>
        ) : cast.history.every((h) => h.entries.length === 0) ? (
          <p className="muted">No owned-account writes yet.</p>
        ) : (
          cast.history.map((h) => (
            <ol key={h.chainId.toString()} className="timeline">
              {h.entries
                .slice()
                .reverse()
                .slice(0, 40)
                .map((e) => (
                  <li key={`${e.txHash}:${e.blockNumber}`} className={e.added.length ? "tl tl-takeover" : "tl"}>
                    <div className="tl-head">
                      <span className="tl-member">{e.added.length && e.removed.length ? "rotated" : e.added.length ? "added" : e.removed.length ? "pruned" : "rewritten"}</span>
                      <span className="muted small">
                        {e.accounts ? `${e.accounts.length} listed` : "malformed"} · {chainLabel(h.chainId)}
                      </span>
                    </div>
                    <p className="small tl-meta">
                      {e.added.map((a) => (
                        <span key={a} className="wallet add">
                          + <span className="mono">{short(a, 4)}</span>
                        </span>
                      ))}
                      {e.removed.map((a) => (
                        <span key={a} className="wallet del">
                          − <span className="mono">{short(a, 4)}</span>
                        </span>
                      ))}
                    </p>
                    <p className="small tl-meta">
                      <a href={txUrl(view.network, e.txHash)} target="_blank" rel="noreferrer" className="mono">
                        {short(e.txHash, 4)}
                      </a>{" "}
                      <span className="muted">
                        block {e.blockNumber.toString()} · by <span className="mono">{short(e.sender, 4)}</span>
                      </span>
                    </p>
                    {e.flags.length > 0 && (
                      <ul className="flags">
                        {e.flags.map((f) => (
                          <li key={f}>⚠ {f}</li>
                        ))}
                      </ul>
                    )}
                  </li>
                ))}
            </ol>
          ))
        )}
      </section>
    </>
  );
}

function Member({ m, stage, onStage, explorer }: { m: MemberRow; stage: string; onStage: boolean; explorer: string }) {
  const findings = m.roles.length ? castKeyFindings(m.roles) : [];
  return (
    <article className={onStage ? "member on" : "member"}>
      <header>
        <span className="member-label">{memberLabel(m.member, stage)}</span>
        {onStage ? <span className="badge on-badge">on stage</span> : <span className="badge dim">understudy</span>}
        <span className="muted small">priority {m.priority}</span>
      </header>
      <p className="mono small muted">{m.member}</p>
      <dl className="kv">
        <dt>Cast key</dt>
        <dd>
          {m.castKey ? (
            <a href={`${explorer}/address/${m.castKey}`} target="_blank" rel="noreferrer" className="mono">
              {short(m.castKey, 6)}
            </a>
          ) : (
            <span className="error">{m.castKeyError}</span>
          )}
        </dd>
      </dl>
      {m.rolesError && <p className="error small">Couldn’t read roles: {m.rolesError}</p>}
      {m.roles.length > 0 && (
        <table className="roles">
          <tbody>
            {m.roles.map((r) => (
              <tr key={r.key}>
                <td>
                  <code>{r.key}</code>
                </td>
                <td className="mono">{bitmapHex(r.bitmap)}</td>
                <td className="small muted">{roleNames(r.bitmap).join(", ") || "none"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {m.roles.length > 0 &&
        (findings.length ? (
          <ul className="flags">
            {findings.map((f) => (
              <li key={f}>⚠ {f}</li>
            ))}
          </ul>
        ) : (
          <p className="small check ok">✓ Exactly SET_TEXT on the three cast records, nothing at root: can’t touch the payee, the role or the resolver.</p>
        ))}
    </article>
  );
}

function Writers({ writers, explorer }: { writers: WriterRow[]; explorer: string }) {
  if (!writers.length) return null;
  return (
    <section className="card">
      <h2>Stage Manager</h2>
      <p className="muted small">
        Who wrote the owned-account records, found from the logs, with root roles read on-chain. The Stage Manager is the owner’s deterministic
        automation (not an AI): it holds root <code>ROLE_SET_DATA</code> and nothing else, verifies each member’s consent bundle, and lists the wallet.
      </p>
      <table className="roles">
        <tbody>
          {writers.map((w) => (
            <tr key={w.address}>
              <td>
                <a href={`${explorer}/address/${w.address}`} target="_blank" rel="noreferrer" className="mono">
                  {short(w.address, 6)}
                </a>
              </td>
              <td className="mono">{w.rootBitmap !== undefined ? bitmapHex(w.rootBitmap) : "?"}</td>
              <td className="small">
                {w.error ? (
                  <span className="error">{w.error}</span>
                ) : w.rootBitmap !== undefined && w.rootBitmap === ROLE.SET_DATA ? (
                  <span className="check ok">✓ root SET_DATA only</span>
                ) : w.rootBitmap !== undefined && hasRole(w.rootBitmap, ROLE.SET_DATA) ? (
                  <span className="muted">{roleNames(w.rootBitmap).join(", ")} (owner)</span>
                ) : (
                  <span className="error">no data role now</span>
                )}
                <span className="muted"> · {w.writes} writes</span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function OwnedAccounts({ view, signers, stage, net }: { view: StageView; signers: Map<string, { member: string; at: number }>; stage: string; net: NetKey }) {
  return (
    <section className="card">
      <h2>Hot wallets (ENSIP-28 owned accounts)</h2>
      <p className="muted small">
        Each answer is signed by a hot wallet; clients accept it only if the wallet is listed here with valid, unexpired consent. An owned account is
        never a payment address. Which member a wallet belongs to comes from the Audience’s proven answers (the cast key’s endorsement), not from
        ENSIP-28.
      </p>
      {view.ownedAccounts.map((c) => (
        <div key={c.chainId.toString()}>
          <p className="small">
            <code>accounts[{c.chainId.toString()}]</code> · {chainLabel(c.chainId)}
          </p>
          {!c.list.ok ? (
            <p className="error">Malformed list, ignored: {c.list.reason}</p>
          ) : c.accounts.length === 0 ? (
            <p className="muted">Empty{net === "mainnet" ? ": rotation runs on Sepolia only." : "."}</p>
          ) : (
            <ul className="wallets">
              {c.accounts.map((a) => {
                const who = signers.get(a.account.toLowerCase());
                return (
                  <li key={a.account} className={a.check.ok ? "wallet-row" : "wallet-row bad"}>
                    <span className={a.check.ok ? "sig ok" : "sig err"}>{a.check.ok ? "✅" : "❌"}</span>
                    <span className="mono">{short(a.account, 6)}</span>
                    <span className="small">
                      {a.check.ok ? (
                        <>
                          consent <Countdown to={Number(a.check.expiresAt) * 1000} /> <span className="muted">({a.check.via})</span>
                        </>
                      ) : (
                        <span className="error">{a.check.reason}</span>
                      )}
                    </span>
                    <span className="small muted">
                      {who ? (
                        <>
                          signs for {memberLabel(who.member, stage)} · last answer <Ago at={who.at} />
                        </>
                      ) : (
                        "no proven answer yet"
                      )}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      ))}
    </section>
  );
}
