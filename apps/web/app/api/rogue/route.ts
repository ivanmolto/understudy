import { resolveStage } from "@understudy/ens";
import { redisFor, sepoliaClients } from "../../_lib/chain";
import { readErrorText } from "../../_lib/errors";
import { webConfig } from "../../_lib/config";
import { checkRogue } from "../../_lib/rogue";

export const dynamic = "force-dynamic";

/** One call to the rogue endpoint, checked exactly as the Audience checks every answer (verifyResponse against ENS). */
export async function POST(req: Request) {
  const cfg = webConfig();
  try {
    const { status, body } = await checkRogue({
      endpoint: new URL("/api/rogue/mcp", req.url).toString(),
      resolve: () => resolveStage(sepoliaClients(cfg).client, cfg.stage),
      fetch,
      redis: redisFor(cfg),
    });
    return Response.json(body, { status, headers: { "cache-control": "no-store" } });
  } catch (e) {
    return Response.json({ ok: false, error: readErrorText(e) }, { status: 502 });
  }
}
