---
name: vps-smtp-outbound-debug
description: Use when diagnosing SMTP/IMAP failures from a VPS.
version: 1
author: Hermes Agent
license: MIT
metadata:
  hermes:
    tags: [email, smtp, vps, debugging, network]
    related_skills: [non-tech-user-remote-shell-guidance, email-inbox-triage]
---

# Debugging outbound mail from a VPS

## When to Use
A mail script can't connect, times out at login, sends fail while receiving works (or vice-versa), or an SMTP setup on a server needs port/block attribution. Goal: attribute the failure to (a) credentials, (b) wrong server/port, (c) local firewall, (d) hoster network block — in that order, cheaply.

## Procedure

1. **Validate the credentials file itself first, silently.** Parse it with the consumer script's own reader (`creds()` style) and print only key names and password LENGTH — never the password. A short length (e.g. 3 chars) means something was mis-entered — but before suspecting the user's typing, compare against your OWN setup command: a literal `'***'` (3 chars) in the secret slot of a template saves asterisks on every run and fakes a successful save. Fix that before any network test.
2. **Read the consumer script's docstring before trusting assumptions** about where credentials should come from — it usually defines the exact file format and creation procedure (create-once, not copy).
3. **Port matrix from the server**, foreground, per endpoint ~10s:
   ```bash
   for hp in smtp.example.net:465 smtp.example.net:587 smtp.example.net:25 imap.example.net:993; do
     h=${hp%:*}; p=${hp#*:}
     timeout 10 bash -c "exec 3<>/dev/tcp/$h/$p" 2>/dev/null && echo "$hp ABRE" || echo "$hp FALHOU"
   done
   ```
4. **Cross-check a block against a second provider** before blaming the mail host: test `smtp.gmail.com:587` and `smtp.google.com:465` too. If port 465 times out toward TWO unrelated providers while 25/587/993 connect, the block is network-level (hoster or local firewall), not provider-side.
5. **Timeout vs refused semantics:** silence until `timeout` kills = DROP (firewall filtering). Immediate `Connection refused` = port closed at the destination. This distinction decides who to blame.
6. **Rule out IPv6 egress** when DNS has AAAA records: `dig +short AAAA host` and retest pinned to IPv4: `timeout 12 openssl s_client -4 -connect host:465 </dev/null`.
7. **Identify the correct mail platform via MX** before accepting host/port guesses:
   ```bash
   dig +short MX domain.com.br; dig +short TXT domain.com.br | grep -i spf
   ```
   `*.secureserver.net` MX = GoDaddy legacy/VXN. `protection.outlook.com` = M365 (smtp.office365.com:587 STARTTLS). SPF `include:` names the sending backend.
8. **Probe authenticated-submission capability on port 25** (it often opens but is relay-only):
   ```python
   s = smtplib.SMTP(host, 25, timeout=15); s.ehlo()
   print('AUTH' in s.esmtp_features, 'STARTTLS' in s.esmtp_features)
   ```
   No AUTH advertised = inbound relay port, useless for submission — do not "work around" blocked 465 by forcing 25.
9. **Check the server's own firewall** (needs root): `iptables -S | grep -E '465|smtp'` and `nft list ruleset | grep -E '465|reject|drop'`. Verify from the user's pasted output that these ran AS ROOT — unprivileged `nft ... 2>/dev/null` prints EMPTY output that reads like "no rules" but proves nothing, while `iptables` at least leaks a "Permission denied". Don't hide stderr when the goal is proving absence of rules.
10. **If local rules are clean but the port still times out to multiple providers → hoster-level block.** Open a support ticket with a template like: *"My VPS cannot connect to TCP 465 toward smtp.secureserver.net and smtp.google.com — ports 25, 587, 993 work. Please unblock outgoing SMTP port 465 on my account."*

## Pitfalls

- GoDaddy: `smtp.secureserver.net` is the MX/inbound relay (port 25 answers but never AUTH/STARTTLS; 465/587 silently drop). Authenticated submission is `smtpout.secureserver.net` (465 SSL or 587 STARTTLS) and works even from datacenter IPs. Always verify the documented *submission* hostname before attributing timeouts to hoster/ISP blocks — the MX host is not the submit host.
- GoDaddy legacy mail (secureserver.net) accepts authenticated submission ONLY on 465/SSL; its 587 silently drops and its 25 is relay-without-AUTH. IMAP 993 usually works even when sending is blocked — "receive OK, send timeout" is the signature of a blocked submission port, not bad credentials.
- While 465 is blocked, still decide whether the stored password is correct by attempting an IMAP LOGIN on 993: a successful login (inbox message count returns) exonerates credentials and isolates the failure to the network path.
- Hostinger VPS default: outbound TCP 465 is silently dropped (Gmail's 465 drops too, while 25/587/993 connect) even with clean local rules (`iptables -S OUTPUT` = ACCEPT, ufw shows inbound-only). Attribution sequence that works: port matrix → cross-provider 465 test → `iptables -S OUTPUT` + `ufw status` → if clean, it is hoster-level; fix = hPanel support chat requesting unblock of outgoing port 465.
- A failed `cp`/redirect followed by a bare `echo OK` prints a false success; always chain setup steps with `&&` so the marker is truthful.
- `~` in a command expands to the CURRENT user's home — give absolute paths when a command may run in a root shell.
