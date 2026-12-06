#!/usr/bin/env bash
set -euo pipefail
MEMBER="${MEMBER:?set MEMBER (lead|u1|u2)}"
MEMBER_HOST="${MEMBER_HOST:?set MEMBER_HOST, e.g. ${MEMBER}-1-2-3-4.sslip.io}"
STAGE_MANAGER_URL="${STAGE_MANAGER_URL:?set STAGE_MANAGER_URL}"
SM_HOST="${SM_HOST:-}"
AUDIENCE="${AUDIENCE:-0}"
IMAGE="${IMAGE:-understudy:t7}"
CADDY_IMAGE="caddy:2.10.2"
SECRETS=/opt/understudy
case "$MEMBER" in lead|u1|u2) ;; *) echo "MEMBER must be lead, u1 or u2" >&2; exit 1 ;; esac

need=("$MEMBER.env")
[ -n "$SM_HOST" ] && need+=("stage-manager.env")
[ "$AUDIENCE" = "1" ] && need+=("audience.env")
for f in "${need[@]}"; do
  [ -s "$SECRETS/$f" ] || { echo "missing $SECRETS/$f (deploy/README.md)" >&2; exit 1; }
  chmod 600 "$SECRETS/$f"
done

docker network inspect understudy >/dev/null 2>&1 || docker network create understudy >/dev/null
docker rm -f lead u1 u2 stage-manager audience caddy >/dev/null 2>&1 || true

# The Stage Manager first: members hand it their hot wallets on boot. ONE per stage (its queue is the only writer of
# accounts[...]); Docker's restart policy brings it back after a crash (it exits 1 on boot failures).
if [ -n "$SM_HOST" ]; then
  docker run -d --name stage-manager --network understudy --restart unless-stopped --log-opt max-size=20m \
    --env-file "$SECRETS/stage-manager.env" \
    -e ENS_NAMESPACE=understudy -e STAGE_MANAGER_PORT=8080 \
    "$IMAGE" node --enable-source-maps apps/stage-manager/dist/main.js
fi

# The cast member under its supervisor (exit 42 from /kill → back in 120 s as an understudy). Docker's restart policy
# keeps the supervisor itself alive.
docker run -d --name "$MEMBER" --network understudy --restart unless-stopped --log-opt max-size=20m \
  --env-file "$SECRETS/$MEMBER.env" \
  -e ENS_NAMESPACE=understudy -e CAST_MEMBER="$MEMBER" -e PORT=8080 \
  -e CAST_PUBLIC_URL="https://$MEMBER_HOST/mcp" \
  -e STAGE_MANAGER_URL="$STAGE_MANAGER_URL" \
  -e CAST_LLM_MODEL=claude-haiku-5-5 \
  "$IMAGE" apps/cast/bin/run.sh

# The Audience: outbound only (pays by name, logs to Upstash).
if [ "$AUDIENCE" = "1" ]; then
  docker run -d --name audience --network understudy --restart unless-stopped --log-opt max-size=20m \
    --env-file "$SECRETS/audience.env" \
    -e ENS_NAMESPACE=understudy \
    "$IMAGE" node --enable-source-maps apps/audience/dist/main.js
fi

# https in front. While the member is down (killed, restarting) Caddy answers 502, so the other members' probes fail.
{
  echo "$MEMBER_HOST {"
  echo "  reverse_proxy $MEMBER:8080"
  echo "}"
  if [ -n "$SM_HOST" ]; then
    echo "$SM_HOST {"
    echo "  reverse_proxy stage-manager:8080"
    echo "}"
  fi
} > "$SECRETS/Caddyfile"
chmod 644 "$SECRETS/Caddyfile"
docker run -d --name caddy --network understudy --restart unless-stopped --log-opt max-size=20m \
  -p 80:80 -p 443:443 -v caddy_data:/data -v "$SECRETS/Caddyfile:/etc/caddy/Caddyfile:ro" \
  "$CADDY_IMAGE"

docker ps --format 'table {{.Names}}\t{{.Status}}\t{{.Image}}'
