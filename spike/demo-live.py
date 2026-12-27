#!/usr/bin/env python3
import base64
import json
import sys
import time
import urllib.request

BASE = "http://127.0.0.1:4096"
AUTH = "Basic " + base64.b64encode(b"opencode:devpass").decode()
DIR = "/home/claudio-luiz-xavier-nunes/.dsh/bot/workspace/harness/playground"
PROMPT = (
    "No demo-site (playground/demo-site), troque o subtítulo (o <p> do header) "
    "para 'Feito ao vivo pelo WorkDev Harness' e adicione um rodapé com o texto "
    "'WorkDev Harness · demo'. Use o fluxo completo de orquestração "
    "(planejador, executores e revisor) e responda em português."
)


def req(method, path, body=None, timeout=30):
    data = json.dumps(body).encode() if body is not None else None
    r = urllib.request.Request(BASE + path, data=data, method=method)
    r.add_header("Authorization", AUTH)
    if data is not None:
        r.add_header("Content-Type", "application/json")
    with urllib.request.urlopen(r, timeout=timeout) as resp:
        raw = resp.read().decode()
        return json.loads(raw) if raw.strip() else None


def q(path):
    sep = "&" if "?" in path else "?"
    return path + sep + "directory=" + DIR


def main():
    created = req("POST", q("/api/session"), {
        "title": "Demo ao vivo",
        "agent": "orquestrador",
        "model": {"providerID": "deepseek", "id": "deepseek-flash"},
        "location": {"directory": DIR},
    })
    root = created["data"]["id"]
    print("root:", root, flush=True)
    req("POST", q(f"/api/session/{root}/prompt"), {"text": PROMPT})

    approved = set()
    idle_streak = 0
    last_text = ""
    for t in range(0, 75):
        time.sleep(2)
        all_s = req("GET", q("/api/session?limit=40"))["data"]
        all_s = all_s if isinstance(all_s, list) else all_s.get("sessions", [])
        ids = {root}
        changed = True
        while changed:
            changed = False
            for s in all_s:
                if s.get("parentID") in ids and s["id"] not in ids:
                    ids.add(s["id"])
                    changed = True
        tree = [s for s in all_s if s["id"] in ids]
        active = req("GET", q("/api/session/active"))["data"]
        running = [i for i in ids if active.get(i, {}).get("type") == "running"]

        for sid in ids:
            try:
                perms = req("GET", q(f"/api/session/{sid}/permission"))["data"]
            except Exception:
                perms = []
            for p in perms or []:
                pid = p.get("id")
                if pid in approved:
                    continue
                approved.add(pid)
                action = p.get("action")
                res = " ".join(p.get("resources") or [])[:120]
                print(f"t={t} APROVANDO [{action}] {res}", flush=True)
                try:
                    req("POST", q(f"/api/session/{sid}/permission/{pid}/reply"), {"decision": "once"})
                except Exception as e:
                    print("erro approve:", e, flush=True)

        msgs = req("GET", q(f"/api/session/{root}/message?limit=200&order=asc"))["data"]
        msgs = msgs if isinstance(msgs, list) else msgs.get("messages", [])
        texts = []
        for m in msgs:
            if m.get("type") != "assistant":
                continue
            c = m.get("content") or []
            txt = "".join(x.get("text", "") for x in c if isinstance(x, dict) and x.get("type") == "text")
            if txt.strip():
                texts.append(txt.strip())
        if texts and texts[-1] != last_text:
            last_text = texts[-1]
            print(f"t={t} ROOT_TEXTO: {last_text[:260]}", flush=True)

        agents = ", ".join(
            f"{(s.get('agent') or '?')}={(s.get('title') or '')[:22]}"
            for s in tree if s["id"] != root
        )
        print(f"t={t} ativos={len(running)} sessões={len(tree)} [{agents}]", flush=True)
        if running:
            idle_streak = 0
        else:
            idle_streak += 1
            if idle_streak >= 3:
                break

    print("--- fim ---", flush=True)
    all_s = req("GET", q("/api/session?limit=40"))["data"]
    all_s = all_s if isinstance(all_s, list) else all_s.get("sessions", [])
    ids = {root}
    changed = True
    while changed:
        changed = False
        for s in all_s:
            if s.get("parentID") in ids and s["id"] not in ids:
                ids.add(s["id"])
                changed = True
    for s in all_s:
        if s["id"] in ids:
            print("SESSAO:", s["id"], "parent=", s.get("parentID"), s.get("agent"), "|", s.get("title"), "|", s.get("outcome"), flush=True)
    print("APROVACOES:", len(approved), flush=True)


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print("ERRO:", e, file=sys.stderr, flush=True)
        raise
