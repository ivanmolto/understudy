/**
 * The smallest Upstash Redis REST client we need (plan T6/T8a): one command or a pipeline over HTTPS, so the same code
 * runs on any host and in Vercel serverless functions. https://upstash.com/docs/redis/features/restapi
 *
 *   POST <url>            body ["LPUSH","k","v"]            → { result } | { error }
 *   POST <url>/pipeline   body [["LPUSH",…],["LTRIM",…]]    → [{ result } | { error }, …]
 *
 * The token is a bearer secret: never log it or put it in an error message.
 */

export type UpstashCreds = { url: string; token: string };

export type Upstash = {
  command<T = unknown>(args: readonly (string | number)[]): Promise<T>;
  pipeline(cmds: readonly (readonly (string | number)[])[]): Promise<unknown[]>;
};

export class UpstashError extends Error {
  override name = "UpstashError";
}

export function upstash(creds: UpstashCreds, fetchImpl: typeof fetch = fetch, timeoutMs = 10_000): Upstash {
  const base = creds.url.replace(/\/+$/, "");
  let u: URL;
  try {
    u = new URL(base);
  } catch {
    throw new UpstashError("UPSTASH_REDIS_REST_URL is not a URL");
  }
  if (u.protocol !== "https:") throw new UpstashError("UPSTASH_REDIS_REST_URL must be https");

  async function post(path: string, body: unknown): Promise<unknown> {
    let res: Response;
    try {
      res = await fetchImpl(`${base}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${creds.token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new UpstashError(`Upstash unreachable: ${(e as Error).name === "TimeoutError" ? `timeout after ${timeoutMs} ms` : (e as Error).message}`);
    }
    const json = (await res.json().catch(() => undefined)) as unknown;
    if (!res.ok) {
      const msg = typeof json === "object" && json && "error" in json ? String((json as { error: unknown }).error) : "";
      throw new UpstashError(`Upstash HTTP ${res.status}${msg ? `: ${msg}` : ""}`);
    }
    return json;
  }

  const unwrap = (r: unknown): unknown => {
    if (typeof r !== "object" || r === null) throw new UpstashError("Upstash: unexpected response");
    if ("error" in r) throw new UpstashError(`Upstash: ${String((r as { error: unknown }).error)}`);
    return (r as { result?: unknown }).result;
  };

  return {
    async command<T>(args: readonly (string | number)[]) {
      return unwrap(await post("", args)) as T;
    },
    async pipeline(cmds) {
      const out = await post("/pipeline", cmds);
      if (!Array.isArray(out)) throw new UpstashError("Upstash: pipeline answer is not an array");
      return out.map(unwrap);
    },
  };
}

/** Credentials from the environment, or undefined when either variable is unset. */
export function upstashFromEnv(env: Record<string, string | undefined>): UpstashCreds | undefined {
  const url = env.UPSTASH_REDIS_REST_URL;
  const token = env.UPSTASH_REDIS_REST_TOKEN;
  return url && token ? { url, token } : undefined;
}
