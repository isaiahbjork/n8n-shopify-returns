#!/usr/bin/env bash
# Stops what scripts/up.sh started. Keeps the n8n volume (returns-n8n-data) unless you pass --volumes.
set -uo pipefail
cd "$(dirname "$0")/.."
docker rm -f returns-n8n returns-mailpit >/dev/null 2>&1 && echo "containers removed"
if [ -f .run/standins.pid ]; then kill "$(cat .run/standins.pid)" 2>/dev/null && echo "stand-ins stopped"; fi
if [ "${1:-}" = "--volumes" ]; then docker volume rm returns-n8n-data >/dev/null && echo "volume removed"; fi
docker network rm returns >/dev/null 2>&1 || true
