# WorkDev Harness

Fork pessoal do OpenCode (motor + API) com interface própria: chat com streaming e aprovação de permissões, preview com seleção de elementos, árvore de tarefas multiagente, editor de código e painel de capacidades (tools, skills, prompts, MCP, plugins, modelos).

## Arquitetura (pasta `harness/`)

- `engine/` — fork do OpenCode 2.6.7 (TypeScript/Bun; Effect + AI SDK). Servidor headless `serve` na porta 4096, API HTTP em `/api` + SSE em `/api/event`, OpenAPI em `/openapi.json`. Auth Basic (`opencode` / `OPENCODE_PASSWORD`).
- `app/` — cliente próprio React 19 + Vite + Monaco-free (textarea com Salvar). Porta 5273. Faz proxy de `/api` → engine e `/preview` → preview manager. Arquivos: `src/App.tsx`, `src/api.ts`, `src/styles.css`.
- `preview/` — preview manager em Bun (porta 8790): detecta e sobe o dev server do projeto (`dev`/`preview`/`start`), captura URL, guarda logs, expõe `/health`, `/status`, `/logs`, `/fs/list`, `/fs/read`, `/fs/write`, `/start`, `/stop` e `/inspect` (injeta o inspetor de elementos `inspector.js` no HTML servido; iframe fica same-origin do app).
- `.home/` — XDG isolado (`share`, `config`, `cache`, `state`, `tmp`) e modelos Ollama em `.home/ollama-models`.
- `.home/config/opencode/` — config **global** do harness (vale para todos os projetos): `opencode.json`, `agents/`, `commands/`, `skills/`, `plugins/`.
- `playground/demo-site/` — app Vite de teste (contador + tarefas). `projects/prova/` — projeto de teste com README.
- `spike/` — scripts do spike inicial (`sdk-smoke.ts`, `tool-loop.ts`).
- `docs/` — screenshots de referência.

## Como rodar

Todos os serviços abaixo devem usar o Bun local (`harness/.bun/bin`) e o home isolado (`harness/.home`).

Atalho: `./start.sh` sobe tudo (Ollama, engine, preview manager, app) e `./stop.sh` para. Para os modelos DeepSeek, defina `DEEPSEEK_API_KEY` antes de rodar o `start.sh` fora do DSH (dentro do DSH ele usa `$DSH_SECRET_DEEPSEEK_API_KEY`).

```bash
cd harness
export PATH="$PWD/.bun/bin:$PATH"
export XDG_DATA_HOME="$PWD/.home/share" XDG_CONFIG_HOME="$PWD/.home/config"
export XDG_CACHE_HOME="$PWD/.home/cache" XDG_STATE_HOME="$PWD/.home/state"
export TMPDIR="$PWD/.home/tmp" OPENCODE_TEST_HOME="$PWD/.home"
export OPENCODE_PASSWORD=devpass

# 1) opcional: Ollama local (modelos qwen3:0.6b e qwen3:1.7b em .home/ollama-models)
OLLAMA_MODELS="$PWD/.home/ollama-models" OLLAMA_HOST=127.0.0.1:11434 ollama serve &

# 2) motor (deve rodar de dentro da pasta do projeto, ex. playground;
#    --tsconfig-override garante o jsxImportSource do monorepo)
cd playground
DEEPSEEK_API_KEY="$DEEPSEEK_API_KEY" bun \
  --tsconfig-override="$PWD/../engine/packages/cli/tsconfig.json" \
  ../engine/packages/cli/src/index.ts serve --hostname 127.0.0.1 --port 4096 &

# 3) preview manager (cwd harness)
cd ..
PREVIEW_PORT=8790 bun preview/server.ts &

# 4) app (cwd harness/app)
cd app && bun run dev   # http://127.0.0.1:5273
```

Depois abra `http://127.0.0.1:5273`, use **Código → Trocar pasta** para apontar o projeto e **Preview → Iniciar preview**.

## Capacidades e como estender

