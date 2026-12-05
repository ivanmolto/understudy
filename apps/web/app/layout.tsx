import type { Metadata, Viewport } from "next";
import type { CSSProperties, ReactNode } from "react";
import { displayFont, monoFont } from "./_brand/fonts";
import { palette, paletteCssVars } from "./_brand/palette";
import "./globals.css";

// Social cards need absolute URLs. On Vercel the production host comes from the
// environment, so nothing here names the domain.
const productionHost = process.env.VERCEL_PROJECT_PRODUCTION_URL;

export const metadata: Metadata = {
  metadataBase: new URL(productionHost ? `https://${productionHost}` : "http://localhost:3000"),
  title: "Understudy",
  description: "When your agent goes down, the show goes on.",
  applicationName: "Understudy",
  openGraph: {
    title: "Understudy",
    description: "When your agent goes down, the show goes on.",
    siteName: "Understudy",
    type: "website",
  },
  twitter: { card: "summary_large_image" },
};

export const viewport: Viewport = {
  themeColor: palette.stage,
  colorScheme: "dark",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html
      lang="en"
      className={`${displayFont.variable} ${monoFont.variable}`}
      style={paletteCssVars() as CSSProperties}
    >
      <body>{children}</body>
    </html>
  );
}
