import { palette } from "./palette";

// The ghost light: the one bulb a theatre leaves burning on an empty stage.
// Inline styles and plain SVG shapes only, so ImageResponse (Satori) can
// render it too. Keep in step with app/icon.svg.
export function GhostLight({
  size = 64,
  lit = true,
  tile = false,
  title,
}: {
  size?: number;
  /** false draws the bulb dark: a cast member waiting in the wings. */
  lit?: boolean;
  /** Draw the dark rounded tile behind the lamp (app icons). */
  tile?: boolean;
  /** Accessible name; without it the mark is decorative. */
  title?: string;
}) {
  const bulb = lit ? palette.light : palette.wingsDim;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      xmlns="http://www.w3.org/2000/svg"
      role={title ? "img" : undefined}
      aria-hidden={title ? undefined : true}
      aria-label={title}
    >
      {tile && <rect width="64" height="64" rx="14" fill={palette.stage} />}
      {lit && <circle cx="32" cy="19" r="13" fill={palette.light} fillOpacity="0.16" />}
      <circle cx="32" cy="19" r="7" fill={bulb} />
      <rect x="28.5" y="25.5" width="7" height="5" rx="1.5" fill={palette.wings} />
      <line x1="32" y1="30" x2="32" y2="50" stroke={palette.wings} strokeWidth="3" strokeLinecap="round" />
      <line x1="32" y1="48" x2="23" y2="55" stroke={palette.wings} strokeWidth="2.5" strokeLinecap="round" />
      <line x1="32" y1="48" x2="41" y2="55" stroke={palette.wings} strokeWidth="2.5" strokeLinecap="round" />
      <line x1="16" y1="58" x2="48" y2="58" stroke={palette.rule} strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}
