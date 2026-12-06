import type { Metadata } from "next";
import { BASE_SEPOLIA_CHAIN_ID, evmChainId, pickEntry, type StageView } from "@understudy/ens";
import { getAddress, type Address } from "viem";
import { AutoRefresh, Clock } from "../_components/live";
import { MainnetNote, Nav, ReadError } from "../_components/nav";
import { settle, stageFor } from "../_lib/chain";
import { netFrom, webConfig, type NetKey } from "../_lib/config";
import { readBaseSepoliaBalance, readLedger, readStageView, sameAddress, type LedgerRow } from "../_lib/records";
import { chainLabel, explainReadError, ledgerTotals, prefRows } from "../_lib/records-view";
import { formatUnits, memberLabel, paymentTxUrl } from "../_lib/views";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Pay by name · Understudy" };

const short = (a: string, n = 6) => (a.length > 2 * n + 2 ? `${a.slice(0, n + 2)}…${a.slice(-n)}` : a);
const EXPLORERS: Record<string, string> = { "84532": "https://sepolia.basescan.org", "8453": "https://basescan.org", "1": "https://etherscan.io", "11155111": "https://sepolia.etherscan.io" };
const addrUrl = (chainId: bigint | undefined, a: string) => (chainId !== undefined && EXPLORERS[String(chainId)] ? `${EXPLORERS[String(chainId)]}/address/${a}` : undefined);

export default async function PayPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const net = netFrom((await searchParams).net);
  const cfg = webConfig();
  const stage = stageFor(cfg, net);
  const [read, ledger] = await Promise.all([settle(readStageView(net)), net === "sepolia" ? settle(readLedger()) : Promise.resolve(undefined)]);

  return (
    <main className="page">
      <AutoRefresh seconds={30} />
      <Nav path="/pay" net={net} />
      <header className="page-head">
        <h1>Pay by name</h1>
        <p className="muted">
          A client pays <span className="mono">{stage}</span>, not a server. It reads the name’s ENSIP-31 <code>payment-preference</code>, takes the earliest
          entry for the asset it holds, and resolves <code>addr</code> for that entry’s chain. A takeover rewrites the endpoint, never the payee.
        </p>
      </header>
      {net === "mainnet" && <MainnetNote />}

      {!read.ok ? (
        <ReadError e={explainReadError(read.error, stage, net)} />
      ) : (
        <Preference view={read.value.view} net={net} usdc={cfg.usdcBaseSepolia} />
      )}

      {net === "sepolia" &&
        (ledger === undefined || !ledger.ok ? (
          <section className="card error">Couldn’t read the Audience log: {ledger?.ok === false ? ledger.error : "?"}</section>
        ) : ledger.value === undefined ? (
          <section className="card muted">The Audience log isn’t configured on this deployment (Upstash).</section>
        ) : (
          <Ledger rows={ledger.value.rows} calls={ledger.value.calls} stage={stage} usdc={cfg.usdcBaseSepolia} payees={read.ok ? read.value.view.payment.payees : []} />
        ))}
    </main>
  );
}

