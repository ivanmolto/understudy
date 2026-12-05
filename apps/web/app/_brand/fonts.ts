import { Fraunces, JetBrains_Mono } from "next/font/google";

/** Playbill serif for the wordmark and headings. */
export const displayFont = Fraunces({
  subsets: ["latin"],
  variable: "--font-display",
  display: "swap",
});

/** Anything read from chain: names, keys, addresses, tx hashes. */
export const monoFont = JetBrains_Mono({
  subsets: ["latin"],
  variable: "--font-mono",
  display: "swap",
});
