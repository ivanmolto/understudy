/**
 * brief() without an LLM (T6: the API account can run dry). Fills the role's brief shape — title, summary, key_points,
 * entities, caveats — from what the page itself says: its <title>, meta description, headings and opening text.
 * Nothing is summarised, inferred or checked, and the brief says so in `caveats`; the result's `model` is
 * EXTRACTIVE_MODEL so no client or UI can mistake it for model output.
 */

export const EXTRACTIVE_MODEL = "none (extractive)";

export type PageMeta = { title?: string; description?: string; headings: string[]; lead?: string };

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const decode = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1]?.toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
const clean = (s: string) => decode(s.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();

function metaContent(html: string, names: string[]): string | undefined {
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    const key = /\b(?:name|property)\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1]?.toLowerCase();
    if (!key || !names.includes(key)) continue;
    const content = /\bcontent\s*=\s*"([^"]*)"|\bcontent\s*=\s*'([^']*)'/i.exec(tag);
    const v = clean(content?.[1] ?? content?.[2] ?? "");
    if (v) return v;
  }
  return undefined;
}

/** Title, description and h1–h3 headings from raw HTML (scripts and styles ignored). */
export function pageMeta(html: string): PageMeta {
  const body = html.replace(/<(script|style|noscript|svg|template)[\s\S]*?<\/\1>/gi, " ").replace(/<!--[\s\S]*?-->/g, " ");
  const title = clean(/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(body)?.[1] ?? "") || metaContent(body, ["og:title", "twitter:title"]);
  const description = metaContent(body, ["description", "og:description", "twitter:description"]);
  const headings: string[] = [];
  for (const m of body.matchAll(/<h([1-3])\b[^>]*>([\s\S]*?)<\/h\1>/gi)) {
    const h = clean(m[2] ?? "");
    if (h.length >= 3 && h.length <= 160 && !headings.includes(h)) headings.push(h);
    if (headings.length >= 30) break;
  }
  // The first real paragraph: Wikipedia-style banners, hatnotes and captions live in tables/divs, not <p>.
  let lead: string | undefined;
  for (const m of body.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)) {
    const t = clean(m[1] ?? "")
      .replace(/\[\s*(\d+|[a-z]|note \d+|citation needed)\s*\]/gi, "") // citation marks
      .replace(/\(\s+/g, "(")
      .replace(/\s+\)/g, ")")
      .replace(/\s+([,.;:!?])/g, "$1")
      .replace(/\s{2,}/g, " ")
      .trim();
    if (t.length >= 80 && /[.!?]/.test(t)) {
      lead = t;
      break;
    }
  }
  return { title: title || undefined, description, headings, lead };
}

const SKIP_HEADINGS =
  /^(contents|table of contents|on this page|documentation index|navigation( menu)?|menu|search|references|external links|see also|notes|footer|sidebar|get started|further reading)$/i;

/** The first sentences of the first prose-like lines (≥ 80 chars), up to `max` chars. */
function opening(text: string, max = 420): string | undefined {
  const prose = text.split("\n").map((l) => l.trim()).filter((l) => l.length >= 80 && /[.!?]/.test(l));
  let out = "";
  for (const line of prose) {
    for (const s of line.match(/[^.!?]+[.!?]+(\s|$)/g) ?? []) {
      if ((out + s).length > max) return out.trim() || line.slice(0, max).trim();
      out += s;
      if ((out.match(/[.!?](\s|$)/g) ?? []).length >= 3) return out.trim();
    }
  }
  return out.trim() || undefined;
}

export function extractiveBrief(page: { url: string; text: string; truncated: boolean; meta?: PageMeta }, why: string) {
  const meta = page.meta ?? { headings: [] };
  const firstLine = page.text.split("\n").find((l) => l.trim().length > 0)?.trim();
  const title = meta.title ?? meta.headings[0] ?? (firstLine && firstLine.length <= 160 ? firstLine : undefined) ?? page.url;
  const summary =
    meta.description ?? (meta.lead ? opening(meta.lead) ?? meta.lead.slice(0, 420) : undefined) ?? opening(page.text) ??
    (page.text ? page.text.slice(0, 300).trim() : "The page has no text.");
  // Headings that only repeat the title or the description aren't key points.
  const repeats = (h: string) => h === title || title.startsWith(`${h} `) || h === meta.description;
  const key_points = meta.headings.filter((h) => !repeats(h) && !SKIP_HEADINGS.test(h)).slice(0, 5);
  const caveats = [
    `Extractive brief: the language model was unavailable (${why}), so this lists the page's own title, description and headings. Nothing was summarised, inferred or checked.`,
    "Entities are not extracted without the language model.",
  ];
  if (!meta.description) caveats.push("The page has no meta description; the summary is its opening paragraph.");
  if (page.truncated) caveats.push("The page text was cut to fit.");
  if (!page.text) caveats.push("The page is empty.");
  return { title, summary, key_points, entities: [] as string[], caveats };
}

export type FetchedPage = { url: string; text: string; truncated: boolean; meta?: PageMeta };
export type LlmBrief = (page: FetchedPage) => Promise<{ brief: unknown; model: string }>;

/** CAST_LLM_MODEL=none: never call the LLM for brief() (no API spend at all). */
export const NO_LLM = "none";

/**
 * brief() with the LLM when it answers, the extractive brief when it doesn't (credits, auth, timeout, refusal,
 * unparsable reply). A page that can't be fetched still fails: there is nothing to brief, and nobody is charged.
 * Logs only when the LLM goes from working to failing and back, not on every call.
 */
export function briefWithFallback(llm: LlmBrief | undefined, log: (line: string) => void) {
  let failing = false;
  return async (page: FetchedPage) => {
    if (!llm) return { url: page.url, truncated: page.truncated, model: EXTRACTIVE_MODEL, brief: extractiveBrief(page, "disabled by CAST_LLM_MODEL=none") };
    try {
      const out = await llm(page);
      if (failing) log("LLM answers again: brief() uses it from now on");
      failing = false;
      return { url: page.url, truncated: page.truncated, model: out.model, brief: out.brief };
    } catch (e) {
      const why = (e as Error).message.split("\n")[0]!.replace(/\s*\(request_id:[^)]*\)/, "").slice(0, 160);
      if (!failing) log(`⚠️ LLM failed (${why}): brief() answers with the extractive brief until it is back`);
      failing = true;
      return { url: page.url, truncated: page.truncated, model: EXTRACTIVE_MODEL, brief: extractiveBrief(page, why) };
    }
  };
}
