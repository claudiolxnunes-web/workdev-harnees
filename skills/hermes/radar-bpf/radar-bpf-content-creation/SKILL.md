---
name: radar-bpf-content-creation
category: radar-bpf
description: Creates high-engagement BPF/ration posts for Radar Bot.
---

## Constraints (always apply)
- Máximo 10 linhas por legenda
- Fundo MUST BE: fábrica de ração/nutrição animal (nunca agricultura genérica/moda/varejo)
- Incluir URL completa de fonte no final (não apenas domínio)
- Horário: seg/qua/sex às 19h (BRT)
- Nunca associar conteúdo Radar BPF a Vacinar/BPF_Consult, agricultura genérica, moda, varejo
- Apresentador: perito genérico (Doctor in White Coat), nunca gêmeo digital de Cláudio
- Modelos preferenciais: deepseek pago + OpenAI key própria

## Agent Workflow (seg/qua/sex 19h BRT)

### 1. Pesquisador (coleta de dados)
- Consultar fontes oficiais: bpfconsult.com.br, FB @bpfconsult, IG @bpfconsult, YT BPF_Consult
- Verificar atualizações MAPA/portarias do dia
- Coletar métricas do dia anterior (views/curtidas)
- **Pitfall**: Nunca extrair conteúdo de agricultura genérica; focar apenas em fábrica de ração/ nutrição animal
- **Pitfall**: Sempre incluir URL completa da fonte (ex: bpfconsult.com.br/regulamento, portaria MAPA link direto)

### 2. Criador de Conteúdo (gera legenda)
- Receber prompt estruturado (um dos 10 prompts da base)
- Preencher variáveis [ ] com dados coletados
- Estrutura da legenda (obrigatória nesta ordem):
  1. GANCHO (linha 1): ⚠️ + número/etapa ou pergunta
  2. CORPO (linhas 2-7): Tópicos curtos (máx 6)
  3. CTA FINAL (linha 8): Pergunta ou chamado para ação
  4. TAG/SOURCE (linha 9): @bpfconsult ou fonte
  5. FECHAMENTO (linha 10): "Salve para consultar depois"
- **Pitfall**: Não exceder 10 linhas; contar manualmente antes de publicar
- **Pitfall**: Evitar agrandar escopo além de fábrica/ração (agricultura genérica falha regulatory check)

### 3. Checkpoint Aprovação
- Apresentar preview do post para Cláudio
- Esperar resposta: "aprova" ou "revisar"
- Se "revisar": retornar ao Criador ajustar conforme feedback
- Se "aprova": seguir para Publisher
- **Pitfall**: Não publicar sem checkpoint verde; atrasa schedule

### 4. Publisher (Telegram)
- Envia via bot @radar_bpf_hermes_bot, chat_id 9124997423
- Confirmar post publicado no canal
- Registrar views/curtidas para newsletter acumulada
- **Pitfall**: Token do bot deve estar em ~/canal-bpf/dados/telegram.env com chmod 600

## Prompt Base (referência)
- Arquivo principal: /home/hermes/radar-bpf-creator-prompts.md
- Contém 10 prompts estruturados para tipos de post: vídeo curto MAPA, checklist documentos, depoimento cliente, atualização regulatória, erros/multas, dica prática, pergunta/enquete, before-after, tutorial, data comemorativa
- Cada prompt tem: CONSTRAINTS, ESTRUTURA da legenda, EXEMPLO DE CONTEÚDO, variáveis [ ] para preenchimento dinâmico

## Schedule Semanal
| Dia | Horário (BRT) | Ocorrência |
|-----|---------------|------------|
| Segunda | 19h | Pipeline roda: Pesquisador → Criador → Checkpoint → Publisher |
| Terça | — | Descanso / atualização de dados |
| Quarta | 19h | Mesmo fluxo da Segunda |
| Quinta | — | Descanso / preparação newsletter |
| Sexta | 19h | Última postagem da semana (mesmo fluxo) |
| Sábado | — | Acúmulo de métricas, rascunho newsletter |
| Domingo | — | **Newsletter**: Analista compila semana (postagens, views/curtidas, somatório acumulado) → Publisher envia via Telegram |

## Integração Aberta
- O usuário deve executar `npx opensquad init` e `/opensquad create radar-bpf` em seu ambiente Node 20+.
- Ou acionar manualmente via `execute_code` no Hermes, seguindo a lógica do squad (coletar → gerar → aprovar → enviar).
- O squad pausa nos checkpoints para aprovação de Cláudio antes de cada postagem.

## Referências Rápidas (references/)
- references/agent-roles.md: papéis detalhados Pesquisador/Criador/Checkpoint/Publisher
- references/prompt-templates.md: templates dos 10 prompts com variáveis preenchíveis
- scripts/verify-constraints.py: script de verificação rápida antes de publicar (confirma 10 linhas, fundo fábrica, URL completa)
