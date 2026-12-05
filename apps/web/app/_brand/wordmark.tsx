import { GhostLight } from "./ghost-light";

/** Ghost light plus "understudy" in the display serif. `size` is the type size in px. */
export function Wordmark({ size = 28 }: { size?: number }) {
  return (
    <span className="wordmark" style={{ fontSize: size }}>
      <GhostLight size={Math.round(size * 1.5)} />
      <span>understudy</span>
    </span>
  );
}
