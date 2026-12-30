# Meta Graph API — publicação FB/IG (Radar BPF)

Credenciais e tokens: `~/canal-bpf/dados/meta_app.json` (chmod 600) — app_id, app_secret, `token_usuario_60d`, `token_pagina`, page_id. App "Radar BPF" (id 1926907511996251) criado 09/11/2026 em modo Desenvolvimento; login pessoal do Cláudio (clxn2000@hotmail.com). Página real: "Bpfconsult" id 1307889212417442 (URL pública usa profile.php?id=61595941314067 — IDs diferentes, mesma página).

## Fluxo de tokens (funcional)
1. App token (validação): `GET /v21.0/oauth/access_token?grant_type=client_credentials&client_id={id}&client_secret={seg}` → prova que par é válido (NOTA: parâmetros `client_id`/`client_secret`; `app_id` não é aceito aqui).
2. User token Explorer (curto) → 60d: `GET /oauth/access_token?grant_type=fb_exchange_token&client_id={id}&client_secret={seg}&fb_exchange_token={curto}` → `expires_in: 5184000`. A 2ª tentativa com o MESMO short devolve `access_token` SEM `expires_in` (default 5184000). Token atual gerado 10/11/2026 → expira ~09/01/2027.
3. Token de Página: `GET /me/accounts?fields=name,category,access_token` com o 60d.
4. Conferir escopos reais: `GET /debug_token?input_token={tok}&access_token={id}|{seg}` — parâmetro é `input_token`, não `input`.

## Publicar na Página (comprovado 09/11)
`POST /{page_id}/feed` com token de página — **armadilha**: em modo dev SEM `app_id` no body dá `#200 Provide valid app ID`; incluir `app_id={id}` resolve. `published=false` cria post invisível (bom p/ teste; deletar com `DELETE /{post_id}`). Não existe campo `status` em post; `instagram_account` não existe — o certo é `instagram_business_account{id,username}`.

