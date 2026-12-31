#!/usr/bin/env bash
# Sobe o WorkDev Harness inteiro (Ollama, engine opencode, preview manager, app web).
# Uso: ./start.sh    (define DEEPSEEK_API_KEY se quiser os modelos DeepSeek fora do DSH)
set -uo pipefail

H="$(cd "$(dirname "$0")" && pwd)"
cd "$H"

export PATH="$H/.bun/bin:$PATH"
export PATH="$HOME/.local/bin:$PATH"   # uvx (MCPs ler_pagina_web/hora_e_fuso) fica em ~/.local/bin
export WORKDEV_HARNESS_HOME="$H"       # usado no opencode.json via {env:WORKDEV_HARNESS_HOME}

# 0) Launcher de isolamento (Landlock, sem root): compila se preciso.
SANDBOX_SRC="$H/sandbox/landlock-run.c"
SANDBOX_BIN="$H/.home/bin/landlock-run"
mkdir -p "$H/.home/bin"
# 0b) Wrapper de git: todo git chamado pelo Harness (motor, preview manager, revisor)
#     ignora hooks/fsmonitor/diff externo/filtros do projeto. Vai antes no PATH.
install -m 0755 "$H/sandbox/git-wrapper" "$H/.home/bin/git" || {
  echo "ERRO: não foi possível instalar $H/.home/bin/git (wrapper de git)." >&2
  exit 1
}
export PATH="$H/.home/bin:$H/.bun/bin:$PATH"
# 0b.1) SpannerCG (Google) — MCP de grafo de código. O wrapper aponta para a
# instalação global do usuário e usa a config dele (~/.config/spannercg), já que
# o Harness roda com XDG_CONFIG_HOME=.home/config.
SPANNERCG_REAL=""
for candidate in "$HOME/.npm-global/bin/spannercg" /usr/local/bin/spannercg /usr/bin/spannercg; do
  if [ -x "$candidate" ]; then SPANNERCG_REAL="$candidate"; break; fi
done
if [ -n "$SPANNERCG_REAL" ]; then
  mkdir -p "$H/.home/bin"
  cat > "$H/.home/bin/spannercg" <<WRAP
#!/usr/bin/env bash
export XDG_CONFIG_HOME="\$HOME/.config"
exec "$SPANNERCG_REAL" "\$@"
WRAP
  chmod 0755 "$H/.home/bin/spannercg"
fi
if [ ! -x "$SANDBOX_BIN" ] || [ "$SANDBOX_SRC" -nt "$SANDBOX_BIN" ]; then
  if command -v gcc >/dev/null 2>&1; then
    echo "compilando landlock-run…"
    gcc -O2 -Wall -Wextra -o "$SANDBOX_BIN" "$SANDBOX_SRC" || {
      echo "ERRO: falha ao compilar $SANDBOX_SRC (isolamento é obrigatório)." >&2
      exit 1
    }
  elif [ ! -x "$SANDBOX_BIN" ]; then
    echo "ERRO: gcc ausente e $SANDBOX_BIN não existe; o isolamento é obrigatório." >&2
    exit 1
  fi
fi
export WORKDEV_SANDBOX_BIN="$SANDBOX_BIN"

# 0c) Dependências das skills (venv Python + node_modules), instaladas sob demanda.
SKILLS="$H/skills"
if [ -f "$SKILLS/requirements.txt" ]; then
  if [ ! -x "$SKILLS/.venv/bin/python" ] || [ "$SKILLS/requirements.txt" -nt "$SKILLS/.venv/.ready" ]; then
    echo "preparando dependências Python das skills…"
    if python3 -m venv "$SKILLS/.venv" >/dev/null 2>&1 && \
       "$SKILLS/.venv/bin/pip" install -q --disable-pip-version-check -r "$SKILLS/requirements.txt"; then
      touch "$SKILLS/.venv/.ready"
    else
      echo "AVISO: não instalou as dependências Python das skills; skills de texto seguem funcionando." >&2
    fi
  fi
fi
if [ -f "$SKILLS/package.json" ] && [ ! -d "$SKILLS/node_modules" ]; then
  echo "preparando dependências Node das skills…"
  ( cd "$SKILLS" && "$H/.bun/bin/bun" install ) || \
    echo "AVISO: não instalou as dependências Node das skills." >&2
fi

# 0d) Cline CLI (instalado sob demanda em .home/cline; config/estado ficam aqui)
CLINE_DIR="$H/.home/cline"
if [ ! -f "$CLINE_DIR/node_modules/cline/bin/cline" ]; then
  if command -v npm >/dev/null 2>&1; then
    echo "instalando Cline CLI em .home/cline…"
    mkdir -p "$CLINE_DIR" "$H/.home/cache/npm"
    ( NPM_CONFIG_CACHE="$H/.home/cache/npm" npm install --prefix "$CLINE_DIR" --no-audit --no-fund cline ) || \
      echo "AVISO: não instalou o Cline CLI." >&2
  else
    echo "AVISO: npm ausente; Cline CLI não instalado." >&2
  fi
fi
if [ -f "$CLINE_DIR/node_modules/cline/bin/cline" ]; then
  mkdir -p "$CLINE_DIR/bin" "$CLINE_DIR/config" "$CLINE_DIR/data"
  cat > "$CLINE_DIR/bin/cline" <<'WRAP'
