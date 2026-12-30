# Login TikTok no browser local (@bpf_consult)

Objetivo: sessão web logada na conta oficial para upload/agendamento nativo. Nunca usar a conta pessoal do Cláudio: no app, antes de aprovar, trocar para @bpf_consult (Perfil → setinha no topo → escolher a conta). Nunca pedir senha ou código de verificação no chat.

## Procedimento (uma única chamada longa do browser_exec)
1. Abrir uma sessão NOMEADA e isolada (`session="tiktok"`): `new_tab("https://www.tiktok.com/login")`, aguardar carga, clicar no `[data-e2e="channel-item"]` cujo texto contém "QR code".
2. O QR é um `<canvas>` de ~170 px, sem `<img>`: `canvas.toDataURL('image/png')` → base64 → arquivo PNG. Decodificar com `~/.venvs/qr/bin/python <skill>/scripts/decode_tiktok_qr.py <png>`; a venv se cria com `python3 -m venv ~/.venvs/qr && ~/.venvs/qr/bin/pip install pillow zxing-cpp numpy`. A saída é um link `https://www.tiktok.com/t/...`.
3. Enviar o link ao Telegram do Cláudio (chat 1108681089) via `sendMessage`; ler `TELEGRAM_BOT_TOKEN` de `~/.hermes/.env` sem imprimir o valor. Incluir o aviso para trocar para @bpf_consult no app antes de tocar.
4. NA MESMA chamada do browser_exec, não encerrar: a cada ~10 s consultar `cdp('Network.getAllCookies')` e procurar cookie `sessionid` de tiktok.com (ou URL `/foryou`). Parar ao encontrar; teto ~5–6 min. A sessão logada depois é reutilizável.
5. Validar upload/agendamento com um teste antes de afirmar que funciona; enquanto não validado, seguir roteiro manual + `publicar.py registrar`.

## Armadilhas
- A aba pode voltar para `about:blank` entre chamadas do browser; o QR morre junto e o celular cai em erro de redirecionamento. Por isso NÃO enviar o link e sair da chamada para conversar: entregar o link e esperar a confirmação dentro da mesma chamada.
- Enquanto a página vive, re-decodificar devolve o MESMO link (o token não rotaciona sozinho); a expiração vem de aba morta/tempo. Se o celular der erro, gerar novo QR com a página reaberta.
- O link pode abrir no navegador do celular em vez do app; conferir que o app tem @bpf_consult como conta ativa antes de disparar.
- O link é uma autorização de login de curta duração: tratar como credencial temporária, não repetir em respostas ou logs depois de usado.
