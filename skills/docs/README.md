# Skills do WorkDev Harness

Banco de skills do repositório público **[anthropics/skills](https://github.com/anthropics/skills)** (commit `719bc4d770751e89b8937629f83a2f87bcdef070`), copiado em 2026-12-27 com a licença de cada skill (`LICENSE.txt`, Apache 2.0).

Skills incluídas: `academy-guide`, `algorithmic-art`, `brand-guidelines`, `canvas-design`, `claude-api`, `discernment-nudge`, `doc-coauthoring`, `docx`, `frontend-design`, `internal-comms`, `mcp-builder`, `pdf`, `pptx`, `skill-creator`, `slack-gif-creator`, `theme-factory`, `web-artifacts-builder`, `webapp-testing`, `xlsx`.

Elas são carregadas pelo motor via `skills.paths` no `.home/config/opencode/opencode.json` e ficam **somente leitura** dentro do sandbox Landlock (`sandbox/landlock-run.c` libera `harness/skills/` em RO). A permissão `external_directory` permite às ferramentas ler apenas esse diretório.

## Dependências

O `start.sh` instala sob demanda:

- **Python**: `skills/.venv` a partir de `skills/requirements.txt` (bibliotecas dos scripts de docx/pptx/xlsx/pdf/skill-creator/slack-gif-creator/mcp-builder).
- **Node**: `skills/node_modules` a partir de `skills/package.json` (`docx`, `pptxgenjs`, `jszip`, `react-icons`, `react`, `react-dom`, `sharp`).

Para rodar um script de skill no shell do agente, o sandbox já coloca `skills/.venv/bin` no `PATH` e `skills/node_modules` no `NODE_PATH`; os binários de sistema (`soffice`, `pdftoppm`, `bun`, `node`) estão disponíveis em modo leitura.

> Skills de terceiros executam código. Revise antes de adicionar novas.
