import { ImageResponse } from "next/og";
import { GhostLight } from "./_brand/ghost-light";
import { palette } from "./_brand/palette";

export const size = { width: 180, height: 180 };
export const contentType = "image/png";

// iOS adds its own rounded mask, so the lamp sits on a full-bleed stage.
export default function AppleIcon() {
  return new ImageResponse(
    <div style={{ width: "100%", height: "100%", display: "flex", background: palette.stage }}>
      <GhostLight size={180} />
    </div>,
    size,
  );
}