- **Agentes**: `.home/config/opencode/agents/<id>.md` (frontmatter `description`, `mode: primary|subagent`, `permissions` no formato `[{action, resource, effect}]`; corpo = system prompt). Existem: `orquestrador` (default; delega, não edita), `planejador` (read-only), `executor` (edita + shell com aprovação), `revisor` (read-only, shell com aprovação, veredito APROVADO/REPROVADO). Também há built-ins `build`, `plan`, `general`, `explore`.
- **Tools nativas**: `read`, `write`, `edit`, `patch`, `shell`, `glob`, `grep`, `skill`, `subagent`, `todo`, `question`, `webfetch`, `websearch`, `execute` (Code Mode). A config global nega `execute` (evita scripts livres) e pede aprovação (`ask`) para `shell`.
- **Plugins**: arquivos `.ts` em `.home/config/opencode/plugins/` (global) ou `.opencode/plugins/` do projeto. Exemplo `plugins/hello.ts`: `Plugin.define({ id: "lab.hello", setup })` + `ctx.tool.transform` → `tools.add` registra `hello_world` (input/output com `Schema` do Effect). Plugins próprios ativos: `workdev.isolamento` (executa shell/build no sandbox Landlock, falha fechada), `workdev.protecao-de-segredos` (bloqueia ler/gravar `.env*`, chaves, `.ssh`, `.home/secrets` e citá-los no shell), `workdev.travas-de-comandos-perigosos` (bloqueia `rm -rf` em raiz/home/projeto, `dd` em disco, `mkfs`, fork bomb), `workdev.revisor-evidence` (coleta evidências pro revisor). Plugins do opencode upstream (export default async) não são compatíveis com este fork.
- **Skills**: `.home/config/opencode/skills/<id>/SKILL.md` (frontmatter `name`/`description`). Exemplo `lab-greeting` (quando carregada responde `LAB_SKILL_LOADED`). O banco `skills/` na raiz traz 19 skills oficiais do `anthropics/skills` (docx, pdf, pptx, xlsx, skill-creator, mcp-builder, webapp-testing…), 32 do `openai/skills` (em `skills/openai/`, superpowers + build-web-apps + curadas) e 3 próprias em português (`provar-antes-de-corrigir`, `conferir-o-harness`, `criar-nova-skill`), carregado via `skills.paths` com `{env:WORKDEV_HARNESS_HOME}/skills`; o `start.sh` instala as dependências em `skills/.venv` e `skills/node_modules`. Descoberta também lê `.claude/skills`, `.agents/skills` e pastas globais.
- **Cline CLI**: instalado sob demanda pelo `start.sh` em `.home/cline` (config em `.home/cline/config`, estado em `.home/cline/data`). Use `.home/cline/bin/cline` (wrapper, versão 3.0.77); autentique com `.home/cline/bin/cline auth` (interativo, guarda a chave em `.home/cline`). Não entra no PATH do sandbox (precisa da home e não deve ler segredos do Harness).
- **Prompts / comandos**: `.home/config/opencode/commands/<nome>.md` (frontmatter opcional `description`, `agent`, `model`, `subagent`; corpo com `$ARGUMENTS`). Exemplo `commands/revisar.md` → `/revisar ...`. Built-in: `/init`, `/review`, `/goal`, `/automation`.
- **MCP**: chave `mcp.servers` em `opencode.json`. Configurados, com nomes em português: `arquivos` (lê/escreve arquivos do projeto), `ler_pagina_web` (`uvx mcp-server-fetch`, lê URLs), `hora_e_fuso` (`uvx mcp-server-time --local-timezone America/Sao_Paulo`, hora atual e conversão de fusos) e `memoria_entre_sessoes` (`bunx @modelcontextprotocol/server-memory`, grafo de memória em `.home/memory/memoria.jsonl`), todos `type: "local"` e `codemode: false`. Suporta `type: "remote"` com `url`, `environment`, `disabled`, `timeout`.
- **Modelos/provedores**: DeepSeek nativo (env `DEEPSEEK_API_KEY`), Ollama descoberto em `127.0.0.1:11434` (`qwen3:0.6b`, `qwen3:1.7b`), gateway opencode free (9 modelos, com rate-limit `provider.free-limit`).
- **Permissões**: `permissions` no `opencode.json` global e/ou por agente; último match vence. A UI mostra cartões de aprovação inclusive para subagentes (`agente · título`) e o botão "Sempre" grava a regra na sessão.

## UI

- **Preview**: inicia/para o dev server, recarrega, abre em nova aba, mostra logs. **Selecionar elemento** ativa o inspetor no iframe; clicar num elemento mostra um chip no composer (tag, seletor, texto) e o pedido enviado ao agente inclui `[Elemento selecionado no preview: <selector>]`, texto, atributos, HTML e estilos computados.
- **Código**: árvore de arquivos do projeto + editor (Salvar) + botão Trocar pasta (seletor de diretórios do workspace).
- **Tarefas**: árvore de sessões pelo `parentID` com agente, status, modelo, custo e nest de subagentes; clicar num card abre a sessão filha; status "Aguardando subagente" quando o pai aguarda filho. Alterna para **Grafo** (diagrama SVG) com nós coloridos por status; o botão "Parar" interrompe o agente e seus subagentes ativos.
- **Capacidades**: lista agentes, tools nativas, skills, prompts/comandos, MCP (status), plugins locais (status) e contagem de modelos por provedor.
- **Git**: status/branch/arquivos alterados, diff atual, checkpoints (commit com `WorkDev` como autor) e Restaurar (`reset --hard` com confirmação). Cada pedido enviado no composer cria um checkpoint automático `antes: <pedido>`. "Auditar projeto" salva um checkpoint e abre uma sessão de auditoria com o orquestrador.
- **Memória**: edita `.workdev-memory.md` na raiz do projeto; a config global declara `"instructions": [".workdev-memory.md"]`, então o agente lê automaticamente como instruções do projeto (ignora se o arquivo não existir).

