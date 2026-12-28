# Fila local (GPU)

Serviço em `127.0.0.1:8791` que atende o provider `ollama` do motor com uma fila única (FIFO) para evitar
conflitos de VRAM na RTX 3090.

- **Ollama** — modelos do Ollama (`qwen3:0.6b`, `qwen3:1.7b`, …) passam pela fila. Antes de rodar outro
  modelo, os carregados são descarregados com `keep_alive: 0`.
- **llama-server** — perfis declarados em `.home/local-models.json` (fora do git) ganham um alias em
  `ollama/<alias>` no seletor de modelos. O processo sobe sob demanda com `llama-server` e é parado quando
  outro modelo vai rodar. Também aceita `"url": "http://127.0.0.1:8801"` para um llama-server já rodando.
- **Painel** — aba **Local** no painel direito mostra GPU, job ativo, fila, histórico e os modelos locais,
  com selo ✓/✗ de disponibilidade e botão Testar.

Exemplo de `.home/local-models.json` (veja `local-models.example.json`):

```json
{
  "llama": {
    "qwen3-vl": {
      "gguf": "/caminho/qwen3-vl.gguf",
      "mmproj": "/caminho/mmproj.gguf",
      "ctx": 40960,
      "ngl": 99,
      "port": 8800,
      "tools": true,
      "vision": true
    }
  }
}
```

**Contexto (ctx):** ao usar o modelo pelo chat do Harness, o prompt base (instruções do agente + catálogo de
skills + ferramentas dos MCPs) passa de ~30 mil tokens. Defina `"ctx": 40960` (ou mais) nos perfis que vão
conversar pelo chat; com `ctx` menor o llama-server recusa a requisição com
`exceeds the available context size`. Modelos só para chamadas curtas (teste/batch) podem ficar com `ctx` menor.

Caminhos relativos de `gguf`/`mmproj` são resolvidos a partir da pasta do Harness. O alias também aceita
`"name"`, `"family"`, `"extraArgs"` (array), `"startupTimeoutMs"`. As flags padrão passadas ao llama-server:
`--host 127.0.0.1 --port <porta> --model <gguf> --alias <alias> --ctx-size <ctx> -ngl <ngl> [--mmproj <arquivo>]`.

O `start.sh` sobe a fila antes do motor e o `opencode.json` aponta o provider `ollama` para
`http://127.0.0.1:8791/v1`. Para usar GPU de verdade o `llama-server` precisa ter sido compilado com backend
CUDA (no Ubuntu/Debian, compile o llama.cpp com `-DGGML_CUDA=ON` ou use uma release oficial) e o Ollama precisa
enxergar `/dev/nvidia*` (fora de sandbox).

Rotas do serviço: `GET /health`, `GET /api/queue`, `POST /api/queue/clear`, `GET /api/tags`, `POST /api/show`,
`GET /v1/models`, `POST /v1/*` (chat/completions, completions, embeddings…).
