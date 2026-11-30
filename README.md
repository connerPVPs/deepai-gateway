# DeepAI Gateway

App-free, OpenAI-compatible gateway for a private pool of DeepAI Code accounts. It speaks `/v1/models` and `/v1/chat/completions`, rotates across accounts, loads the model catalog from upstream, and performs lightweight health/cooldown checks.

This repo contains **no account keys and no API keys**. Keep `deepai-accounts.json` and `deepai.env` on the server only (mode `600`).

## Public endpoint

The gateway binds to loopback (`127.0.0.1:4100`). The existing instabox fleet master proxies it under `/deepai/*` on the published 8443 URL:

```
https://8443-agra35xygwyyuhqu3vhby6vdbu.instabox.tech/deepai/v1
```

Authentication is the fleet's existing `MODEL_API_KEY`:

```bash
KEY=... # MODEL_API_KEY from /data/workspace/fleet/master.env
curl -s https://8443-agra35xygwyyuhqu3vhby6vdbu.instabox.tech/deepai/v1/models \
  -H "Authorization: Bearer $KEY"

curl -s https://8443-agra35xygwyyuhqu3vhby6vdbu.instabox.tech/deepai/v1/chat/completions \
  -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"claude-haiku-5-5","messages":[{"role":"user","content":"say ok"}],"max_tokens":256,"stream":false}'
```

`/deepai/health` is also available with the same key. Requests without a valid key return `401`.

## Layout

- `deepai-direct.mjs` — gateway and account pool.
- `deepai-direct-start.sh` — local start helper.
- `deploy/deepai-gateway.service` — systemd unit for instabox.
- `deploy/patch-fleet-master.mjs` — idempotently adds the token-protected `/deepai/*` proxy to the fleet master; creates a timestamped backup.
- `deploy/instabox-install.sh` — copies code/accounts, writes env, installs the service, patches the fleet master, restarts it, and verifies loopback + proxy.
- `accounts.example.json` — account file shape (dummy key).

## Account file

`deepai-accounts.json` is an object with an `accounts` array. Each entry needs at least `name` and `apiKey` (the DeepAI UUID). Optional fields include `maxConcurrent`, `rpm`, `proxy`, and `enabled`. See `accounts.example.json`.

The file must stay on the server at `/data/workspace/deepai/deepai-accounts.json`, owned by `user`, mode `600`. It is git-ignored.

## Deploy on instabox

Prerequisites: SSH access to the instabox VM, passwordless sudo, and a local `deepai-accounts.json`.

```bash
bash deploy/instabox-install.sh
```

The script:
1. Copies `deepai-direct.mjs`, `package.json`, `package-lock.json`, and `deploy/` to `/data/workspace/deepai`.
2. Copies `deepai-accounts.json` with mode `600`.
3. Runs `npm ci --omit=dev`.
4. Writes `deepai.env`, with `DEEPAI_DIRECT_KEY` set to the fleet `MODEL_API_KEY`.
5. Installs/enables `deepai-gateway.service`.
6. Patches `/data/workspace/fleet/master.mjs` and restarts `fleet-master`.
7. Verifies `127.0.0.1:4100/v1/models` and `127.0.0.1:8443/deepai/v1/models`.

Useful overrides: `VM`, `VM_PORT`, `DEST`, `FLEET_MASTER`, `FLEET_ENV`, `SERVICE_NAME`.

## Manual verification

```bash
ssh -p 2222 ibssh_rvmhy6r7tww7fyctswjrhojvcq@ssh.instabox.sh
source /data/workspace/fleet/master.env
curl -fsS -H "Authorization: Bearer $MODEL_API_KEY" http://127.0.0.1:4100/v1/models | head
curl -fsS -H "Authorization: Bearer $MODEL_API_KEY" http://127.0.0.1:8443/deepai/v1/models | head
sudo systemctl status deepai-gateway --no-pager
sudo systemctl status fleet-master --no-pager
```

## Notes

- Some free accounts return `403 machine_required` from `/theos` (daily balance unavailable) but still serve chat completions. The gateway does not require a Theos balance to route chat.
- Haiku is free; Sonnet is token-metered. Use `max_tokens >= 256` for reliable non-empty chat content.
- The gateway is loopback-only; do not bind it to `0.0.0.0`. Public access is exclusively through the fleet master's token-protected `/deepai` route.
- Use only accounts you are authorized to use, and follow the upstream provider's terms.
