---
name: recover-session-context
description: Use when recovering context after a crash or new session.
version: 1.0.0
author: Hermes Agent
license: MIT
metadata:
  hermes:
    tags: [workflow, session, recovery]
    related_skills: [radar-bpf-video]
---

# Recuperar contexto após travada / sessão nova

## When to Use
Usuário abre chat pedindo "recupera o contexto" / "deu uma travada" / retoma projeto antigo, ou tu precisas reconstruir o estado de uma tarefa que não está na tua janela. O objetivo: voltar ao ponto EXATO em que a sessão parou, com estado verificado, sem repetir passos mortos.

## Ordem de coleta (independentes → em lote)
1. Memória + profile (já carregados) e os arquivos-nota do projeto: `HANDOFF.md`, `TAREFAS.md`, README na workdir. Eles dão o mapa, não a verdade do momento.
2. `session_search` sem args → lista de sessões recentes por `last_active`; abre a mais relevante (`session_id` sozinho → primeiras 20 + ÚLTIMAS 10 mensagens — o fim é o ponto exato da trava). Só usa `around_message_id` para o miolo se precisar do meio da história.
3. Estado VIVO em disco/API (o que vale): `ls -la` da workdir com mtimes (a linha do tempo real), tokens/credenciais (`~/.config/...`, arquivos 600), cron jobs listados COM `last_status`/`last_error`, `date`. O mtime de um arquivo conta mais que qualquer nota.
4. O que a sessão morta ainda está fazendo AGORA: `pgrep -af '<script de publicação/envio>'` e o efeito gravado do lado de fora depois da última mensagem (ledger, playlist/uploads/feed da plataforma, caixa de saída). Processo em background sobrevive ao crash e conclui sozinho minutos depois.

## Regras
- Antes de refazer uma ação externa (publicar, enviar, apagar), prove que ela não foi concluída: `pgrep -af <script>` mostra processo ainda rodando, e o ledger/plataforma mostra o efeito já gravado. Ação externa retomada às cegas duplica o resultado (dois uploads, dois posts) e a limpeza depois custa mais que a checagem.
- Nota vs disco divergem? O disco/API manda. Nunca repita instrução obsoleta da nota nem da própria sessão anterior: cheque se o passo já foi feito (e como) antes de propor de novo.
- O último pedido pendente ao usuário na sessão travada pode já ter sido cumprido entre os turnos (tokens/valores colados depois da trava): verifica o estado em disco ANTES de re-pedir qualquer credencial ou decisão.
- Reporte em pt-BR em 3 baldes: **o que andou** (cada item com a verificação que viste), **onde travou** (a ação exata que ficou no ar), **próximo passo** (uma pergunta ou uma ação, não duas).

## Pitfalls
- `timestamp` do session_search é epoch em segundos — converte (ou compara com `date`) antes de afirmar "a sessão parou agora"; sessões longas vivem dias e o tail pode ser de ontem.
- Mensagens de tool voltam `content_truncated` — não cites conteúdo de tool truncada como fato; rola `around_message_id` ou relê o arquivo de origem.
- Não re-execute setup destrutivo (regerar token/link, recriar app) "para retomar" — na device-flow/Google e Meta o link/código antigo costuma continuar válido; o estado salvo em disco (mtime + arquivo de state) prova o que ainda presta.
- Se a sessão travada terminou esperando valores do usuário, o resumo deve reabrir EXATAMENTE aquele pedido (com os valores já recebidos marcados como recebidos), não um resumo geral do projeto.
- Cron explica lacunas de estado: `last_status: error` + `last_error` (ex.: modelo free expirado devolvendo HTTP 404) mostram POR QUE o entregável do horário nunca chegou — leia antes de concluir que o usuário ignorou ou que o trabalho não existia.
- Duas sessões vivas ao mesmo tempo (gateway/Telegram + local/CLI): abra a de `last_active` mais recente; a outra pode conter só mensagens de erro de modelo e mandar você atrás do problema errado.
