---
name: non-tech-user-remote-shell-guidance
description: Use when guiding a non-technical user through SSH steps.
version: 1
author: Hermes Agent
license: MIT
metadata:
  hermes:
    tags: [ssh, terminal, credentials, user-guidance]
    related_skills: [vps-smtp-outbound-debug]
---

# Guiding a non-technical user through terminal/SSH tasks

## When to Use
Walking a user unfamiliar with shells/panels through SSH, server file setup, or secret entry via copy-paste commands.

For users who don't know panels, editors or shells (e.g. Cláudio): one numbered step = one paste, exact values, and every instruction states WHICH prompt it belongs to (`hermes@srv:~$` vs `root@srv:~#` vs local laptop). Before issuing any command touching `~`, first confirm the live prompt — the same command silently targets the wrong home in the wrong shell.

## Secret setup (passwords, API keys)

- Never accept a secret in chat — even when the user pastes it unprompted, refuse to use it, don't echo it, and advise rotating it because it is now exposed in conversation. This covers platform access tokens pasted while following panel guidance (`EAAB…` / `EAAd…` user tokens, `APP_ID|APP_SECRET` app tokens): acknowledge the FORMAT only ("formato correto, guarde no arquivo"), write it into the file yourself, and from then on refer to it as `***`. Quoting a live token back inside a numbered step list republishes the credential and is a correction the user should not have to make.
- Avoid editors like nano for SECRETS: the Ctrl+O-then-Enter sequence is the #1 failure point when the user cannot see what they pasted. For a quick one-shot, prefer a pasteable one-liner that reads the secret interactively and writes the file:
  ```bash
  read -rsp "Senha do X: " P && printf "export KEY='***'\n" "$P" > /abs/path/file.env && chown u:u /abs/path/file.env && chmod 600 /abs/path/file.env && unset P && echo GRAVOU_OK
  ```
  Warn explicitly that the screen staying blank while typing is NORMAL, and require the `GRAVOU_OK` marker.
- Verify from the agent side without exposure: print only key names, line lengths and password length; grep that the placeholder is gone; run the tool's own connectivity test with output masked.
- After the FIRST success marker, check the stored value's length yourself before blaming the user's typing. Exactly 3 chars usually means a literal `'***'` was stored — i.e. your own command template carried the placeholder in the secret slot instead of `'%s' "$P"`, so every attempt "succeeded" while saving asterisks. Fix your template, own the error plainly, then re-guide.
- If the one-liner save fails twice, stop re-instructing and install a helper script on the server the user runs with one short command: getpass prompt TWICE (confirmation), refuse values shorter than a minimum or equal to any known placeholder, and print `GRAVADO_OK (N caracteres)` — length only. The double entry catches the premature-Enter failure mode; the short command removes paste errors and prompt confusion.

## Command-shape rules

- Never hand the user a secret-writing one-liner whose printf template contains a literal placeholder like `'***'` where `'%s'` should be — they run it verbatim and the placeholder is stored as the "password", and every "GRAVOU_OK" looks honest. Preferred: ship a helper script server-side (`bash ~/proj/gravar_senha.sh`) that prompts twice via getpass, validates length, refuses known placeholders, and prints the char count. If the user reports success but the stored value is short/placeholder, suspect a literal-template bug, not user mistyping.

- Chain multi-step shell instructions with `&&` end-to-end; a standalone final `echo OK` lies about the failed steps before it.
- Use unique success tokens (`COPIADO_OK`, `GRAVOU_OK`) so the user can paste back one word as proof.
- Read the exact error wording before recommending privilege fixes: `Permission denied` = wrong shell/creds; `No such file or directory` from root too = the source never existed and no amount of sudo will help — switch to create/locate instead of copy.
- Service accounts (like `hermes`) often have NO ssh password; `ssh svc@host` failing does not mean the password is forgotten. From root use `su - svc` (no password), or address files by absolute path.
- Never test getpass-driven scripts by piping stdin: getpass opens /dev/tty and dies on pipes (EOFError/termios) even when the script is correct — a harness artifact, not a script bug. Extract and test only the file-writer part with a dummy value in the environment, and back up any real credential file before any end-to-end test that writes to it.

## Interaction rules

- Ask the user to paste command OUTPUT back, never credentials.
- When a prior instruction of yours turns out to rest on a wrong assumption (file to copy that never existed), say so plainly and retire the wrong path instead of layering workarounds.
- Expect typos/jokes around secrets (the user may type a password in chat by mistake): still treat it as exposed and insist on rotation — the procedure must not reward pasting secrets by "just working".
- If the user gets stuck, diagnose by numbered position (panel / SSH / pasted command / typed password) and adjust one step at a time, without re-explaining the whole flow.

## Legibility on small panes (chat windows, phone, terminal)

- Assume the user cannot scroll. Deliver at most ~5 numbered lines per message, one action per line, and stop. When they ask for a page size ("5 linhas por vez"), honour it literally for the rest of the task instead of drifting back to full-length answers.
- Never wrap instructions in prose: no preamble, no recap, no "next I will". A page of 5 lines beats a well-written paragraph.
- Code goes in its own fenced block, complete and copy-pasteable, including every brace, quote and comma. A model file the user must paste (JSON, ini, env) is given whole — never as "fill in the tokens" — and the exact save keys follow it (`Ctrl+O`, `Enter`, `Ctrl+X`).
- Follow every write with a one-line verification the user can paste back (`cat ~/path/file.json`, `ls -l`), and read that output yourself. The success marker is the file's content, not "feito".
- nano is acceptable for a non-secret config file when the block is handed over whole: the failure mode above is secrets, not the editor. State the path with `~` spelled out and confirm which prompt (`laptop:~$` vs server) it runs on.

## When the user says an artifact is broken

- Believe the report and check it yourself in the same turn (`read_file`, `head -c 300`, `file`, `ls -l`). Do not re-explain what the artifact was supposed to contain and do not send them back to re-verify a file you created — that is what makes a user snap "now you believe me?".
- Verify downloads by CONTENT, never by byte count: an error page saved with `curl -o` arrives with a plausible size and a 200 status. `curl -fL` (fail on 4xx/5xx, follow redirects) plus a `head -c 200` check for `<!DOCTYPE html>` / `__next_error__` catches it before it reaches the user as a "corrupted file".
- "File of the right size" is not evidence of a correct file. Size only proves bytes were written; only the first line proves what they are.
- If a file you produced is wrong, say so in one line, rebuild it, and re-verify — no audit trail of previous attempts.