function Preference({ view, net, usdc }: { view: StageView; net: NetKey; usdc: string | undefined }) {
  const pref = view.payment.preference;
  const rows = prefRows(pref);
  // The asset the Audience holds and pays in: USDC on Base Sepolia (testnet). Which entry it gets is ENSIP-31's rule.
  const accepted = net === "sepolia" && usdc ? [{ chainId: BigInt(BASE_SEPOLIA_CHAIN_ID), token: getAddress(usdc) }] : [];
  const picked = accepted.length ? pickEntry(pref, accepted) : undefined;
  const pickedIndex = picked && pref.ok ? pref.entries.indexOf(picked) : -1;
  const pickedChain = picked ? evmChainId(picked) : undefined;
  const payee = pickedChain !== undefined ? view.payment.payees.find((p) => p.chainId === pickedChain) : undefined;

  return (
    <>
      <section className="card">
        <h2>
          <code>payment-preference</code> (ENSIP-31)
        </h2>
        <p className="small">
          Raw data record, {view.payment.raw === "0x" ? 0 : (view.payment.raw.length - 2) / 2} bytes: <code className="raw">{view.payment.raw === "0x" ? "(empty)" : view.payment.raw}</code>
        </p>
        {!pref.ok ? (
          <p className="error">Malformed, so the whole record is ignored (ENSIP-31): {pref.reason}. Nobody can pay this name by preference until the owner fixes it.</p>
        ) : rows.length === 0 ? (
          <p className="muted">Empty: this name states no payment preference.</p>
        ) : (
          <table className="roles">
            <thead>
              <tr>
                <th>#</th>
                <th>Chain</th>
                <th>Asset</th>
                <th>ERC-7930 entry</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.index} className={r.index === pickedIndex ? "picked" : undefined}>
                  <td>{r.index + 1}</td>
                  <td>{r.chain}</td>
                  <td>
                    {r.native ? (
                      "native"
                    ) : addrUrl(r.chainId, r.token!) ? (
                      <a href={addrUrl(r.chainId, r.token!)} target="_blank" rel="noreferrer" className="mono">
                        {short(r.token!, 4)}
                      </a>
                    ) : (
                      <span className="mono">{short(r.token!, 4)}</span>
                    )}
                    {usdc && r.token && sameAddress(r.token, usdc) && <span className="tag">USDC</span>}
                  </td>
                  <td>
                    <code className="raw">{r.hex}</code>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {net === "sepolia" && pref.ok && rows.length > 0 && (
          <p className="small">
            {picked ? (
              <>
                The Audience pays in USDC on Base Sepolia: ENSIP-31 picks entry <strong>#{pickedIndex + 1}</strong>, the earliest for that asset.
              </>
            ) : (
              <span className="error">No entry for USDC on Base Sepolia: the Audience can’t pay this name.</span>
            )}
          </p>
        )}
      </section>

      <section className="card">
        <h2>Treasury</h2>
        <p className="muted small">
          <code>addr(coinType)</code> for each chain the preference names (EVM coin type = <code>0x80000000 | chainId</code>). Owner-only record: no cast key
          can write it (see <a href={net === "mainnet" ? "/cast?net=mainnet" : "/cast"}>/cast</a>). ENSIP-28 owned accounts are never paid.
        </p>
        {view.payment.payees.length === 0 ? (
          <p className="muted">No chain to resolve.</p>
        ) : (
          <dl className="facts">
            {view.payment.payees.map((p) => (
              <Payee key={p.chainId.toString()} p={p} token={p.chainId === pickedChain && picked ? rows[pickedIndex]?.token : undefined} />
            ))}
          </dl>
        )}
        {payee?.address && <p className="small check ok">✓ Paying by name resolves to {short(payee.address, 6)} whoever is on stage: a takeover can’t move the payee.</p>}
      </section>
    </>
  );
}

async function Payee({ p, token }: { p: StageView["payment"]["payees"][number]; token: string | undefined }) {
  const balance =
    p.address && token && p.chainId === BigInt(BASE_SEPOLIA_CHAIN_ID) ? await settle(readBaseSepoliaBalance(getAddress(token), p.address as Address)) : undefined;
  return (
    <>
      <dt>
        {chainLabel(p.chainId)} <span className="muted small mono">coinType {`0x${p.coinType.toString(16)}`}</span>
      </dt>
      <dd>
        {p.error ? (
          <span className="error">malformed addr: {p.error}</span>
        ) : !p.address ? (
          <span className="muted">unset</span>
        ) : addrUrl(p.chainId, p.address) ? (
          <a href={addrUrl(p.chainId, p.address)} target="_blank" rel="noreferrer" className="mono url">
            {p.address}
          </a>
        ) : (
          <span className="mono url">{p.address}</span>
        )}
        {balance?.ok && <span className="badge ok">{formatUnits(balance.value.toString(), 6)} USDC held</span>}
        {balance && !balance.ok && <span className="badge dim">balance unavailable</span>}
      </dd>
    </>
  );
}

function Ledger({
  rows,
  calls,
  stage,
  usdc,
  payees,
}: {
  rows: LedgerRow[];
  calls: number;
  stage: string;
  usdc: string | undefined;
  payees: StageView["payment"]["payees"];
}) {
  const totals = ledgerTotals(rows);
  const label = (amount: bigint | string, asset: string) => (usdc && sameAddress(asset, usdc) ? `${formatUnits(amount.toString(), 6)} USDC` : `${amount} units of ${short(asset, 4)}`);
  const knownPayee = (payTo: string) => payees.some((p) => p.address && sameAddress(p.address, payTo));
  return (
    <section className="card">
      <h2>Payment ledger</h2>
      <p className="muted small">
        Every x402 settlement the Audience made, from its log (last {calls} calls). “Confirmed” means the Audience checked the settlement tx on
        Base Sepolia: the token moved exactly that amount from it to the payee it resolved by name.
      </p>
      {totals.length > 0 && (
        <div className="stats" style={{ gridTemplateColumns: `repeat(${totals.length}, minmax(0, 1fr))` }}>
          {totals.map((t) => (
            <div className="stat" key={`${t.asset}@${t.network}`}>
              <span className="stat-value">{label(t.confirmed, t.asset)}</span>
              <span className="stat-label">
                confirmed on-chain in {t.count} payments{t.unconfirmed > 0n ? ` (+${label(t.unconfirmed, t.asset)} unconfirmed)` : ""}
              </span>
            </div>
          ))}
        </div>
      )}
      {rows.length === 0 ? (
        <p className="muted">No payments yet.</p>
      ) : (
        <ol className="calls">
          {rows.slice(0, 40).map((r, i) => {
            const url = paymentTxUrl(r.network, r.tx);
            return (
              <li key={`${r.tx}:${i}`} className={r.confirmed ? "call" : "call call-failed"}>
                <span className={r.confirmed ? "sig ok" : "sig err"}>{r.confirmed ? "✅" : "…"}</span>
                <div className="call-body">
                  <p className="call-head">
                    <span className="muted small">
                      <Clock at={r.at} />
                    </span>{" "}
                    {label(r.amount, r.asset)} → <span className="mono">{short(r.payTo, 4)}</span>
                    {knownPayee(r.payTo) ? <span className="check ok small"> treasury ✓</span> : <span className="error small"> not the resolved treasury</span>}
                  </p>
                  <p className="small muted">
                    {r.member ? `answered by ${memberLabel(r.member, stage)}` : "member unproven"} ·{" "}
                    {url ? (
                      <a href={url} target="_blank" rel="noreferrer" className="mono">
                        {short(r.tx, 4)}
                      </a>
                    ) : (
                      <span className="mono">{short(r.tx, 4)}</span>
                    )}
                    {!r.confirmed && " · settlement not confirmed on-chain"}
                  </p>
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
