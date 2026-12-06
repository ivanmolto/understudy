"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

/** Re-renders the server page every `seconds` (fresh ENS read + Audience log), while the tab is visible. */
export function AutoRefresh({ seconds = 15 }: { seconds?: number }) {
  const router = useRouter();
  useEffect(() => {
    const id = setInterval(() => {
      if (document.visibilityState === "visible") router.refresh();
    }, seconds * 1000);
    return () => clearInterval(id);
  }, [router, seconds]);
  return null;
}

function useNow(tickMs = 1000) {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), tickMs);
    return () => clearInterval(id);
  }, [tickMs]);
  return now;
}

export function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s ago`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m ago`;
  return `${Math.floor(h / 24)}d ago`;
}

/** "3m 12s ago", ticking; the exact local time on hover. Server render shows UTC until hydration. */
export function Ago({ at }: { at: number }) {
  const now = useNow();
  const iso = new Date(at).toISOString();
  return (
    <time dateTime={iso} title={now === null ? iso : new Date(at).toLocaleString()} suppressHydrationWarning>
      {now === null ? `${iso.slice(11, 19)} UTC` : ago(now - at)}
    </time>
  );
}

/** Wall-clock time in the visitor's zone (HH:MM:SS). */
export function Clock({ at }: { at: number }) {
  const [label, setLabel] = useState<string>(`${new Date(at).toISOString().slice(11, 19)} UTC`);
  useEffect(() => setLabel(new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })), [at]);
  return (
    <time dateTime={new Date(at).toISOString()} suppressHydrationWarning>
      {label}
    </time>
  );
}

/** "1h 12m 03s left", ticking; "expired 3m ago" once past. */
export function Countdown({ to }: { to: number }) {
  const now = useNow();
  if (now === null) return <time dateTime={new Date(to).toISOString()}>{`${new Date(to).toISOString().slice(11, 19)} UTC`}</time>;
  const left = Math.round((to - now) / 1000);
  if (left <= 0) return <span className="err-text">expired {ago(now - to)}</span>;
  const h = Math.floor(left / 3600);
  const m = Math.floor((left % 3600) / 60);
  const s = left % 60;
  return (
    <time dateTime={new Date(to).toISOString()} title={new Date(to).toLocaleString()}>
      {h > 0 ? `${h}h ` : ""}
      {String(m).padStart(h > 0 ? 2 : 1, "0")}m {String(s).padStart(2, "0")}s left
    </time>
  );
}
