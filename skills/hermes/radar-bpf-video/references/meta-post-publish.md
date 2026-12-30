Publicação no Facebook e Instagram do Radar Imersão

Facebook Page (page_id: 1307889212417442):
  • Verificar token: o campo `token_pagina` em `dados/meta_app.json` deve ser long‑lived (validade ~2 anos). Se der erro 401, renove no painel do desenvolvedor Facebook.
  • Comando curl (exemplo, substitua `access_token` pelo valor do JSON):
    curl -X POST \
      "https://graph.facebook.com/v20.0/1307889212417442/feed?message=..." \
      --data-urlencode "access_token=<TOKEN>"
  • O retorno trará `id` da publicação; caso haja erro, confira a validade do token e a legenda (máx. 2.000 caracteres).

Instagram Business (ig_id: 17841458017272836):
  • O Instagram exige mídia (imagem ou vídeo). Use uma imagem de exemplo da Pixabay ou o vídeo de saída `saida/sexta.mp4`.
  • 1️⃣ Criar container da mídia:
    curl -X POST \
      "https://graph.facebook.com/v20.0/17841458017272836/media?image_url=<URL_IMAGEM>&caption=<LEGENDA>" \
      --data-urlencode "access_token=<TOKEN>"
  • 2️⃣ Publicar o container:
    curl -X POST \
      "https://graph.facebook.com/v20.0/17841458017272836/media_publish?creation_id=<CRIATION_ID>&access_token=<TOKEN>"
  • Se a legenda não estiver anexada automaticamente, Cole-a manualmente no app após a publicação.

Legenda padrão (extrato de legenda_2026-12-04.txt):
  Radar Imersão 04/12 — Fornecedor sem procedência: ...
  (texto completo em dados/legenda_2026-12-04.txt)