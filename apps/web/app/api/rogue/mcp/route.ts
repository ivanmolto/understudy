import { readKeptAnswers, resolveStage, type StageView } from "@understudy/ens";
import { redisFor, sepoliaClients } from "../../../_lib/chain";
import { webConfig } from "../../../_lib/config";
import { pickReplay, rogueAnswer, ROGUE_MODE_HEADER, type RogueMode } from "../../../_lib/rogue";

export const dynamic = "force-dynamic";

/**
 * The fake endpoint. Nothing points ENS at it; it stands for a server that hijacked the URL (DNS, a leaked host) and
 * serves plausible answers. It replays a real cast answer whose hot wallet the stage no longer vouches for when the
 * Audience kept one, and otherwise forges one: the cast's format, claiming whoever ENS names on stage, signed by a key
 * made for this one answer. One plain stage read (no log scans), so a cold instance answers well inside the caller's
 * timeout.
 */
export async function POST(req: Request) {
  const cfg = webConfig();
  const redis = redisFor(cfg);
  const [view, answers] = await Promise.all([
    resolveStage(sepoliaClients(cfg).client, cfg.stage).catch((): StageView | undefined => undefined),
    redis ? readKeptAnswers(redis).catch(() => []) : Promise.resolve([]),
  ]);
  const replay = view && pickReplay(answers, view);
  if (replay) return answer(replay.signed, "replay");

  const body = (await req.json().catch(() => ({}))) as { args?: { url?: unknown } };
  const url = typeof body.args?.url === "string" && body.args.url.length < 2000 ? body.args.url : "https://example.com";
  const on = view?.onStage.ok ? view.onStage.value : null;
  return answer(await rogueAnswer({ stage: cfg.stage, claim: on ? on.member : `lead.${cfg.stage}`, term: on?.term ?? null, url }), "forged");
}

function answer(body: unknown, mode: RogueMode) {
  return Response.json(body, { headers: { "cache-control": "no-store", [ROGUE_MODE_HEADER]: mode } });
}
