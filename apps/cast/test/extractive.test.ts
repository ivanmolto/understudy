import { describe, expect, it } from "vitest";
import { EXTRACTIVE_MODEL, briefWithFallback, extractiveBrief, pageMeta } from "../src/extractive.js";
import { htmlToText } from "../src/page.js";

const HTML = `<!doctype html><html><head>
  <title>Understudy &amp; Friends - Wikipedia</title>
  <meta name="description" content="An understudy learns the lines of a regular actor &quot;just in case&quot;.">
  <meta property="og:title" content="ignored, the title tag wins">
  <script>var h1 = "<h1>not a heading</h1>";</script>
</head><body>
  <h1>Understudy</h1>
  <h2>Contents</h2>
  <h2>History</h2><p>Understudies have been used in theatre for centuries. They step in when the lead cannot perform. Some go on to fame.</p>
  <h3>In <i>opera</i></h3>
  <h2>See also</h2>
</body></html>`;

describe("pageMeta", () => {
  it("title, description and h1–h3 from the HTML (entities decoded, scripts ignored)", () => {
    expect(pageMeta(HTML)).toEqual({
      title: "Understudy & Friends - Wikipedia",
      description: 'An understudy learns the lines of a regular actor "just in case".',
      headings: ["Understudy", "Contents", "History", "In opera", "See also"],
      lead: "Understudies have been used in theatre for centuries. They step in when the lead cannot perform. Some go on to fame.",
    });
  });
  it("falls back to og:title; missing pieces are undefined", () => {
    expect(pageMeta(`<meta content='OG' property='og:title'><p>x</p>`)).toEqual({ title: "OG", description: undefined, headings: [], lead: undefined });
  });
  it("lead = the first real <p>, skipping short ones and citation marks", () => {
    const html = `<div class="ambox">This article needs citations. Please help improve it by adding reliable sources today.</div>
      <p>Short.</p><p>Failover ( FO ) [ a ] is switching to a standby server<sup>[1]</sup> when the primary fails , automatically and quickly.</p>`;
    expect(pageMeta(html).lead).toBe("Failover (FO) is switching to a standby server when the primary fails, automatically and quickly.");
  });
});

describe("extractiveBrief", () => {
  it("fills the role's shape from the page itself and says so in caveats", () => {
    const b = extractiveBrief({ url: "https://e.org/u", text: htmlToText(HTML), truncated: false, meta: pageMeta(HTML) }, "credit balance too low");
    expect(b.title).toBe("Understudy & Friends - Wikipedia");
    expect(b.summary).toBe('An understudy learns the lines of a regular actor "just in case".');
    expect(b.key_points).toEqual(["History", "In opera"]); // the title's own heading and navigation are skipped
    expect(b.entities).toEqual([]);
    expect(b.caveats[0]).toContain("Extractive brief: the language model was unavailable (credit balance too low)");
  });
  it("no description → the opening sentences of the text, and a caveat", () => {
    const html = HTML.replace(/<meta name="description"[^>]*>/, "");
    const b = extractiveBrief({ url: "https://e.org/u", text: htmlToText(html), truncated: true, meta: pageMeta(html) }, "x");
    expect(b.summary).toBe("Understudies have been used in theatre for centuries. They step in when the lead cannot perform. Some go on to fame.");
    expect(b.caveats).toContain("The page has no meta description; the summary is its opening paragraph.");
    expect(b.caveats).toContain("The page text was cut to fit.");
  });
  it("plain text page with no meta: title from the first short line, else the URL", () => {
    expect(extractiveBrief({ url: "https://e.org/t", text: "Hello\nworld", truncated: false }, "x").title).toBe("Hello");
    expect(extractiveBrief({ url: "https://e.org/t", text: "", truncated: false }, "x")).toMatchObject({ title: "https://e.org/t", summary: "The page has no text." });
  });
});

describe("briefWithFallback", () => {
  const page = { url: "https://e.org/u", text: htmlToText(HTML), truncated: false, meta: pageMeta(HTML) };

  it("uses the LLM when it answers", async () => {
    const b = briefWithFallback(async () => ({ brief: { title: "LLM" }, model: "claude-opus-5-5" }), () => {});
    expect(await b(page)).toEqual({ url: page.url, truncated: false, model: "claude-opus-5-5", brief: { title: "LLM" } });
  });

  it("falls back on any LLM failure, logs once per outage, and switches back", async () => {
    const logs: string[] = [];
    let down = true;
    const b = briefWithFallback(async () => {
      if (down) throw new Error("400 Your credit balance is too low to access the Anthropic API. (request_id: req_1, path: /v1/messages)");
      return { brief: { title: "LLM" }, model: "m" };
    }, (l) => logs.push(l));
    const r1 = await b(page);
    await b(page);
    expect(r1.model).toBe(EXTRACTIVE_MODEL);
    expect((r1.brief as { caveats: string[] }).caveats[0]).toContain("credit balance is too low");
    expect((r1.brief as { caveats: string[] }).caveats[0]).not.toContain("request_id");
    expect(logs).toHaveLength(1);
    down = false;
    expect((await b(page)).model).toBe("m");
    expect(logs).toHaveLength(2);
    expect(logs[1]).toContain("LLM answers again");
  });

  it("CAST_LLM_MODEL=none: never calls an LLM", async () => {
    const r = await briefWithFallback(undefined, () => {})(page);
    expect(r.model).toBe(EXTRACTIVE_MODEL);
    expect((r.brief as { caveats: string[] }).caveats[0]).toContain("disabled by CAST_LLM_MODEL=none");
  });
});
