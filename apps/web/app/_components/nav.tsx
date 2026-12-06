import Link from "next/link";
import type { NetKey } from "../_lib/config";
import { Wordmark } from "../_brand/wordmark";

const PAGES = [
  { href: "/", label: "Stage" },
  { href: "/cast", label: "Cast" },
  { href: "/pay", label: "Pay" },
  { href: "/resolve", label: "Resolve" },
] as const;

type Path = (typeof PAGES)[number]["href"];

/** `href` with `?net=mainnet` kept (Sepolia is the default and stays out of the URL), plus extra query params. */
export function withNet(href: string, net: NetKey, extra: Record<string, string> = {}): string {
  const q = new URLSearchParams({ ...(net === "mainnet" ? { net } : {}), ...extra }).toString();
  return q ? `${href}?${q}` : href;
}

/** Site header: wordmark, the four pages, and the Sepolia/Mainnet toggle (same page, other network). */
export function Nav({ path, net, keep = {} }: { path: Path; net: NetKey; keep?: Record<string, string> }) {
  return (
    <nav className="nav" aria-label="Pages">
      <Link href={withNet("/", net)} className="nav-brand" aria-label="Understudy, the stage">
        <Wordmark size={22} />
      </Link>
      <ul className="nav-links">
        {PAGES.map((p) => (
          <li key={p.href}>
            <Link href={withNet(p.href, net, p.href === path ? keep : {})} aria-current={p.href === path ? "page" : undefined}>
              {p.label}
            </Link>
          </li>
        ))}
      </ul>
      <div className="net-toggle" role="group" aria-label="Network">
        {(["sepolia", "mainnet"] as const).map((n) => (
          <Link key={n} href={withNet(path, n, keep)} aria-current={n === net ? "true" : undefined} className={n === net ? "on" : undefined}>
            {n === "sepolia" ? "Sepolia" : "Mainnet"}
          </Link>
        ))}
      </div>
    </nav>
  );
}

/** Shown on every mainnet view: what mainnet holds and what it doesn't. */
export function MainnetNote() {
  return (
    <p className="net-note">
      <strong>Mainnet: records only — live failover runs on Sepolia.</strong> On mainnet the stage name carries its identity, payment and ENSIP-25
      records. The cast and the Stage Manager never write there on their own, so the mainnet endpoint goes stale after the next Sepolia takeover
      and its ENSIP-28 owned accounts stay empty.
    </p>
  );
}

/** A stage or name read that failed: a name that isn't there is a calm note, anything else an error. */
export function ReadError({ e }: { e: { text: string; missing: boolean } }) {
  return <section className={e.missing ? "card muted" : "card error"}>{e.text}</section>;
}
