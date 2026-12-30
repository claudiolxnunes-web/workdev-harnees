---
name: bpf-prospect-list
description: Use when mapping feed-factory prospects for B2B outreach.
version: 1.0.0
license: MIT
---

# Lista de prospecção — fábricas de ração (B2B BPF)

## When to Use
Montar/atualizar lista de empresas para prospecção Feed_BPF/Audits_BPF ou escolher canal de outreach do setor.

## Fonte oficial da lista (recorrente)
PDF MAPA "Lista de estabelecimentos... SIPEAGRO" em
https://www.gov.br/agricultura/pt-br/assuntos/insumos-agropecuarios/insumos-pecuarios/alimentacao-animal/registro-cadastro
(atualizado ~mensal; URL do arquivo muda — pegar o link da página, não hardcodar).
Parse: pypdf via `uv run --with pypdf python3` (Hermes python não tem pypdf/pip); regex por linha contendo CNPJ:
`^(SIPEAGRO|-) (UF reg) [SIF n] RAZAO CNPJ (Ativo|CANCELADO...) UF2 [sipoa] MUNICIPIO (FAB|FRA|IMP|ARM...)`
Filtrar status=Ativo + atividade FAB; PME = sufixo `- ME`/`EPP` (~10% — ICP do SaaS R$397).
Já gerado 13/11/2026: dados/prospects_fabricantes_ativos.csv (3.579) e prospects_pme_alvo.csv (339).

## Verdades do canal (comprovadas 13/11)
- APIs CNPJ públicas (BrasilAPI, minhareceita) mascaram contato ou 403 — sem atalho.
- DuckDuckGo scraping da VPS = 202 anti-bot; usar tools web_search/web_extract.
- PME de ração: ~90% SEM site próprio → canal é WhatsApp/telefone/indicação/feira, não e-mail frio.
- E-mail funciona para: carteira própria (relação existente), associadas Sindirações (site público), sindicatos/SEBRAE.
- Modelo de e-mail + regras anti-spam/LGPD: ~/canal-bpf/marketing/email_prospeccao.md (manter atualizado).
