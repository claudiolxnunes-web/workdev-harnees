#!/usr/bin/env bash
# Para os serviços iniciados por ./start.sh (e o preview do projeto).
set -uo pipefail

H="$(cd "$(dirname "$0")" && pwd)"
PIDS="$H/.home/pids"
SECRETS="$H/.home/secrets"

TOKEN="${PREVIEW_TOKEN:-}"
if [ -z "$TOKEN" ] && [ -s "$SECRETS/preview-token" ]; then TOKEN="$(cat "$SECRETS/preview-token")"; fi

if [ -n "$TOKEN" ]; then
  curl -s -m 3 -X POST http://127.0.0.1:8790/stop \
    -H "x-workdev-token: $TOKEN" -H "Origin: http://127.0.0.1:5273" >/dev/null 2>&1 || true
fi

for n in app preview engine local-queue ollama; do
  f="$PIDS/$n.pid"
  if [ -f "$f" ]; then
    pid="$(cat "$f")"
    kill "$pid" 2>/dev/null || true
    rm -f "$f"
    echo "parado: $n ($pid)"
  fi
done

echo "WorkDev Harness parado."
