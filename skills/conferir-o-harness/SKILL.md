---
name: conferir-o-harness
description: Use quando precisar conferir se o WorkDev Harness está de pé (engine 4096, app 5273, preview manager 8790, Ollama 11434 e preview do demo-site 5199), ver logs, diagnosticar serviços ou saber como parar e subir de novo.
---

# Conferir o WorkDev Harness

## Portas (só em 127.0.0.1)
- 5273 app web (`http://127.0.0.1:5273`)
- 4096 engine opencode (`/api/info`, `/api/skill`, `/api/mcp`)
- 8790 preview manager (`/health` com header de token do preview)
- 11434 Ollama (`/api/version`)
- 5199 preview do demo-site (sobe quando clicar em "Iniciar preview")

## Checagem rápida
```bash
ss -ltn
curl -sf http://127.0.0.1:5273/ -o /dev/null && echo app ok
curl -sf http://127.0.0.1:11434/api/version
curl -sf -u "opencode:$(cat .home/secrets/engine-password)" http://127.0.0.1:4096/api/info
```
Não imprima o conteúdo de `.home/secrets/` nem passe senha/token na linha de comando de prompts ou logs.

## Subir e parar
- `cd harness && ./start.sh` sobe o que estiver fora (compila o launcher Landlock se preciso, instala o wrapper de git e as dependências das skills sob demanda).
- `./stop.sh` para tudo pelos pids em `.home/pids`.
- O shell que sobe os serviços precisa continuar vivo (job de keepalive); jobs em background morrem entre turnos. Suba com:
  ```bash
  export DEEPSEEK_API_KEY="${DSH_SECRET_DEEPSEEK_API_KEY:-}" && ./start.sh && while true; do sleep 60; done
  ```
- O preview do demo-site não sobe sozinho: iniciar pelo app ou pelo preview manager.

## Logs
`.home/logs/engine.log`, `app.log`, `preview.log`, `ollama.log`. Use `tail -n 50`.
