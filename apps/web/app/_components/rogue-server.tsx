"use client";

import { useState } from "react";
import { Ago } from "./live";

type Verdict = {
  ok: true;
  mode: "replay" | "forged";
  endpoint: string;
  block: string;
  claim: string;
  signer: string;
  signatureValid: boolean;
  verified: boolean;
  reason: string;
  listed: number;
  signedAt: number | null;
  wallet: "listed" | "lapsed" | "pruned";
};

const short = (a: string, n = 6) => (a.length > 2 * n + 2 ? `${a.slice(0, n + 2)}…${a.slice(-n)}` : a);

/** Calls the rogue endpoint once and shows the client's verdict, the same check the Audience makes on every answer. */
export function RogueServer() {
  const [busy, setBusy] = useState(false);
  const [v, setV] = useState<Verdict | null>(null);
  const [err, setErr] = useState<string | null>(null);

  async function go() {
    setBusy(true);
    setErr(null);
    try {
      const res = await fetch("/api/rogue", { method: "POST" });
      const body = (await res.json()) as Verdict | { ok: false; error: string };
      if (body.ok) setV(body);
      else setErr(body.error);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="rogue">
      <button type="button" className="rogue-button" onClick={go} disabled={busy}>
        {busy ? "Calling…" : "Call a rogue server"}
      </button>
      <p className="plug-note">
        A fake endpoint answers brief() like a cast member. It replays a real cast answer from a hot wallet ENS no longer lists, or, with none kept
        yet, signs its own with a key that was never in the cast.
      </p>
      {err && (
        <p className="plug-outcome err" role="status">
          {err}
        </p>
      )}
      {v && (
        <div className={v.verified ? "rogue-verdict bad" : "rogue-verdict"} role="status">
          <p>
            <span className={v.verified ? "sig err" : "sig ok"}>{v.verified ? "⚠" : "❌"}</span>{" "}
            <strong>{v.verified ? "Accepted — this should never happen" : "Rejected"}</strong>
          </p>
          <ul className="small">
            {v.mode === "replay" ? (
              <li>
                Replayed a <strong>real</strong> answer from <strong>{v.claim.split(".")[0]}</strong>, signed
                {v.signedAt !== null && (
                  <>
                    {" "}
                    <Ago at={v.signedAt * 1000} />
                  </>
                )}{" "}
                by its former hot wallet <span className="mono">{short(v.signer, 4)}</span>
                {v.wallet === "pruned" ? ", since pruned from the stage." : v.wallet === "lapsed" ? ", whose consent has lapsed." : "."}
              </li>
            ) : (
              <li>
                Forged: claimed to be <strong>{v.claim.split(".")[0]}</strong>, signed by <span className="mono">{short(v.signer, 4)}</span>, a key made for
                this one answer
              </li>
            )}
            <li>{v.signatureValid ? "Signature is cryptographically valid…" : "Signature doesn’t even recover."}</li>
            <li>
              …but {v.reason.replace(/^0x[0-9a-fA-F]{40}/, short(v.signer, 4))}. The stage lists {v.listed} verified hot wallet{v.listed === 1 ? "" : "s"} at block{" "}
              <span className="mono">{v.block}</span>.
            </li>
          </ul>
        </div>
      )}
    </div>
  );
}
