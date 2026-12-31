---
name: chrome-devtools
description: Controla e inspeciona o Chrome do usuário (abas reais, com logins/cookies) via MCP chrome (chrome-devtools-mcp com --autoConnect): navegar, clicar, preencher formulários, ler a página aberta, tirar screenshot, console, rede e performance. Acione quando o pedido mencionar Chrome, navegador, aba, abrir site, navegar, clicar, preencher formulário, screenshot de página, depurar página aberta, ou ler o que está na tela do navegador.
---

# Chrome do usuário (chrome-devtools-mcp via autoConnect)

As ferramentas do MCP `chrome` aparecem no motor com o prefixo `chrome_` (ex.: `chrome_list_pages`, `chrome_navigate_page`, `chrome_take_snapshot`, `chrome_click`, `chrome_fill`, `chrome_take_screenshot`, `chrome_evaluate_script`). Elas usam o Chrome **aberto pelo usuário**, no perfil real (cookies, logins e extensões).

## Pré-requisito (uma vez)
1. O Chrome precisa estar aberto (versão 144+; aqui é 159).
2. Em `chrome://inspect/#remote-debugging`, o usuário ativa **Remote debugging**.
3. Na primeira vez que o agente conecta, o Chrome mostra um diálogo pedindo permissão — o usuário clica **Allow**.
4. Se a conexão falhar, peça ao usuário para conferir o passo 2 e responder ao diálogo; não tente iniciar outro Chrome nem usar `--no-sandbox`.

## Fluxo típico
1. `chrome_list_pages` — vê as abas abertas (id, título, url). Ou `chrome_new_page` com `url`.
2. `chrome_navigate_page` (com `pageId`) para ir a uma URL.
3. `chrome_take_snapshot` — árvore da página com `uid`s dos elementos (use `pageId`).
4. `chrome_click`, `chrome_fill`, `chrome_type_text`, `chrome_press_key` usando os `uid`s. `chrome_fill` costuma aceitar `includeSnapshot: false`.
5. Para ver a tela: `chrome_take_screenshot` (passe `filePath` se quiser evitar despejar imagem no contexto). Para dados de runtime: `chrome_evaluate_script`. Para depurar: `chrome_list_console_messages`, `chrome_list_network_requests`, `chrome_wait_for`.

## Cuidados
- É o navegador real do usuário: ações como comprar, enviar mensagem, excluir ou preencher dados sensíveis devem ser confirmadas antes.
- Não mexa nas extensões do Chrome (a categoria de ferramentas de extensão não está habilitada).
- Se uma ferramenta pedir `pageId`, pegue o id em `chrome_list_pages`.
- Limite de dados: use `filePath`/paginação em snapshots/screenshots grandes.
