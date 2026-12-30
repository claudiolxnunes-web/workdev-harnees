# Meta app 'Radar BPF' — coleta e verificação de credenciais (FB/IG)

Estado vivo das credenciais (App ID, Secret, Business ID) mora em `~/canal-bpf/dados/meta_app.json`, chmod 600 — NÃO duplicar valores aqui. App do tipo Business em modo desenvolvimento; login da conta pessoal do Cláudio; o negócio verificado entra como Business associada.

## Verificar par App ID + Secret na hora (antes de pedir a próxima peça)
Request GET ao Graph API para emitir app token — se vier bearer token, o par é válido (pega erros de digitação/secret trocado em segundos, sem depender do passo seguinte):

```
https://graph.facebook.com/v21.0/oauth/access_token?grant_type=client_credentials&client_id=<APP_ID>&client_secret=<***
```

- **Pitfall v21**: os parâmetros OBRIGATÓRIOS são `client_id`/`client_secret`. Usar `app_id=` ou o formato legado `access_token=APP_ID|APP_SECRET` retorna erro 101 "Missing client_id parameter".
- Secret colado no chat: gravar em arquivo `chmod 600` e nunca repetir o valor em resposta.

## Peças que o usuário cola (nesta ordem, uma por vez)
1. URL da tela do app → extrair `app_id` (do trecho `/app/<ID>/`) e `business_id` (do query `?business_id=`) — não precisa pedir os números "de outro lugar".
2. App Secret: deep link `https://developers.facebook.com/apps/<APP_ID>/settings/basic/` → botão Mostrar.
3. User access token: deep link `https://developers.facebook.com/tools/explorer/` → Meta App = Radar BPF → Get Token → User Token → permissões `pages_show_list, pages_manage_posts, pages_read_engagement, instagram_basic, instagram_content_publish` → Generate Access Token (valor `EAA...`).

## UX com o usuário leigo
- Sempre deep link COMPLETO na mensagem; nunca descrever só o caminho de menu.
- Usuário cola páginas irrelevantes (Central de Ajuda do Business Suite, "Marketing API quickstart", docs iOS "Limited Login") → está perdido no portal; dizer o título certo da tela e mandar o deep link. Um pedido por vez reduz o erro.
- No Graph API Explorer, IGNORAR o painel lateral de guias ("Publish Video/Post/Foto") — são demonstrações; o que se quer é o campo **Token de acesso do usuário** (EAA...) após Generate Access Token. Pergunta "token de acesso ou de aplicativo?" = confirmar: de acesso (app token quem gera é a API).
- Vínculo IG↔Página NÃO é editável no instagram.com web (o "Editar perfil" da web não tem o campo Página — ele avisa "somente no celular"); fazer pelo APP do Instagram (Editar perfil → Informações públicas comerciais → Página → SALVAR no ✓) ou facebook.com pelo perfil da Página → Configurações → Contas vinculadas → Instagram. Central de Contas NÃO vincula IG à Página.

## Diagnóstico: Reels HTTP 400 por vínculo IG↔Página perdido
Quando `POST /{ig}/media` devolve 400 com `error_subcode=33` ("objeto não existe / sem permissão"), antes de mexer em legenda ou `video_url` consulte `GET /{page}?fields=id,instagram_business_account{id,username}` com ambos os tokens (Página e IG). Se o campo `instagram_business_account` NÃO vem no JSON (sobra só `id`), a conta business foi desvinculada da Página — o Facebook continua publicando com o mesmo app/token. Isso exige reautorizar o app e religar a conta (ver "UX com o usuário leigo"), não é erro de caption nem de hospedagem. Registrar a pendência em `TAREFAS.md` e avisar o Cláudio.

## Sequência concluída (validada 09–10/11)
Exchange 60d → me/accounts (token de Página) → teste de publicação invisível → vídeo na Página → vínculo IG confirmado por API. RECEITA PRONTA está em `references/meta-graph-api.md` (tokens, publicação FB/Reels, config.json e armadilhas). Pendência remanescente: hospedagem da URL pública do mp4 p/ Reels (ver `PublicFileUrl` lá).
