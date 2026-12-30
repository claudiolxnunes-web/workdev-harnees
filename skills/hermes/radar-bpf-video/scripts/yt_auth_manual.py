#!/usr/bin/env python3
"""yt_auth_manual.py — autoriza YouTube OAuth numa VPS sem navegador, em 2 passos.

Instância do projeto em ~/canal-bpf (ajuste PORTA/caminhos/scopes p/ outro projeto;
usa ./dados para o estado PKCE — rode de dentro da pasta do projeto).

1) python3 yt_auth_manual.py link
   → gera o link de consentimento (Google); o USUÁRIO abre no computador dele e loga
     na conta Google dele (nunca passar senha pelo agente).
   → o browser vai mostrar "site não pôde carregar" (localhost da VPS) — IGNORAR;
     copiar a URL INTEGRA da barra de endereço (tem ?code=...) e colar no chat.

2) python3 yt_auth_manual.py completar "<colada>"
   → troca o code por token (PKCE), salva em ~/.config/canal-bpf/tokens.json
     no formato do publicar.py e confere se o canal existe.

Validação: passo 'link' comprovado (URL com redirect_uri + state/code_verifier salvos);
a troca de token em 'completar' segue a API padrão do google-auth-oauthlib mas ainda
não validada com um code real.
"""
import json, sys, urllib.parse
from pathlib import Path

SCOPES = ["https://www.googleapis.com/auth/youtube.upload",
          "https://www.googleapis.com/auth/youtube.readonly"]
PORT = 8401
REDIRECT = f"http://localhost:{PORT}/"
PKCE = Path(__file__).parent / "dados" / "oauth_pkce.json"
TOKENS_F = Path.home() / ".config" / "canal-bpf" / "tokens.json"

def _client_cfg():
    cands = sorted(Path.home().glob("Downloads/client_secret_*.json"))
    if not cands:
        sys.exit("ERRO: client_secret do Google não encontrado em ~/Downloads")
    return json.loads(cands[0].read_text())["installed"]

def _flow():
    from google_auth_oauthlib.flow import Flow
    cfg = {"installed": _client_cfg()}
    # Flow aceita redirect explícito; porta loopback arbitrária é válida p/ installed
    return Flow.from_client_config(cfg, scopes=SCOPES, redirect_uri=REDIRECT)

def link():
    f = _flow()
    uri, state = f.authorization_url(access_type="offline",
                                     include_granted_scopes="true", prompt="consent")
    PKCE.parent.mkdir(parents=True, exist_ok=True)
    PKCE.write_text(json.dumps({"state": state,
                                "code_verifier": f.code_verifier}, indent=1))
    PKCE.chmod(0o600)
    print(uri)

def completar(cusada):
    d = json.loads(PKCE.read_text())
    q = urllib.parse.parse_qs(urllib.parse.urlparse(cusada).query)
    code = q.get("code", [""])[0]
    state = q.get("state", [""])[0]
    if not code:
        sys.exit("ERRO: a URL colada não contém ?code= — copie a linha de endereço TODA")
    if state != d["state"]:
        sys.exit("ERRO: state não confere — rode 'link' de novo (o anterior expirou)")
    f = _flow()
    f.code_verifier = d["code_verifier"]
    f.fetch_token(code=code)
    tok = f.to_json()
    TOKENS_F.parent.mkdir(parents=True, exist_ok=True)
    t = json.loads(TOKENS_F.read_text()) if TOKENS_F.exists() else {}
    t["youtube"] = {"token": tok}
    TOKENS_F.write_text(json.dumps(t, indent=1))
    TOKENS_F.chmod(0o600)
    PKCE.unlink(missing_ok=True)
    print("token salvo ✓")
    # confere canal
    from google.oauth2.credentials import Credentials
    from googleapiclient.discovery import build
    creds = Credentials.from_authorized_user_info(json.loads(tok), SCOPES)
    svc = build("youtube", "v3", credentials=creds)
    r = svc.channels().list(mine=True, part="id,title").execute()
    items = r.get("items", [])
    if not items:
        print("AUTORIZADO, mas a conta ainda NÃO tem canal — crie em youtube.com (30s) e rode de novo.")
    else:
        print(f"Canal: {items[0]['title']} ✓")

if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    if cmd == "link":
        link()
    elif cmd == "completar":
        if len(sys.argv) < 3:
            sys.exit("uso: yt_auth_manual.py completar \"<URL colada>\"")
        completar(sys.argv[2])
    else:
        sys.exit(__doc__)
