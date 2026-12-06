import { webConfig } from "../../_lib/config";
import { readStageRecords, redisFor, sepoliaClients } from "../../_lib/chain";
import { readErrorText } from "../../_lib/errors";
import { plugState, pullThePlug } from "../../_lib/plug";

export const dynamic = "force-dynamic";

/** Cooldown and the last pull, for the button. */
export async function GET() {
  const cfg = webConfig();
  const redis = redisFor(cfg);
  if (!redis) return Response.json({ configured: false, retryAfter: 0, last: null });
  return Response.json({ configured: Boolean(cfg.killSecret), ...(await plugState(redis)) }, { headers: { "cache-control": "no-store" } });
}

/** Resolve the on-stage endpoint from ENS and kill it (see app/_lib/plug.ts). */
export async function POST() {
  const cfg = webConfig();
  try {
    const { status, body } = await pullThePlug({
      readStage: () => readStageRecords(sepoliaClients(cfg).client, cfg.stage),
      redis: redisFor(cfg),
      secret: cfg.killSecret,
      cooldownSeconds: cfg.cooldownSeconds,
      fetch,
      now: Date.now,
    });
    return Response.json(body, { status, headers: { "cache-control": "no-store" } });
  } catch (e) {
    return Response.json({ ok: false, error: `Could not read the stage: ${readErrorText(e)}` }, { status: 502 });
  }
}
