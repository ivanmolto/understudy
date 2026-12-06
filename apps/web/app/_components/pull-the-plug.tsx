"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

type Props = {
  /** Why it can't be pressed at all (e.g. a local run on stage, or not configured); undefined = it can. */
  disabledReason?: string;
  /** Seconds left on the shared cooldown when the page was rendered. */
  retryAfter: number;
  member: string | null;
  cooldownSeconds: number;
};

type Outcome = { kind: "ok" | "error"; text: string } | null;

export function PullThePlug({ disabledReason, retryAfter, member, cooldownSeconds }: Props) {
  const router = useRouter();
  const [until, setUntil] = useState<number>(() => Date.now() + retryAfter * 1000);
  const [left, setLeft] = useState(retryAfter);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome>(null);

  // The server's cooldown wins on every refresh; the local clock only counts it down in between.
  useEffect(() => setUntil(Date.now() + retryAfter * 1000), [retryAfter]);
  useEffect(() => {
    const tick = () => setLeft(Math.max(0, Math.ceil((until - Date.now()) / 1000)));
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [until]);

  async function pull() {
    setBusy(true);
    setOutcome(null);
    try {
      const res = await fetch("/api/pull-the-plug", { method: "POST" });
      const body = (await res.json()) as { ok: boolean; error?: string; retryAfter?: number; cooldownSeconds?: number; killed?: { member: string | null } };
      if (body.ok) {
        setOutcome({
          kind: "ok",
          text: `Plug pulled on ${body.killed?.member ?? "the member on stage"}. Watch the understudies: 3 missed probes (~30 s), then the first in line takes the stage on-chain.`,
        });
        setUntil(Date.now() + (body.cooldownSeconds ?? cooldownSeconds) * 1000);
      } else {
        setOutcome({ kind: "error", text: body.error ?? `HTTP ${res.status}` });
        if (body.retryAfter) setUntil(Date.now() + body.retryAfter * 1000);
      }
    } catch (e) {
      setOutcome({ kind: "error", text: (e as Error).message });
    } finally {
      setBusy(false);
      router.refresh();
    }
  }

  const blocked = disabledReason ?? (left > 0 ? `Cooldown: next pull in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}` : undefined);
  return (
    <div className="plug">
      <button type="button" className="plug-button" onClick={pull} disabled={busy || blocked !== undefined}>
        {busy ? "Pulling…" : "Pull the plug"}
      </button>
      <p className="plug-note">
        {blocked ?? `Kills ${member ?? "whoever is on stage"} for real. One pull every ${Math.round(cooldownSeconds / 60)} min, shared by everyone.`}
      </p>
      {outcome && (
        <p className={outcome.kind === "ok" ? "plug-outcome ok" : "plug-outcome err"} role="status">
          {outcome.text}
        </p>
      )}
    </div>
  );
}
