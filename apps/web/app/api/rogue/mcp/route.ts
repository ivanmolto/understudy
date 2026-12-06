import { parseOnStage, readKeptAnswers, readText, ON_STAGE_KEY } from "@understudy/ens";
import { redisFor, sepoliaClients } from "../../../_lib/chain";
import { webConfig } from "../../../_lib/config";
import { readStageView } from "../../../_lib/records";
import { pickReplay, rogueAnswer, ROGUE_MODE_HEADER, type RogueMode } from "../../../_lib/rogue";

export const dynamic = "force-dynamic";

/**
 * The fake endpoint. Nothing points ENS at it; it stands for a server that hijacked the URL (DNS, a leaked host) and
 * serves plausible answers. It replays a real cast answer whose hot wallet the stage no longer vouches for when the
 * Audience kept one, and otherwise forges one: the cast's format, claiming whoever ENS names on stage, signed by a key
 * made for this one answer.
 */
export async function POST(req: Request) {
  const cfg = webConfig();
  const redis = redisFor(cfg);
  if (redis) {
    try {
      const [answers, { view }] = await Promise.all([readKeptAnswers(redis), readStageView("sepolia")]);
      const replay = pickReplay(answers, view);
      if (replay) return answer(replay.signed, "replay");
    } catch {
      // no replay to offer: forge one below
    }
  }
  const body = (await req.json().catch(() => ({}))) as { args?: { url?: unknown } };
  const url = typeof body.args?.url === "string" && body.args.url.length < 2000 ? body.args.url : "https://example.com";
  const on = parseOnStage(await readText(sepoliaClients(cfg).client, cfg.stage, ON_STAGE_KEY).catch(() => ""));
  const claim = on.ok && on.value ? on.value.member : `lead.${cfg.stage}`;
  return answer(await rogueAnswer({ stage: cfg.stage, claim, term: on.ok ? (on.value?.term ?? null) : null, url }), "forged");
}

function answer(body: unknown, mode: RogueMode) {
  return Response.json(body, { headers: { "cache-control": "no-store", [ROGUE_MODE_HEADER]: mode } });
}
