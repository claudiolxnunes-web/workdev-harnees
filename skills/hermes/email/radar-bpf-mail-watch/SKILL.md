---
name: radar-bpf-mail-watch
description: Use when changing or running the BPF inbox porter.
metadata:
  hermes:
    tags: [email, radar-bpf, automation]
    related_skills: [email-inbox-triage, vps-smtp-outbound-debug]
---

# Radar BPF e-mail porter (mail_watch.py)

## When to Use
Running, testing or changing the automatic inbox management of contato@bpfconsult.com.br, or when the cron `radar-bpf-mail` alert misbehaves.

## What it is
`~/canal-bpf/mail_watch.py` guards `contato@bpfconsult.com.br` (ad-lead inbox). Cron `radar-bpf-mail` runs it 08h/14h/18h America/Sao_Paulo and posts a pt-BR alert to Telegram chat 1108681089 (Cláudio's Hermes bot). Credentials never print; `mail_gd.py` shares `~/.config/canal-bpf/mail.env`.

## Policy (approved by Cláudio 14/11/2026)
- noise (noreply/newsletters/own-domain) -> mark read + move to Archive, no asking.
- real LEAD (BPF/ração/nutrição keywords or Re: on campaign) -> AUTO-REPLY alone: thanks + Feed_BPF pitch + WhatsApp (61) 99675-7585 + site link; header `Auto-Submitted: auto-replied`; copy saved to Sent; thread answered once (ledger `dados/mail_ledger.json`).
- gov/council (.gov.br, CRMV...) / vendor-sales / ambiguous -> NEVER reply; only alert. Vendor check runs BEFORE lead keywords (pitches name-drop "BPF" in the subject).
- Alert content: leads answered (sender+subject), attention items, archived count; quiet line if nothing new.

## Key facts / pitfalls
- Submission host is `smtpout.secureserver.net:465` (NOT the MX `smtp.secureserver.net`, whose 465/587 silently drop).
- Dry-run must NOT persist the ledger (it would make the real run skip everything).
- Simulate inbound mail with IMAP APPEND (message, flags and date args required) to test end-to-end; remove the fake inbox message AND its Sent copy afterwards and strip `-fake` rows from `marketing/enviados_log.csv`.
- Bounces to bogus test addresses arrive as MAILER-DAEMON noise and get auto-archived — expected, harmless.
- After editing the script always rerun `python3 mail_watch.py --selftest` (classification fixtures) before any live cron fire; the regex constants at the top are the single policy source.
- Avoid `| head` when running the script — its JSON print at exit raises BrokenPipeError if the pipe closes early (work is already saved; check dados/mail_resumo.json instead).
