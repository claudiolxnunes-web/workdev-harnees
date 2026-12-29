---
name: jev-decisions
description: >-
  Get fast, typed, calibrated judgments from the Jev System One model through the
  OpenRouter Decisions API — choice labels, rubric scores, and yes/no
  probabilities your code can branch on. Use for routing, triage, moderation,
  guardrails, deduplication, evals and any small fuzzy decision that would
  otherwise need an expensive LLM call or brittle rules.
metadata:
  endpoint: https://openrouter.ai/api/v1/decisions
  docs: https://openrouter.ai/docs/guides/community/jev
  model: typesafe/jev-1.14
---

# Jev decisions no WorkDev Harness

Jev devolve **decisões tipadas, não texto**: um rótulo de escolha, um score
fracionário ou uma probabilidade sim/não (`noul`), cada um com probabilidades
calibradas. Ele não escreve prosa — leia o valor e ramifique.

## Como está conectado no Harness

- MCP local `jev` (`harness/jev/server.ts`), registrado em
  `.home/config/opencode/opencode.json`. As ferramentas aparecem como
  **`jev_decide`**, **`jev_noul`**, **`jev_choice`**, **`jev_score`**.
- Usa a **Decisions API do OpenRouter** (`POST https://openrouter.ai/api/v1/decisions`)
  com o modelo padrão `typesafe/jev-1.14` e a **chave do OpenRouter** já
  configurada na aba Provedores do Harness (credencial `openrouter` do engine;
  se não houver, a variável `OPENROUTER_API_KEY`).
- Não precisa de conta nem chave no jevmodel.org: o custo sai do saldo do
  OpenRouter e vem em `usage.cost` na resposta.
- Trocar o modelo: passe `model` (ex.: `~typesafe/jev-latest`, ou um modelo de
  decisão do OpenRouter — `GET https://openrouter.ai/api/v1/models?output_modalities=decisions`).

## Quando usar

- Rotear ou classificar: tickets, e-mails, registros → um `choice` tipado
- Pontuar ou priorizar: severidade, qualidade, fit → `score` num rubrica
- Travar ou filtrar: escalar?, seguro para merge?, injeção? → probabilidade `noul`
- Julgamentos em lote: até **8 perguntas por chamada**, todas sobre o mesmo state

NÃO use o Jev para gerar texto, código ou explicações — ele não faz isso.

## Ferramentas

| ferramenta | argumentos | devolve |
|---|---|---|
| `jev_decide` | `state`, `questions` (mapa nome→{type, instructions, criteria?}), `assets?`, `reference_date?`, `model?` | todas as respostas tipadas + `usage` |
| `jev_noul` | `state`, `question`, `criteria?` ({true, false}), `model?` | `{noul: 0-1, confidence?}` |
| `jev_choice` | `state`, `question`, `options` (objeto {chave: descrição} ou array de strings), `model?` | `{choice: chave, probabilities: {...}, confidence}` |
| `jev_score` | `state`, `question`, `levels` (lista ordenada 2–10 descrições), `model?` | `{score: 0..N-1, probabilities: [...], confidence}` |

`state` pode ser string ou array de partes (ex.: texto + `image_url`).

### Tipos de pergunta (para `jev_decide`)

| type | criteria | devolve |
|------|----------|---------|
| `choice` | mapa opção → descrição (2–20 opções por pergunta) | chave vencedora + probabilidades por opção + confidence |
| `score` | lista ordenada de 2–10 descrições de nível | score fracionário (média ponderada) + distribuição + confidence |
| `noul` | `{true, false}` opcional | probabilidade de sim, 0–1 |
| `box` | caixa `[x0, y0, x1, y1]` (só Jev 1.14+) | — |
| `multi_choice`, `extract_*`, `multi_extract_*` | veja os docs do OpenRouter | — |

`instructions` pode ser string ou objeto `{task, context}`.

### Exemplo de chamada

```
jev_decide(
  state = "Cliente: fui cobrado duas vezes. Resolvam rápido.",
  questions = {
    "team": {
      "type": "choice",
      "instructions": "Qual time deve cuidar disso?",
      "criteria": {
        "billing": "Pagamentos, faturas, reembolsos",
        "technical": "Bugs, indisponibilidade, integrações",
        "sales": "Upgrades, novas contas"
      }
    },
    "escalate": { "type": "noul", "instructions": "Um humano deve revisar agora?" },
    "urgency": {
      "type": "score",
      "instructions": "Quão urgente é este ticket?",
      "criteria": ["Pode esperar a próxima release", "Resolver nesta semana", "Bloqueando receita agora"]
    }
  }
)
```

## Formato da resposta

```json
{
  "model": "typesafe/jev-1.14-20261014",
  "provider": "TypeSafe",
  "answers": {
    "team": {"type": "choice", "choice": "billing", "probabilities": {"billing": 0.91, "technical": 0.07, "sales": 0.02}, "confidence": 0.91},
    "escalate": {"type": "noul", "noul": 0.87},
    "urgency": {"type": "score", "score": 2.6, "probabilities": [0.05, 0.35, 0.6], "confidence": 0.6}
  },
  "usage": {"input_tokens": 296, "output_tokens": 20, "cost": 0.000012432}
}
```

Pergunta recusada vem como `{"type":"refusal"}`. Erro HTTP vem como texto
"Erro: ..." com `isError: true`.

## Playbook

- **Pergunte tudo em uma chamada.** As perguntas compartilham o state e rodam em
  paralelo — 3 perguntas numa chamada custam bem menos que 3 chamadas.
- **Use limiar, não confie cego.** Um `noul` de 0.87 é probabilidade: escolha seu
  corte (ex.: ≥0.9 aprova sozinho, 0.6–0.9 revisa, <0.6 rejeita) e registre.
- **Choice > texto livre.** Converta "resuma o ticket" em poucas opções
  rotuladas — calibrado, parseável, barato.
- **Política nas instructions.** "CPF compartilhado é decisivo; grafia da cidade
  é evidência fraca" funciona melhor do que esperar que o modelo adivinhe.
- **State enxuto.** Pedidos acima de ~32k bytes de texto caem em long-context
  (mais lento/menos preciso); serialize só o que a decisão precisa.
- **Fixe a versão em produção** (ex.: `typesafe/jev-1.14`) para os limiares não
  deslizarem.

## Limites e cobrança

- OpenRouter: cobra tokens de entrada (e os de saída do Jev, baratíssimos); o
  custo exato vem em `usage.cost`. Modelos `:free` existem para decisão.
- 1–8 perguntas por pedido.
- `402` = saldo OpenRouter vazio.
- Sem acesso direto por shell: use as ferramentas `jev_*` (a chave fica no
  Harness e não deve ser impressa).

Referência: https://openrouter.ai/docs/guides/community/jev · https://jevmodel.org/docs/
