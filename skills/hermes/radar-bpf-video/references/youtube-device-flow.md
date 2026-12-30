# Autorização YouTube sem navegador na VPS (device flow)

## Por que device flow
OAuth de app 'installed' na VPS exige abrir redirect localhost no navegador do usuário —
falha em 100% dos casos reais (navegador fora da VPS, bloqueio de URL na barra, browsers
embutidos de app que o Google recusa com "este navegador ou app pode não ser seguro").
DEVICE FLOW (cliente tipo "TVs e dispositivos de entrada limitada") só pede que o usuário
digite um código curto — nada de copiar URL, nada de localhost, nada de túnel SSH.

## Setup único (uma vez)
1. Console GCP (projeto balmy-edition-500820-v2) → APIs & Services → Credentials →
   Create OAuth client → TV and Limited Input devices → ex.: nome `radar-bpf-vps`.
2. Colar no arquivo `dados/client_tv.json`:
   {"client_id": "...apps.googleusercontent.com", "client_secret": "GOCSPX-..."}
   (TV também tem secret — sem ele o token exchange falha 'Missing required parameter'.)
3. App não verificado: consent mostra aviso amarelo — usuário clica
   "Mostrar informações avançadas" → "Continuar sem verificação" → "Permitir".

## Uso diário
    python3 yt_device_flow.py start   # → URL google.com/device + código (validade 30 min)
    python3 yt_device_flow.py poll    # roda em background; salva token em
                                      # ~/.config/canal-bpf/tokens.json formato publicar.py
                                      # e confere o canal

## Formatos exigidos por publicar.py (armadilhas)
- tokens.json["youtube"]["token"] = JSON string CONTENDO `token_uri`
  (https://oauth2.googleapis.com/token) — Credentials.from_authorized_user_info quebra sem.
- channels().list: `title` NÃO é part — é `snippet.title` (part="id,snippet"). Usar
  part="id,title" devolve HttpError 400 unknownPart.

## Escopos (armadilhas do device flow)
- `youtube.force-ssl` é REJEITADO no device flow ('Invalid device flow scope').
  Usar `youtube` (completo) + upload + readonly → cobre videos.update (visibilidade,
  metadados) e playlists.
- SCOPES_YT no publicar.py deve bater 1:1 com o que o token REALMENTE tem; pedir
  force-ssl num token sem ele = RefreshError invalid_scope no refresh.
- videos.update faz PATCH de part inteiro: reenviar snippet com description/tags/
  categoryId originais (list antes) ou são zerados.

## UX com o usuário leigo (lições da sessão 08/11)
- Sempre: "abra google.com/device no Chrome de verdade (ícone), NUNCA por link dentro de
  Instagram/WhatsApp/Facebook" — browser embutido = bloqueio imediato.
- Regenerar código sem medo (1 comando); código velho morto não atrapalha.
- Usuário confunde a tela "Escolha uma conta" com lugar de digitar código: o campo de
  código está na PÁGINA google.com/device, ANTES de escolher conta. Dizer a ordem na tela.
- Se ele diz "conectou" mas o poller segue pending, o clique "Permitir" não aconteceu.
