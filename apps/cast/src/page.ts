/**
 * Fetch one public web page for brief(). The URL comes from whoever pays, so the fetch is guarded: https only, no
 * credentials in the URL, every hop (redirects included, max 3) must resolve to public addresses only, 10 s timeout,
 * 2 MB cap. HTML is reduced to text for the model; its title, description and headings are kept for the extractive
 * fallback (extractive.ts).
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { pageMeta, type PageMeta } from "./extractive.js";

export const MAX_PAGE_BYTES = 2_000_000;
export const MAX_PAGE_CHARS = 60_000;
/** One deadline for the whole fetch: every redirect hop and the body read share it (the paid-call budget counts on it). */
export const PAGE_TIMEOUT_MS = 10_000;
export const MAX_REDIRECTS = 3;

export class PageError extends Error {
  override name = "PageError";
}

function isPrivateV4(ip: string): boolean {
  const [a = 0, b = 0] = ip.split(".").map(Number);
  return (
    a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19)) || a >= 224
  );
}

export function isPublicIp(ip: string): boolean {
  if (isIP(ip) === 4) return !isPrivateV4(ip);
  const v6 = ip.toLowerCase();
  if (v6.startsWith("::ffff:")) return isPublicIp(v6.slice(7));
  return !(v6 === "::" || v6 === "::1" || v6.startsWith("fc") || v6.startsWith("fd") || v6.startsWith("fe8") ||
    v6.startsWith("fe9") || v6.startsWith("fea") || v6.startsWith("feb") || v6.startsWith("ff"));
}

export async function checkPublicUrl(raw: string, resolve = lookup): Promise<URL> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new PageError("not a URL");
  }
  if (u.protocol !== "https:") throw new PageError("only https URLs are briefed");
  if (u.username || u.password) throw new PageError("URL must not carry credentials");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const addrs = isIP(host) ? [{ address: host }] : await resolve(host, { all: true }).catch(() => []);
  if (addrs.length === 0) throw new PageError(`cannot resolve ${host}`);
  if (!addrs.every((a) => isPublicIp(a.address))) throw new PageError(`${host} resolves to a non-public address`);
  return u;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|noscript|svg|template)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] === "#") {
        const code = e[1]?.toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/[ \t\f\v\r]+/g, " ")
    .replace(/ *\n[ \n]*/g, "\n")
    .trim();
}

export async function fetchPage(raw: string, fetchImpl: typeof fetch = fetch, resolve = lookup) {
  let url = await checkPublicUrl(raw, resolve);
  const signal = AbortSignal.timeout(PAGE_TIMEOUT_MS);
  for (let hop = 0; ; hop++) {
    const res = await fetchImpl(url, {
      redirect: "manual",
      signal,
      headers: { accept: "text/html,text/plain;q=0.9,*/*;q=0.1", "user-agent": "UnderstudyScribe/1.0" },
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      if (hop >= MAX_REDIRECTS) throw new PageError("too many redirects");
      url = await checkPublicUrl(new URL(res.headers.get("location")!, url).toString(), resolve);
      continue;
    }
    if (!res.ok) throw new PageError(`page answered HTTP ${res.status}`);
    const type = res.headers.get("content-type") ?? "";
    if (!/text\/|html|xml|json/i.test(type)) throw new PageError(`unsupported content type ${type || "(none)"}`);
    const reader = res.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_PAGE_BYTES) {
        await reader.cancel();
        break;
      }
      chunks.push(value);
    }
    const body = new TextDecoder().decode(Buffer.concat(chunks));
    const html = /html/i.test(type);
    const text = html ? htmlToText(body) : body.trim();
    const truncated = size > MAX_PAGE_BYTES || text.length > MAX_PAGE_CHARS;
    const meta: PageMeta = html ? pageMeta(body) : { headings: [] };
    return { url: url.toString(), text: text.slice(0, MAX_PAGE_CHARS), truncated, meta };
  }
}
