// The Understudy palette. One source: the layout turns it into CSS variables,
// and the generated images (icons, social card) read it directly because
// ImageResponse can't see CSS variables.
export const palette = {
  /** Page background: a dark stage, so the light means something. */
  stage: "#15120F",
  /** Cards and panels on the stage. */
  stageRaised: "#1E1A16",
  /** Hairlines and the floor line under the ghost light. */
  rule: "#3A332C",
  /** Cast members who are not on stage; the lamp stand. */
  wings: "#8A7F70",
  wingsDim: "#5A5148",
  /** Used only for whoever is on stage right now. */
  light: "#F5B83D",
  /** Takeovers and the "Pull the plug" button. */
  curtain: "#A3302A",
  curtainDeep: "#7E241F",
  /** Text. */
  playbill: "#F3EDE3",
  playbillMuted: "#B8AE9F",
  /** Signature checks. Kept apart from the theatre colours on purpose. */
  verified: "#5BB974",
  refused: "#E5534B",
} as const;

export type PaletteName = keyof typeof palette;

/** `stageRaised` → `--stage-raised`. */
export function cssVarName(name: PaletteName): string {
  return `--${name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
}

export function paletteCssVars(): Record<string, string> {
  return Object.fromEntries(
    (Object.keys(palette) as PaletteName[]).map((name) => [cssVarName(name), palette[name]]),
  );
}
