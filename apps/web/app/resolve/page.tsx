import type { Metadata } from "next";
import type { ReactNode } from "react";
import { ENDPOINT_PROTOCOLS, endpointKey, type StageView } from "@understudy/ens";
import { Countdown } from "../_components/live";
import { MainnetNote, Nav, ReadError } from "../_components/nav";
import { settle, stageFor } from "../_lib/chain";
import { netFrom, webConfig } from "../_lib/config";
import { normalizeInput, readNameView, type Discovery } from "../_lib/records";
import { chainLabel, explainReadError, prefRows } from "../_lib/records-view";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Resolve any name · Understudy" };

const short = (a: string, n = 6) => (a.length > 2 * n + 2 ? `${a.slice(0, n + 2)}…${a.slice(-n)}` : a);

export default async function ResolvePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const net = netFrom(sp.net);
  const cfg = webConfig();
  const input = normalizeInput(sp.name) ?? { ok: true as const, name: stageFor(cfg, net) };
  const read = input.ok ? await settle(readNameView(net, input.name)) : undefined;

  return (
    <main className="page">
      <Nav path="/resolve" net={net} keep={input.ok ? { name: input.name } : {}} />
      <header className="page-head">
        <h1>Resolve any name</h1>
        <p className="muted">
          Paste an ENS name and see its agent records decoded and verified, read through the {net === "mainnet" ? "mainnet" : "Sepolia"} UniversalResolverV2 at
          one block: ENSIP-26 (role and endpoints), ENSIP-25 (ERC-8004 registry link, both ways), ENSIP-28 (owned accounts) and ENSIP-31 (payment preference).
        </p>
        <form className="resolve-form" method="get" action="/resolve">
          {net === "mainnet" && <input type="hidden" name="net" value="mainnet" />}
          <input
            name="name"
            defaultValue={input.ok ? input.name : Array.isArray(sp.name) ? sp.name[0] : sp.name}
            placeholder="scribe.understudy.eth"
            aria-label="ENS name"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
          />
          <button type="submit">Resolve</button>
        </form>
      </header>
      {net === "mainnet" && <MainnetNote />}

      {!input.ok ? (
        <section className="card error">{input.reason}</section>
      ) : !read?.ok ? (
        <ReadError e={explainReadError(read?.ok === false ? read.error : "no answer", input.name, net)} />
      ) : (
        <Records view={read.value.view} discovery={read.value.discovery} />
      )}
    </main>
  );
}

