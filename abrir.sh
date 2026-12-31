#!/usr/bin/env bash
# Atalho: sobe o WorkDev Harness (se ainda não estiver de pé) e abre o app no navegador.
set -uo pipefail
H="$(cd "$(dirname "$0")" && pwd)"
cd "$H"
./start.sh
for _ in $(seq 1 40); do
  if curl -sf -m 1 http://127.0.0.1:5273/ >/dev/null 2>&1; then break; fi
  sleep 0.5
done
if command -v xdg-open >/dev/null 2>&1; then
  xdg-open "http://127.0.0.1:5273/" >/dev/null 2>&1 &
else
  echo "Abra http://127.0.0.1:5273/ no navegador."
fi
