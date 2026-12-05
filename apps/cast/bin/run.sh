#!/usr/bin/env bash
# Supervisor for one cast member (plan T4). The host's restart policy keeps this script alive; this script keeps the
# member alive:
#   exit 42 (/kill, "Pull the plug")  → wait CAST_RESTART_DELAY_SECONDS (default 120), restart; the member rejoins as
#                                       an understudy (it never writes on boot)
#   exit 78 (config / ENS says it can't perform) → stop: restarting would loop on the same error
#   any other exit (crash)             → restart after a backoff: 1 s, doubling per crash in a row up to 60 s; a
#                                       member that ran ≥ 60 s before crashing starts again from 1 s (so an RPC
#                                       outage at boot doesn't hammer the RPC every second)
# SIGTERM/SIGINT stop the member and the supervisor. Usage: apps/cast/bin/run.sh   (env: see .env.example, T4 block)
set -u
cd "$(dirname "$0")/.." || exit 1
DELAY="${CAST_RESTART_DELAY_SECONDS:-120}"
ENTRY="${CAST_ENTRY:-dist/main.js}"  # overridable for the supervisor test
child=0
stopping=0
backoff=1
MAX_BACKOFF=60
on_signal() {
  stopping=1
  [ "$child" -ne 0 ] && kill -TERM "$child" 2>/dev/null
}
trap on_signal TERM INT
say() { echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) [supervisor ${CAST_MEMBER:-?}] $*"; }

while :; do
  started=$SECONDS
  node --enable-source-maps "$ENTRY" &
  child=$!
  wait "$child"
  code=$?
  # `wait` returns early when a trapped signal arrives: wait again for the member to finish.
  if [ "$stopping" -eq 1 ]; then wait "$child" 2>/dev/null; say "stopped"; exit 0; fi
  child=0
  case "$code" in
    42) say "member killed via /kill; restarting in ${DELAY}s"
        sleep "$DELAY" & child=$!; wait "$child"; child=0
        [ "$stopping" -eq 1 ] && { say "stopped"; exit 0; } ;;
    78) say "member cannot perform (exit 78, see its log): not restarting"; exit 78 ;;
    *)  [ $((SECONDS - started)) -ge "$MAX_BACKOFF" ] && backoff=1
        say "member exited with $code; restarting in ${backoff}s"
        sleep "$backoff" & child=$!; wait "$child"; child=0
        [ "$stopping" -eq 1 ] && { say "stopped"; exit 0; }
        backoff=$((backoff * 2)); [ "$backoff" -gt "$MAX_BACKOFF" ] && backoff=$MAX_BACKOFF ;;
  esac
done