function Records({ view, discovery }: { view: StageView; discovery: Discovery }) {
  const role = view.context.role;
  return (
    <>
      <p className="small muted">
        <span className="mono">{view.name}</span> · resolver{" "}
        <a href={`${view.network.explorer}/address/${view.resolver}`} target="_blank" rel="noreferrer" className="mono">
          {short(view.resolver, 4)}
        </a>{" "}
        · block <span className="mono">{view.blockNumber.toString()}</span>
      </p>

      <section className="card">
        <h2>ENSIP-26 · agent context and endpoints</h2>
        <dl className="facts">
          <dt>
            <code>agent-context</code>
          </dt>
          <dd>
            {!view.context.raw ? (
              <span className="muted">empty</span>
            ) : role.ok && role.value ? (
              <div>
                <p className="ctx-name">
                  <strong>{role.value.name}</strong> — {role.value.description}
                </p>
                <ul className="tools">
                  {role.value.tools.map((t) => (
                    <li key={t.name}>
                      <code>
                        {t.name}({Object.keys(t.input).join(", ")})
                      </code>{" "}
                      <span className="muted small">
                        {t.description} · {Number(t.price.amount) / 10 ** t.price.decimals} {t.price.symbol} per call
                      </span>
                    </li>
                  ))}
                </ul>
                <details>
                  <summary className="small">System prompt ({role.value.prompt.length} chars, hash {short(role.value.promptHash, 4)} ✓)</summary>
                  <pre className="prompt">{role.value.prompt}</pre>
                </details>
              </div>
            ) : (
              <div>
                {!role.ok && <p className="small muted">Not Understudy’s role schema ({role.reason}); shown as written:</p>}
                <pre className="prompt">{view.context.raw.slice(0, 2000)}</pre>
              </div>
            )}
          </dd>
          {ENDPOINT_PROTOCOLS.map((p) => {
            const e = view.endpoints[p];
            return (
              <EndpointRow key={p} k={endpointKey(p)}>
                {!e.ok ? (
                  <span className="error">
                    malformed ({e.reason}): <code>{e.raw}</code>
                  </span>
                ) : e.url ? (
                  <code className="url">{e.url}</code>
                ) : (
                  <span className="muted">empty</span>
                )}
              </EndpointRow>
            );
          })}
          {(view.onStage.raw || view.cast.raw) && (
            <>
              <dt>
                <code>understudy-on-stage</code>
              </dt>
              <dd>
                {view.onStage.ok ? (
                  view.onStage.value ? (
                    <span>
                      {view.onStage.value.member} · term {view.onStage.value.term}
                    </span>
                  ) : (
                    <span className="muted">empty</span>
                  )
                ) : (
                  <span className="error">malformed ({view.onStage.reason})</span>
                )}
              </dd>
              <dt>
                <code>understudy-cast</code>
              </dt>
              <dd>
                {view.cast.ok ? view.cast.value.map((c) => c.member).join(", ") || <span className="muted">empty</span> : <span className="error">malformed ({view.cast.reason})</span>}
              </dd>
            </>
          )}
        </dl>
      </section>

      <section className="card">
        <h2>ENSIP-25 · registry link</h2>
        <p className="muted small">
          The key carries the agentId, so a client that knows only the name finds it from the resolver’s <code>TextUpdated</code> logs. ENS side: the record is
          set. Registry side: the agent’s ERC-8004 registration file names this ENS name.
        </p>
        {!discovery.ok && <p className="small error">Discovery skipped: {discovery.reason}</p>}
        {discovery.ok && discovery.skipped.length > 0 && (
          <ul className="flags">
            {discovery.skipped.map((s) => (
              <li key={s.key}>
                ⚠ <code>{s.key}</code>: {s.reason}
              </li>
            ))}
          </ul>
        )}
        {view.registrations.length === 0 ? (
          <p className="muted">{discovery.ok ? "No agent-registration records found." : "Nothing checked."}</p>
        ) : (
          <ul className="regs">
            {view.registrations.map((r) => (
              <li key={r.key}>
                <p className="mono small raw">{r.key}</p>
                <p className="small">
                  Agent <strong>#{r.agentId}</strong> in{" "}
                  <a href={`${view.network.explorer}/address/${r.registry}`} target="_blank" rel="noreferrer" className="mono">
                    {short(r.registry, 4)}
                  </a>{" "}
                  ({chainLabel(r.chainId)})
                </p>
                <p className="small">
                  <span className={r.ensSide ? "check ok" : "error"}>{r.ensSide ? `✓ ENS → registry (value “${r.value}”)` : "✗ ENS side: record cleared"}</span>
                  {" · "}
                  <span className={r.registrySide.ok ? "check ok" : "error"}>
                    {r.registrySide.ok ? "✓ registry → ENS (registration file names this name)" : `✗ registry side: ${r.registrySide.reason}`}
                  </span>
                </p>
                <p className={r.verified ? "small check ok" : "small error"}>{r.verified ? "Verified both ways." : "Not verified."}</p>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="card">
        <h2>ENSIP-28 · owned accounts</h2>
        <p className="muted small">
          Accounts the name says it controls, each with a signed, expiring EIP-712 consent. Not payment addresses.
          {view.accountsChains.ok
            ? view.accountsChains.value.length
              ? ` accounts-chains: ${view.accountsChains.value.join(", ")}.`
              : " No accounts-chains record: the records chain is read."
            : ` accounts-chains is malformed (${view.accountsChains.reason}).`}
        </p>
        {view.ownedAccounts.map((c) => (
          <div key={c.chainId.toString()}>
            <p className="small">
              <code>accounts[{c.chainId.toString()}]</code> · {chainLabel(c.chainId)}
            </p>
            {!c.list.ok ? (
              <p className="error small">Malformed list, ignored: {c.list.reason}</p>
            ) : c.accounts.length === 0 ? (
              <p className="muted small">Empty.</p>
            ) : (
              <ul className="wallets">
                {c.accounts.map((a) => (
                  <li key={a.account} className={a.check.ok ? "wallet-row" : "wallet-row bad"}>
                    <span className={a.check.ok ? "sig ok" : "sig err"}>{a.check.ok ? "✅" : "❌"}</span>
                    <span className="mono">{short(a.account, 6)}</span>
                    <span className="small">
                      {a.check.ok ? (
                        <>
                          verified by {a.check.via} · <Countdown to={Number(a.check.expiresAt) * 1000} />
                        </>
                      ) : (
                        <span className="error">{a.check.reason}</span>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ))}
      </section>

      <section className="card">
        <h2>ENSIP-31 · payment preference</h2>
        {!view.payment.preference.ok ? (
          <p className="error">Malformed, so the whole record is ignored: {view.payment.preference.reason}</p>
        ) : view.payment.preference.entries.length === 0 ? (
          <p className="muted">Empty.</p>
        ) : (
          <ol className="pref-list">
            {prefRows(view.payment.preference).map((r) => {
              const payee = view.payment.payees.find((p) => p.chainId === r.chainId);
              return (
                <li key={r.index}>
                  {r.native ? "Native asset" : <span className="mono">{short(r.token!, 4)}</span>} on {r.chain} → pay{" "}
                  {payee?.address ? <span className="mono">{payee.address}</span> : payee?.error ? <span className="error">malformed addr</span> : <span className="muted">no addr set</span>}
                </li>
              );
            })}
          </ol>
        )}
        <p className="small muted">
          Raw: <code className="raw">{view.payment.raw === "0x" ? "(empty)" : view.payment.raw}</code>
        </p>
      </section>
    </>
  );
}

function EndpointRow({ k, children }: { k: string; children: ReactNode }) {
  return (
    <>
      <dt>
        <code>{k}</code>
      </dt>
      <dd>{children}</dd>
    </>
  );
}
