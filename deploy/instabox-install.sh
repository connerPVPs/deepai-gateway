#!/usr/bin/env bash
set -euo pipefail

VM="${VM:-ibssh_rvmhy6r7tww7fyctswjrhojvcq@ssh.instabox.sh}"
VM_PORT="${VM_PORT:-2222}"
DEST="${DEST:-/data/workspace/deepai}"
FLEET_MASTER="${FLEET_MASTER:-/data/workspace/fleet/master.mjs}"
FLEET_ENV="${FLEET_ENV:-/data/workspace/fleet/master.env}"
SERVICE_NAME="${SERVICE_NAME:-deepai-gateway}"

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SSH=(ssh -p "$VM_PORT" -o BatchMode=yes -o StrictHostKeyChecking=no "$VM")

if [[ ! -f "$ROOT/deepai-accounts.json" ]]; then
  echo "missing $ROOT/deepai-accounts.json; copy it from the machine that owns the accounts" >&2
  exit 1
fi

echo "== copying code =="
tar -C "$ROOT" -czf - \
  deepai-direct.mjs package.json package-lock.json \
  deploy/deepai-gateway.service deploy/patch-fleet-master.mjs \
  | "${SSH[@]}" "mkdir -p '$DEST' && tar -xzf - -C '$DEST'"

echo "== copying accounts (mode 600) =="
tar -C "$ROOT" -czf - deepai-accounts.json \
  | "${SSH[@]}" "tar -xzf - -C '$DEST' && chmod 600 '$DEST/deepai-accounts.json'"

echo "== installing node dependencies =="
"${SSH[@]}" "cd '$DEST' && npm ci --omit=dev --no-audit --no-fund"

echo "== writing env (MODEL_API_KEY is read from fleet master.env, never printed) =="
"${SSH[@]}" "set -euo pipefail
source '$FLEET_ENV'
umask 077
cat > '$DEST/deepai.env' <<EOF
DEEPAI_DIRECT_HOST=127.0.0.1
DEEPAI_DIRECT_PORT=4100
DEEPAI_ACCOUNTS_FILE=$DEST/deepai-accounts.json
DEEPAI_CATALOG_CACHE=$DEST/deepai-catalog.json
DEEPAI_DIRECT_KEY=\$MODEL_API_KEY
EOF
chmod 600 '$DEST/deepai.env'"

echo "== installing $SERVICE_NAME =="
"${SSH[@]}" "sudo install -m 644 '$DEST/deploy/deepai-gateway.service' '/etc/systemd/system/$SERVICE_NAME.service' \
  && sudo systemctl daemon-reload \
  && sudo systemctl enable --now '$SERVICE_NAME' \
  && sudo systemctl restart '$SERVICE_NAME'"

echo "== patching fleet master /deepai/* route =="
"${SSH[@]}" "node '$DEST/deploy/patch-fleet-master.mjs' '$FLEET_MASTER' \
  && sudo systemctl restart fleet-master"

echo "== waiting for services =="
sleep 3

echo "== verifying loopback gateway =="
"${SSH[@]}" "source '$FLEET_ENV'; curl -fsS -H \"Authorization: Bearer \$MODEL_API_KEY\" 'http://127.0.0.1:4100/v1/models' >/dev/null && echo gateway_ok"
echo "== verifying fleet proxy =="
"${SSH[@]}" "source '$FLEET_ENV'; curl -fsS -H \"Authorization: Bearer \$MODEL_API_KEY\" 'http://127.0.0.1:8443/deepai/v1/models' >/dev/null && echo proxy_ok"
echo "== done =="
