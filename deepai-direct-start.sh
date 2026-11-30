#!/usr/bin/env bash
# App-free DeepAI direct gateway (no DeepAI Code server, inspector, or app).
set -euo pipefail
H="${HOME:-/home/user}"
DIR="$H/Documents/Kay"
PORT="${DEEPAI_DIRECT_PORT:-4000}"
BIND="${DEEPAI_DIRECT_HOST:-127.0.0.1}"
LOG="${DEEPAI_DIRECT_LOG:-/tmp/deepai-direct.log}"

listens() { ss -ltn 2>/dev/null | awk '{print $4}' | grep -q ":$1$"; }
port_pid() { ss -ltnp 2>/dev/null | grep ":$1 " | grep -oP 'pid=\K[0-9]+' | head -1; }

if [ "${1:-}" = "--reload" ]; then
  PID="$(port_pid "$PORT")"
  if [ -n "$PID" ]; then
    kill -HUP "$PID"
    echo "reloaded accounts in pid $PID"
  else
    echo "gateway not running on $BIND:$PORT" >&2
    exit 1
  fi
  exit 0
fi

if ! listens "$PORT"; then
  echo "starting app-free DeepAI direct gateway on $BIND:$PORT ..."
  DEEPAI_DIRECT_PORT="$PORT" DEEPAI_DIRECT_HOST="$BIND" \
    setsid nohup node "$DIR/deepai-direct.mjs" >"$LOG" 2>&1 </dev/null &
  for _ in $(seq 1 20); do listens "$PORT" && break; sleep 0.3; done
fi
if ! listens "$PORT"; then
  echo "gateway failed to start; see $LOG" >&2
  exit 1
fi
curl -s "http://$BIND:$PORT/health" || true
echo
