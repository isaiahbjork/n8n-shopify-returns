#!/usr/bin/env bash
# Starts the local stack and loads the workflows: n8n 3.4.4 and Mailpit in Docker, the stand-ins on
# the host (Shopify order lookup, EasyPost labels, the timeline page), then scripts/provision.mjs.
# Same services as docker-compose.yml, with plain `docker run` so it works without the compose plugin.
#
#   npm run up
set -euo pipefail
cd "$(dirname "$0")/.."

N8N_PORT=${N8N_PORT:-45678}
MAILPIT_PORT=${MAILPIT_PORT:-45725}
STANDINS_PORT=${STANDINS_PORT:-45710}
N8N_IMAGE=${N8N_IMAGE:-n8nio/n8n:3.4.4}

mkdir -p .run
if [ -f .run/standins.pid ] && kill -0 "$(cat .run/standins.pid)" 2>/dev/null; then
  echo "stand-ins already running (pid $(cat .run/standins.pid))"
else
  STANDINS_PORT=$STANDINS_PORT nohup node standins/server.mjs > .run/standins.log 2>&1 &
  echo $! > .run/standins.pid
fi

docker network create returns >/dev/null 2>&1 || true
docker rm -f returns-n8n returns-mailpit >/dev/null 2>&1 || true
docker run -d --name returns-mailpit --network returns -p "$MAILPIT_PORT:8025" axllent/mailpit:v1.27 >/dev/null

# The store's timezone is the instance timezone, so "every day at 07:00" is 7 am in Phoenix.
docker run -d --name returns-n8n --network returns -p "$N8N_PORT:5678" \
  --add-host host.docker.internal:host-gateway \
  -v returns-n8n-data:/home/node/.n8n \
  -e GENERIC_TIMEZONE=America/Phoenix -e TZ=America/Phoenix \
  -e WEBHOOK_URL="http://localhost:$N8N_PORT/" \
  -e DB_SQLITE_POOL_SIZE=3 -e N8N_RUNNERS_MAX_CONCURRENCY=32 \
  -e N8N_BLOCK_ENV_ACCESS_IN_NODE=false \
  -e N8N_DIAGNOSTICS_ENABLED=false -e N8N_PERSONALIZATION_ENABLED=false -e N8N_SECURE_COOKIE=false \
  -e NODE_FUNCTION_ALLOW_BUILTIN=crypto \
  -e SHOPIFY_ADMIN_BASE="${SHOPIFY_ADMIN_BASE:-http://host.docker.internal:$STANDINS_PORT/shopify/admin/api/2026-10}" \
  -e EASYPOST_BASE="${EASYPOST_BASE:-http://host.docker.internal:$STANDINS_PORT/easypost}" \
  -e RETURNS_FROM="Hearthwood Coffee <returns@example.com>" \
  -e RETURNS_STAFF_TO=orders@example.com \
  -e KIT_ALERT_TO=orders@example.com -e KIT_ALERT_FROM=returns@example.com \
  -e KIT_SELF_BASE="http://localhost:5678" -e KIT_PUBLIC_BASE="http://localhost:$N8N_PORT" \
  "$N8N_IMAGE" >/dev/null

printf 'waiting for n8n'
for _ in $(seq 1 90); do
  if curl -fs "http://localhost:$N8N_PORT/healthz" >/dev/null 2>&1; then break; fi
  printf '.'; sleep 1
done
echo
[ "${SKIP_PROVISION:-}" = 1 ] || N8N_PORT=$N8N_PORT node scripts/provision.mjs ${@+"$@"}
echo "n8n       http://localhost:$N8N_PORT"
echo "mailpit   http://localhost:$MAILPIT_PORT"
echo "timeline  http://localhost:$STANDINS_PORT"
