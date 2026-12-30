#!/usr/bin/env python3
"""capture_cb.py — escuta http://localhost:8401/ e captura o ?code= do Google
numa VPS sem navegador, eliminando o copia-e-cola da URL de redirect.
Uso: rodar na VPS (bg) + usuario abre tunel `ssh -L 8401:localhost:8401 user@VPS`
e reabre o MESMO link de consentimento do yt_auth_manual.py.
Grava a rota capturada em dados/oauth_code.txt, serve pagina verde de sucesso,
sai sozinho ao receber o code ou apos 30 min. Log: dados/oauth_cb.log
Completar com: python3 yt_auth_manual.py completar "<rota do oauth_code.txt>"
(parar: pkill -f '[c]apture_cb' — colchete evita o proprio shell dar match em si)"""
import sys, time, urllib.parse
from pathlib import Path
from http.server import BaseHTTPRequestHandler, HTTPServer

BASE = Path(__file__).parent
OUT = BASE / "dados" / "oauth_code.txt"
LOG = BASE / "dados" / "oauth_cb.log"
DEADLINE = time.time() + 30 * 60

PAGE = """<!doctype html><meta charset=utf-8><title>Pronto!</title>
<div style="font-family:sans-serif;text-align:center;padding-top:20vh">
<h1 style="color:#1a7f37">\u2713 Autoriza\u00e7\u00e3o recebida</h1>
<p>Pode fechar esta aba e voltar ao chat \u2014 o agente j\u00e1 finalizou o login.</p></div>"""


class H(BaseHTTPRequestHandler):
    def do_GET(self):
        q = urllib.parse.urlparse(self.path).query
        if "code=" in q:
            OUT.write_text(self.path)
            LOG.open("a").write(f"CAPTURED {time.strftime('%H:%M:%S')} {self.path[:120]}\n")
            body = PAGE.encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            sys.exit(0)
        body = b"aguardando redirect do Google..."
        self.send_response(200)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a):
        pass


if __name__ == "__main__":
    srv = HTTPServer(("127.0.0.1", 8401), H)
    srv.timeout = 15
    LOG.open("a").write(f"LISTENING {time.strftime('%Y-%m-%d %H:%M:%S')}\n")
    while time.time() < DEADLINE:
        srv.handle_request()
        if OUT.exists():
            break
    else:
        LOG.open("a").write("TIMEOUT 30min\n")
