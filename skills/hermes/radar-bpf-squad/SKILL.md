---
name: radar-bpf-squad
category: radar-bpf
description: Squad Radar BPF de 5 agentes IA.
---

## Visão Geral

Pipeline de 5 agentes em sequência com checkpoints de aprovação. Entrada/saída em JSON/texto. Integração com Telegram já configurado (telegram.env).

## Agentes

| Agente | Entrada | Saída | Checkpoint |
|--------|---------|-------|-----------|
| **Researcher** (Pesquisador) | Palavra‑chave, data, local (GO/MG) | JSON {title, summary, url, source} | Aprovar coleta? (✓/✗) |
| **Writer** (Redator) | JSON Researcher + data por extenso | Texto newsletter (10 emails + corpo) + post Instagram | Aprovar texto? (✓/✗) |
| **Designer** (Designer) | Texto Writer + tema (carrossel/imagem) | Descrição layout + elementos (cores, placeholders) | Aprovar design? (✓/✗) |
| **Reviewer** (Revisor) | Textos/design aprovados | Relatório conformidade: ✅/❌ citação legal, ⚠️ pontos | Aprovar revisão? (✓/✗) |
| **Publisher** (Publicador) | Materiais aprovados | Envia no Telegram @radar_bpf_hermes_bot ou gera comando curl para FB/IG | Concluído |

## Pipeline (execução)

1. **Start** – usuário roda `/opensquad run "Radar BPF"` (ou `python3 /home/hermes/radar_squad.py`).
2. Researcher coleta notícias → JSON bruto apresentado → checkpoint 1.
3. Writer gera newsletter + post → preview → checkpoint 2.
4. Designer cria descrição de carrossel/imagem → preview → checkpoint 3.
5. Reviewer verifica citação legal → relatório → checkpoint 4.
6. Publisher envia vídeo/texto no Telegram ou prepara post manual.

## Checkpoints

Em cada checkpoint o assistente pergunta ao usuário e aguarda resposta "aprova" ou "revisar". Se "revisar", o agente respectivo retorna com ajustes.

## Integração Telegrams

- Bot @radar_bpf_hermes_bot token e chat_id 1108681089 já salvos em `~/canal-bpf/dados/telegram.env`.
- Publisher usa apenas esses dados; nenhuma nova credencial é criada.
- Envio de vídeo já testado com `curl -F "video=@/home/hermes/canal-bpf/saida/dia_com_nova_narracao.mp4" "https://api.telegram.org/bot.../sendVideo?chat_id=1108681089"`.

## Arquivos de apoio (já existentes)

- `dia.mp4` – vídeo base (108 s)
- `dia_corrigido.mp4` – com legenda SRT corrigida
- `dia_com_nova_narracao.mp4` – vídeo + nova narração (ano por extenso)
- `narracao_nova.mp3` – TTS ano "dois mil e vinte e seis"
- `legenda_corrigida.srt` – SRT data "21 de dezembro de 2026" (ajustado para 23 de dezembro)
- `newsletter.txt` – rascunho 10 emails + corpo + SMTP (25 564 bytes)

## Comandos disponíveis (após criação)

| Comando | Efeito |
|---|---|
| `/opensquad create "Radar BPF squad"` | Gera estrutura de pastas e arquivos de definição (sem escrever dados ainda). |
| `/opensquad run "Radar BPF"` | Executa pipeline completo: Pesquisador → Writer → Designer → Reviewer → Publisher. |
| `/opensquad checkpoint` | Retorna ao checkpoint atual caso interrupção. |
| `/opensquad export txt` | Exporta newsletter gerada para `/home/hermes/canal-bpf/dados/newsletter.txt`. |
| `/opensquad export video` | Envia vídeo final pelo Telegram (já testado). |

## Restrições (sempre aplicáveis)

- Máximo 10 linhas por legenda/texto
- Token Facebook/Instagram: verifique permissões `pages_read_engagement` e `pages_manage_posts` e regenere token long‑lived no painel do desenvolvedor se aparecer erro 200
- Foco tópico (25/12/2026): Facebook posting liberado a partir da próxima edição usando página BPFConsult ID 1426604867196997 com PageAccessToken de config.json; não renovar token app antigo e não republique posts antigos.
- Instagram: não publicar até novo aviso do Cláudio.
- Fundo MUST BE: fábrica de ração/nutrição animal (nunca agricultura genérica/moda/varejo)
- Incluir URL completa de fonte no final (não apenas domínio)
- Horário: seg/qua/sex às 19h (BRT) para posts diários
- Apresentador: perito genérico (Doctor in White Coat), nunca gêmeo digital de Cláudio
- Modelos preferenciais: deepseek pago + OpenAI key própria
- Nunca associar conteúdo Radar BPF a Vacinar/BPF_Consult, agricultura genérica, moda, varejo

## Schedule Semanal

| Dia | Horário (BRT) | Ocorrência |
|-----|---------------|------------|
| Segunda | 19h | Pipeline roda: Pesquisador → Writer → Designer → Reviewer → Publisher |
| Terça | — | Descanso / atualização de dados |
| Quarta | 19h | Mesmo fluxo da Segunda |
| Quinta | — | Descanso / preparação newsletter |
| Sexta | 19h | Última postagem da semana (mesmo fluxo) |
| Sábado | — | Acúmulo de métricas, rascunho newsletter |
| Domingo | — | **Newsletter**: Analista compila semana (postagens, views/curtidas, somatório acumulado) → Publisher envia via Telegram |

## Integração Aberta

- O usuário pode executar `npx opensquad init` e `/opensquad create radar-bpf` em seu ambiente Node 20+.
- Ou acionar manualmente via `execute_code` no Hermes, seguindo a lógica do squad (coletar → gerar → aprovar → enviar).
- O squad pausa nos checkpoints para aprovação antes de cada postagem/publicação.

## Referências Rápidas

- references/agent-roles.md: papéis detalhados Pesquisador/Criador/Checkpoint/Publisher
- scripts/verify-constraints.py: verificação rápida antes de publicar (10 linhas, fundo fábrica, URL completa)