#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$(readlink -f "$0")")/.." && pwd)"
exec node "$ROOT/node_modules/cline/bin/cline" --config "$ROOT/config" --data-dir "$ROOT/data" "$@"
WRAP
  chmod 0755 "$CLINE_DIR/bin/cline"
  export PATH="$CLINE_DIR/bin:$PATH"
fi

export XDG_DATA_HOME="$H/.home/share"
export XDG_CONFIG_HOME="$H/.home/config"
export XDG_CACHE_HOME="$H/.home/cache"
export XDG_STATE_HOME="$H/.home/state"
export TMPDIR="$H/.home/tmp"
export OPENCODE_TEST_HOME="$H/.home"

PIDS="$H/.home/pids"
LOGS="$H/.home/logs"
SECRETS="$H/.home/secrets"
mkdir -p "$XDG_DATA_HOME" "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME" "$XDG_STATE_HOME" "$TMPDIR" "$H/.home/ollama-models" "$H/.home/memory" "$PIDS" "$LOGS" "$SECRETS"
chmod 700 "$SECRETS"

ensure_secret() {
  local file="$1"
  if [ ! -s "$file" ]; then
    ( umask 077; (openssl rand -hex 24 2>/dev/null || head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n') > "$file" )
  fi
  chmod 600 "$file"
}

ensure_secret "$SECRETS/engine-password"
ensure_secret "$SECRETS/preview-token"

export OPENCODE_PASSWORD="${OPENCODE_PASSWORD:-$(cat "$SECRETS/engine-password")}"
export PREVIEW_TOKEN="${PREVIEW_TOKEN:-$(cat "$SECRETS/preview-token")}"
# Gmail do MCP "acessos": senha de app do Google (arquivo .home/secrets/gmail-app-password)
if [ -z "${GMAIL_APP_PASSWORD:-}" ] && [ -s "$SECRETS/gmail-app-password" ]; then
  export GMAIL_APP_PASSWORD="$(cat "$SECRETS/gmail-app-password")"
fi
export GMAIL_USER="${GMAIL_USER:-claudiolx.nunes@gmail.com}"
export APP_ORIGINS="${APP_ORIGINS:-http://127.0.0.1:5273,http://localhost:5273}"
export WORKSPACE_ROOT="${WORKSPACE_ROOT:-$H/playground}"
export PROJECTS_ROOT="${PROJECTS_ROOT:-$HOME}"

up() { curl -sf -m 1 "$@" >/dev/null 2>&1; }

# 1) Ollama local
if ! up http://127.0.0.1:11434/api/version; then
  echo "subindo ollama…"
  ( OLLAMA_MODELS="$H/.home/ollama-models" OLLAMA_HOST=127.0.0.1:11434 \
      nohup ollama serve > "$LOGS/ollama.log" 2>&1 & echo $! > "$PIDS/ollama.pid" )
fi

# 1b) Fila local (GPU): fala OpenAI/Ollama-compatible em 8791 e serializa ollama + llama-server
# Usa o llama-server com CUDA se houver um em ~/llama-cuda; senão, o do PATH (ou LLAMA_SERVER_BIN).
if [ -z "${LLAMA_SERVER_BIN:-}" ] && [ -x "$HOME/llama-cuda/llama-server" ]; then
  export LLAMA_SERVER_BIN="$HOME/llama-cuda/llama-server"
fi
if ! up http://127.0.0.1:8791/health; then
  echo "subindo fila local na 8791…"
  ( cd "$H" && LOCAL_QUEUE_PORT=8791 nohup bun local-queue/server.ts > "$LOGS/local-queue.log" 2>&1 & echo $! > "$PIDS/local-queue.pid" )
fi

# 2) Engine opencode (serve)
if ! up -u "opencode:$OPENCODE_PASSWORD" http://127.0.0.1:4096/api/info; then
  if [ -z "${DEEPSEEK_API_KEY:-}" ] && [ -n "${DSH_SECRET_DEEPSEEK_API_KEY:-}" ]; then
    export DEEPSEEK_API_KEY="$DSH_SECRET_DEEPSEEK_API_KEY"
  fi
  echo "subindo engine opencode na 4096…"
  ( cd "$WORKSPACE_ROOT" && \
      nohup bun --tsconfig-override="$H/engine/packages/cli/tsconfig.json" \
        "$H/engine/packages/cli/src/index.ts" serve --hostname 127.0.0.1 --port 4096 \
        > "$LOGS/engine.log" 2>&1 & echo $! > "$PIDS/engine.pid" )
fi

# 3) Preview manager (fs + git + dev server), com token e limites de projeto
if ! up -H "x-workdev-token: $PREVIEW_TOKEN" http://127.0.0.1:8790/health; then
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
echo "  engine:   http://127.0.0.1:4096  (usuário opencode; senha em .home/secrets/engine-password)"
echo "  preview:  http://127.0.0.1:8790  (token em .home/secrets/preview-token)"
echo "  ollama:   http://127.0.0.1:11434"
echo "  fila local: http://127.0.0.1:8791 (ollama via /api/tags e /v1)"
echo "  logs:     $LOGS"
echo "  parar:    ./stop.sh"
