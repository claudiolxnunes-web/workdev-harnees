#!/usr/bin/env bash
# Sobe o WorkDev Harness inteiro (Ollama, engine opencode, preview manager, app web).
# Uso: ./start.sh    (define DEEPSEEK_API_KEY se quiser os modelos DeepSeek fora do DSH)
set -uo pipefail

H="$(cd "$(dirname "$0")" && pwd)"
cd "$H"

export PATH="$H/.bun/bin:$PATH"
export XDG_DATA_HOME="$H/.home/share"
export XDG_CONFIG_HOME="$H/.home/config"
export XDG_CACHE_HOME="$H/.home/cache"
export XDG_STATE_HOME="$H/.home/state"
export TMPDIR="$H/.home/tmp"
export OPENCODE_TEST_HOME="$H/.home"
export OPENCODE_PASSWORD="${OPENCODE_PASSWORD:-devpass}"

PIDS="$H/.home/pids"
LOGS="$H/.home/logs"
mkdir -p "$XDG_DATA_HOME" "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME" "$XDG_STATE_HOME" "$TMPDIR" "$H/.home/ollama-models" "$PIDS" "$LOGS"

up() { curl -sf -m 1 "$@" >/dev/null 2>&1; }

# 1) Ollama local
if ! up http://127.0.0.1:11434/api/version; then
  echo "subindo ollama…"
  ( OLLAMA_MODELS="$H/.home/ollama-models" OLLAMA_HOST=127.0.0.1:11434 \
      nohup ollama serve > "$LOGS/ollama.log" 2>&1 & echo $! > "$PIDS/ollama.pid" )
fi

# 2) Engine opencode (serve)
if ! up -u "opencode:$OPENCODE_PASSWORD" http://127.0.0.1:4096/api/info; then
  if [ -z "${DEEPSEEK_API_KEY:-}" ] && [ -n "${DSH_SECRET_DEEPSEEK_API_KEY:-}" ]; then
    export DEEPSEEK_API_KEY="$DSH_SECRET_DEEPSEEK_API_KEY"
  fi
  echo "subindo engine opencode na 4096…"
  ( cd "$H/playground" && \
      nohup bun --tsconfig-override="$H/engine/packages/cli/tsconfig.json" \
        "$H/engine/packages/cli/src/index.ts" serve --hostname 127.0.0.1 --port 4096 \
        > "$LOGS/engine.log" 2>&1 & echo $! > "$PIDS/engine.pid" )
fi

# 3) Preview manager (fs + git + dev server)
if ! up http://127.0.0.1:8790/health; then
  echo "subindo preview manager na 8790…"
  ( cd "$H" && PREVIEW_PORT=8790 nohup bun preview/server.ts > "$LOGS/preview.log" 2>&1 & echo $! > "$PIDS/preview.pid" )
fi

# 4) App web (Vite dev na 5273)
if ! up http://127.0.0.1:5273/; then
  echo "subindo app web na 5273…"
  ( cd "$H/app" && nohup bun run dev > "$LOGS/app.log" 2>&1 & echo $! > "$PIDS/app.pid" )
fi

sleep 1
echo
echo "WorkDev Harness:"
echo "  app:      http://127.0.0.1:5273"
echo "  engine:   http://127.0.0.1:4096  (user opencode, senha $OPENCODE_PASSWORD)"
echo "  preview:  http://127.0.0.1:8790"
echo "  ollama:   http://127.0.0.1:11434"
echo "  logs:     $LOGS"
echo "  parar:    ./stop.sh"
