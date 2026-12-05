import { ImageResponse } from "next/og";
import { GhostLight } from "./_brand/ghost-light";
import { palette } from "./_brand/palette";

export const alt = "Understudy: when your agent goes down, the show goes on.";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

const WORDMARK = "understudy";
const TAGLINE = "When your agent goes down, the show goes on.";

// Satori needs TTF/OTF, and next/font only ships WOFF2, so ask Google Fonts for
// a TTF subset of just the glyphs we draw. Static route: this runs once at build.
// If the fetch fails, the card falls back to the default sans instead of failing the build.
async function loadFraunces(text: string): Promise<ArrayBuffer | null> {
  try {
    const cssUrl = `https://fonts.googleapis.com/css2?family=Fraunces:wght@600&text=${encodeURIComponent(text)}`;
    const css = await (await fetch(cssUrl)).text();
    const src = css.match(/src: url\((.+?)\) format\('(?:opentype|truetype)'\)/)?.[1];
    if (!src) return null;
    const font = await fetch(src);
    return font.ok ? await font.arrayBuffer() : null;
  } catch {
    return null;
  }
}

export default async function OpenGraphImage() {
  const fraunces = await loadFraunces(WORDMARK + TAGLINE);
  return new ImageResponse(
    <div
      style={{
        width: "100%",
        height: "100%",
        display: "flex",
        alignItems: "center",
        gap: 64,
        padding: "0 96px",
        background: palette.stage,
        color: palette.playbill,
        fontFamily: fraunces ? "Fraunces" : undefined,
      }}
    >
      <GhostLight size={300} />
      <div style={{ display: "flex", flexDirection: "column", gap: 24 }}>
        <div style={{ fontSize: 112, fontWeight: 600, letterSpacing: -3, lineHeight: 1 }}>{WORDMARK}</div>
        <div style={{ fontSize: 40, fontWeight: 600, color: palette.playbillMuted, lineHeight: 1.25, maxWidth: 640 }}>
          {TAGLINE}
        </div>
      </div>
    </div>,
    {
      ...size,
      fonts: fraunces ? [{ name: "Fraunces", data: fraunces, weight: 600, style: "normal" }] : undefined,
    },
  );
}
