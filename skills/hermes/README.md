# Skills do Hermes (importadas)

Origem: `vps2:/home/hermes/export/skills-hermes-2026-12-30.tar.gz` (export completo do
`/home/hermes/.hermes/skills`), importado em 2026-12-30 — 52 skills, 324 arquivos.
A árvore de categorias original foi preservada (`apple/`, `creative/`, `productivity/`, ...).

## Renomeadas para não sobrescrever as do Harness

O id da skill é o nome da pasta; estas 4 existiam com o mesmo id no Harness e foram
prefixadas com `hermes-` (pasta e `name:` do frontmatter):

- `productivity/pdf` → `productivity/hermes-pdf`
- `software-development/requesting-code-review` → `software-development/hermes-requesting-code-review`
- `software-development/test-driven-development` → `software-development/hermes-test-driven-development`
- `software-development/systematic-debugging` → `software-development/hermes-systematic-debugging`

## Observações

- Skills `apple/*`, `findmy`, `imessage` e `computer-use` são para macOS/desktop e não
  têm efeito prático neste host Linux.
- `hermes-agent`, `claude-code`, `codex` referenciam ferramentas/CLI do Hermes e de outros
  agentes; servem como referência, mas os nomes de ferramentas podem não existir aqui.
- Não foram incluídas as 2 skills arquivadas que ficaram fora do export:
  `browser-local-fallback` e `narrated-video-digest`.
- Arquivos internos do Hermes (`.curator_ledger.jsonl`, `.usage.json`) não foram copiados.