## Endpoints principais da engine

- Sessões: `POST /api/session` (agent, model, location.directory, title, parentID), `GET /api/session`, `GET /api/session/active`, `GET/PATCH/DELETE /api/session/{id}`, `POST /api/session/{id}/prompt` (`{text}`), `/interrupt`, `/model`, `/agent`, `/message?limit=&order=`, `/permission` e `/permission/{requestID}/reply` (`{decision: once|always|reject}`).
- Capacidades: `GET /api/agent`, `/api/model`, `/api/provider`, `/api/skill`, `/api/command`, `/api/plugin`, `/api/mcp`, `/api/config`.
- Eventos: `GET /api/event` (SSE; `data: {type, data, id}`), `server.connected`, `session.*`, `session.execution.*`, `session.tool.*`, `permission.asked/replied`, `session.text.delta`.
- Preview manager: `GET /preview/health|status|logs`, `POST /preview/start|stop`, `GET /preview/fs/list?path=`, `GET /preview/fs/read?path=`, `POST /preview/fs/write`, `GET /preview/inspect`, `GET /preview/git/status|log|diff?dir=`, `POST /preview/git/checkpoint|rollback`.

## Testes já feitos

- Loop de tool com Ollama `qwen3:1.7b` (`hello_world` executou); skill `lab-greeting` carregada.
- Orquestração completa no projeto `prova`: orquestrador → planejador → executor → revisor, com permissões aprovadas e veredito APROVADO.
- Fluxo de edição com DeepSeek real: read + edit em `demo-site/src/main.js`, preview atualizado.
- Seleção de elemento no preview (`#inc`, "Somar +1") com pedido "mude o texto para \"Somar quantidade\"" → orquestração completa até APROVADO e botão atualizado no preview.
- Aba Capacidades: `lab.hello` plugin ativo, skill `Lab Greeting`, `/revisar`, MCP `arquivos` conectado, 114 embutidos, modelos/fornecedores listados.
- MCP `arquivos` invocado por um agente via sessão de API: `arquivos_list_allowed_directories`, `arquivos_list_directory` (playground → demo-site → src) executaram com sucesso; resposta final listou os arquivos do demo-site.
- Git: checkpoint e rollback testados via API (`86b846b` → restauração do arquivo) e via UI (checkpoint `memória inicial do projeto` → `9d53b1e`); aba Git mostra branch, alterados, checkpoints e diff.
- Grafo de tarefas renderizado com orquestração concluída (3 subagentes) e durante auditoria (nós em execução); botão "Auditar projeto" criou sessão e subagente planejador (interrompido em seguida para não gastar tokens).
- Memória: aba Memória carregou e salvou `.workdev-memory.md` ("Salvo ✓"); `/api/config` confirmou a instruction ativa.
- Skills do Anthropic e MCPs: 34 skills carregadas (19 novas + built-ins + `lab-greeting`); teste e2e com `docx` (documento gerado) e sessão `build` chamou `hora_e_fuso_get_current_time`, `ler_pagina_web_fetch`, `memoria_entre_sessoes_create_entities` e `memoria_entre_sessoes_open_nodes` com sucesso, sem pedir permissão; os 4 MCPs conectados.
- Skills do OpenAI + próprias + plugins + Cline: 69 skills carregadas pelo motor (inclui as 32 do OpenAI e as 3 em português); plugins `workdev.protecao-de-segredos` e `workdev.travas-de-comandos-perigosos` ativos — sessão bloqueou a leitura de `.env.exemplo-teste` e o shell `rm -rf /`, permitiu `echo oi` após aprovação; Cline 3.0.77 instalado e wrapper `.home/cline/bin/cline` respondendo `--version`.

## Próximos passos sugeridos

- Suporte a mais provedores locais (LM Studio, llama.cpp) e seleção de modelos por agente.
- Testes automatizados de UI / e2e.
- Auditoria contínua (rodar revisão automaticamente ao fim de cada tarefa ou em intervalo).
- Checkpoints/rollback avançados (ver diff entre checkpoints, restaurar arquivo específico, trocar de branch).
