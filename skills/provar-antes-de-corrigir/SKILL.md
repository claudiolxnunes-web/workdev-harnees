---
name: provar-antes-de-corrigir
description: Use ao corrigir falha ou mexer em segurança no WorkDev Harness quando o usuário quer prova antes da correção e reteste depois. Cobre branch nova, prova em .proof, tabela antes/depois e nenhum commit, merge ou push sem pedido.
---

# Provar antes de corrigir

1. Crie uma branch nova na `main` para o trabalho (`git checkout -b <assunto>`); não apague branches nem faça push.
2. Antes de corrigir, escreva a prova: um teste, script ou fixture em `.proof/` (ignorado pelo git) ou no projeto de teste em `playground/`, usando só dados falsos.
3. Rode a prova e capture a saída que mostra a falha (antes). Não corrija ainda.
4. Aplique a correção mínima.
5. Rode a mesma prova de novo e mostre a saída depois.
6. Rode os testes de regressão que existirem.
7. Resuma numa tabela: ponto, antes, depois, prova e correção.
8. Não faça commit/merge/push sem aprovação; quando o usuário aprovar, use a branch e avise.

Regras do projeto: responder em português curto, nunca imprimir segredos ou chaves, usar só dados falsos, e não usar `--no-sandbox` ou apagar arquivos fora do workspace.