## Publicar VÍDEO na Página (comprovado 10/11)
`POST /{page_id}/videos` multipart (campo `source` + `access_token`) NÃO exige app_id. **Armadilha**: multipart ignora title/description — o vídeo sobe SEM legenda; aplicar em seguida `POST /{video_id}` com `title`+`description` (funciona, success:true). Verificar com `GET /{video_id}?fields=status,published,length` — `status.publishing_phase.publish_status == "published"` confirma; campo `permalink` NÃO existe p/ videos no v21 (erro #100; URL canônica = `facebook.com/{page_id}/videos/{video_id}`). Upload ~15MB leva <1 min; processamento assíncrono ~30–60s.

## config.json do publicar.py (~/.config/canal-bpf/config.json, chmod 600)
Chaves: `PageAccessToken` (= token da Página do me/accounts), `MetaPageId`, `IgAccessToken` (**o MESMO token de Página serve p/ os endpoints IG**), `IgBusinessId` (= instagram_business_account.id), `PublicFileUrl` (URL pública HTTPS do mp4, exigida pelo container de Reels — hospedagem MONTADA 10/11: midia.bpfconsult.com.br, ver seção "Servir o MP4"). `publicar.py post --youtube --facebook --instagram` roteia os três canais e auto-registra; YouTube uploads caem private e viram public via `videos.update(part=status)` (token full-scope permite, app verificado NÃO é necessário).

## Reels no IG (LIBERADO — vínculo confirmado 10/11/2026)
IG @bpfconsult id 17841458017272836 vinculado à Página (campo `instagram_business_account` responde; salvo em dados/meta_app.json → `ig_business`). Publicar: `POST /{ig_id}/media` (media_type=REELS, caption, video_url=URL pública, access_token=token da PÁGINA) → `POST /{ig_id}/media_publish` com `container_id`. `video_url` precisa ser acessível à Meta — servir o mp4 via Caddy da VPS (443 aberto) num caminho temporário. Reset de senha/bloqueio da Meta (#190/460) derruba tokens E pode soltar o vínculo (aconteceu 09-10/11 — refazer o vínculo no app do IG + regerar token no Explorer resolveu; vínculo sobreviveu na 2ª vez).

## Armadilhas Reels comprovadas (12-13/11)
- LIMITE DE DURAÇÃO: Reels via API ≤90 s. Imersão (capa+93 s) falha com erro 2207077 → versão IG = `ffmpeg setpts=PTS/1.05 + atempo=1.05` (89,2 s, pitch preservado, legenda queimada acompanha).
- META CACHEIA A video_url por NOME: reusar radar_atual.mp4 após tentativa FAILED = 2207077 persistente mesmo com arquivo novo. **URL por edição** (radar_AAAA-MM-DD.mp4) e atualizar PublicFileUrl antes de cada post — política adotada 13/11.
- uploads de Página >25-30 MB via multipart único: /videos aceita mas o vídeo NÃO aparece (sucesso fantasma). Comprimir crf 26 p/ FB ANTES de postar.
- servidor de mídia (http.server 127.0.0.1:8123 ← publica/) precisa viver entre sessões: rodar via terminal background persist_on_release=true; health-check via URL com `curl -f` (sem -f, 502 passa como OK).

## Publicar nº pronta nos 3 canais (playbook 13/11)
1. YouTube: publicar `youtube_post` → videos().update part=status public; UTM youtube na legenda. 2. FB: se >25MB comprimir crf26 → meta_post_video (legenda via update já embutida); UTM facebook. 3. IG: se >90s gerar versão 1.05x; cp p/ publica/radar_<data>.mp4; setar PublicFileUrl no config.json; meta_post_reel; UTM instagram. Verificar caption/permalink por leitura de volta; registrar_publicacao em tudo.

## Legenda do Reels — limitação comprovada (10/11/2026)
`media_publish` devolve `config_issue: CAPTION_NOT_ATTACHED` e a legenda NÃO gruda, MESMO sem URLs na caption (remover links não basta; texto limpo também falhou em app modo-dev conta recém-vinculada). Comentários via API exigem escopo `instagram_manage_comments` (não concedido — pedir na renovação de jan/27). Workflows: publicar vídeo via API ok; legenda = Cláudio cola no app (editar post funciona) ou aguardar app verificado. Permalink real vem de GET /{media_id}?fields=permalink (id do media NÃO serve de shortcode na URL /reel/).

## Servir o MP4 p/ video_url (pipeline montado 10/11)
Domínio midia.bpfconsult.com.br → VPS (registro A criado pelo Cláudio no painel GoDaddy — o painel DNS do domínio é identificado por `dig +short NS bpfconsult.com.br` → `domaincontrol.com` = GoDaddy; `https://rdap.registro.br/domain/<dom>` dá status/validade/registrante .br; site raiz fica no Lovable — nunca mexer nos registros `@`/`www` existentes); Caddy configurado SEM sudo via API admin 127.0.0.1:2019 (GET /config/ → acrescentar route match host → POST /config com o objeto INTEIRO {"apps":...}; body só do subtree apps dá 500 "unknown field http"). A rota faz reverse_proxy 127.0.0.1:8123, servido por `python3 -m http.server 8123 --bind 127.0.0.1 --directory ~/canal-bpf/publica` (rodar como processo monitorado). Certificado LE emitido no 1º acesso (~15 s). PublicFileUrl vai em ~/.config/canal-bpf/config.json.

## Diagnóstico: "conta errada?" / vínculo IG sumido
Antes de trocar IDs, compare com os valores históricos em `dados/meta_app.json`/HANDOFF.md e valide na Graph API:
1. `GET /debug_token?input_token=<tok>&access_token=<app_id>|<app_secret>` para o token de usuário e o de Página: confira `app_id`, `user_id`, `type` (USER vs PAGE), `expires_at` e `scopes` (devem incluir `instagram_basic` e `instagram_content_publish`).
2. `GET /me?fields=id,name` com cada token: o de usuário devolve a pessoa administradora; o de Página devolve o nome da Página. `PageAccessToken` e `IgAccessToken` com o MESMO valor é esperado — o endpoint IG usa token de Página.
3. `GET /{page_id}?fields=id,name,instagram_business_account{id,username}` e `GET /{ig_id}?fields=id,username`: se o campo some e o ID do IG devolve erro 100/subcode 33 ("objeto não existe/sem permissão"), o vínculo Business↔Página caiu — não é ID trocado.
4. O número em `facebook.com/profile.php?id=...` é ID de perfil, não o ID da Página usada na publicação; IDs diferentes não indicam erro.
Correção: no app do Instagram da conta oficial, Conta profissional → Página do Facebook/Contas vinculadas → selecionar a Página correta; só então repetir a API e reautorizar o app se escopos/tokens caíram. Monte URLs com `urllib.parse.urlencode` — concatenar `?fields=...` antes de `?access_token=` gera erro de sintaxe que imita falta de permissão.

## Expiração/renovação
Tokens de 60d não auto-renovam. SE a conta for bloqueada/liberada pela Meta ou a senha trocada, TODOS os tokens morrem com `code 190 / subcode 460` ('session has been invalidated...') — nesse caso não adianta debugar vínculo nem publicação (tudo volta vazio/erro): regenerar user token no Explorer e refazer a troca + token de página. Monitore vínculo IG↔Página com o script `~/.hermes/scripts/check_ig_link.py` (saída determinística NONE/LINKED/ERR; usado como monitor do cron 'verifica-vinculo-ig'). App não verificado: publicação só funciona p/ administradores/testadores — suficiente (Página é do Cláudio).
