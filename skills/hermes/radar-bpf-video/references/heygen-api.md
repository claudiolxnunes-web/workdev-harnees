# HeyGen API v3 — notas para o apresentador do Radar BPF

## Fatos comprovados (docs + respostas reais da API)
- Base `https://api.heygen.com`; auth v3 = header **`X-Api-Key`** (ou OAuth bearer). v1/v2 passaram do sunset (31/10/2026): respostas legacy voltam com `warning.v3_endpoint` indicando a substituição exata (ex.: `POST /v2/video/generate` → `POST /v3/videos`).
- Endpoints: `GET /v3/users/me` (valida a chave), `GET /v3/avatars` (lista avatares; paginação por cursor `has_more`/`next_token`), `POST /v3/videos` (geração), `GET /v3/videos/{id}` (status; em falha ler `failure_code`/`failure_message`), `POST /v3/video-translations`, `POST /v3/overdubs`, `POST /v3/assets`, `POST /v3/videos/batches`.
- Modelo de asset unificado: `{"type":"url","url":...}` | `{"type":"asset_id",...}` | `{"type":"base64","media_type":...,"data":...}`.

## Pitfall: chave vs ID (custou uma rodada inteira)
- UUID com traços copiado da URL do app.heygen.com = ID de avatar/asset/workspace, **não** é API key. A key é criada em **platform.heygen.com/api-keys** (painel de desenvolvedor ≠ app web), formato string longa sem traços.
- Se um token falha 401 em X-Api-Key, Bearer **e** x-heygen-api-key, o token é do tipo errado/revogado — não é problema de header; parar de testar variantes e pedir chave nova.
- Chaves vão em ~/.hermes/.env (`HEYGEN_API_KEY=...`), nunca em prompt de cron nem em log impresso.

## Integração pretendida (NÃO validada — exige key válida primeiro)
1. Validar key (`GET /v3/users/me`), listar avatares e confirmar o avatar pessoal do Cláudio pelo id/nome.
2. Gerar falas do apresentador (intro + CTA) via `POST /v3/videos` em 9:16; checar consumo de créditos antes de ligar no diário (1 Express/dia + 1 Imersão/semana).
3. Compôr PiP sobre os slides do montar.py (ffmpeg overlay) ou alternar cena avatar↔slides; plano B permanente = pipeline atual slides+Francisca se API/créditos falhar.
4. Só então atualizar os prompts do cron para chamar heygen.py.
