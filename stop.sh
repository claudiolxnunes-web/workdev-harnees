#!/usr/bin/env bash
# Para os serviços iniciados por ./start.sh (e o preview do projeto).
set -uo pipefail

H="$(cd "$(dirname "$0")" && pwd)"
PIDS="$H/.home/pids"

curl -s -m 3 -X POST http://127.0.0.1:8790/stop >/dev/null 2>&1 || true

for n in app preview engine ollama; do
  f="$PIDS/$n.pid"
  if [ -f "$f" ]; then
    pid="$(cat "$f")"
    kill "$pid" 2>/dev/null || true
    rm -f "$f"
    echo "parado: $n ($pid)"
  fi
done

echo "WorkDev Harness parado."
