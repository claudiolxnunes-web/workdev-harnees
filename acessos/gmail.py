#!/usr/bin/env python3
"""Gmail via IMAP/SMTP com senha de app, usado pelo MCP local "acessos".

Recebe um JSON por argv[1]:
  {"action": "list", "folder": "INBOX", "limit": 20}
  {"action": "search", "query": "from:foo has:attachment", "limit": 20}
  {"action": "read", "uid": "123", "folder": "INBOX"}
  {"action": "send", "to": "...", "subject": "...", "body": "...", "cc": "...", "anexos": ["/abs/path"]}
  {"action": "modify", "uid": "123", "acao": "lida|nao_lida|estrela|sem_estrela|arquivar|lixeira", "folder": "INBOX"}
  {"action": "labels_add"|"labels_remove", "uid": "123", "labels": ["X"], "folder": "INBOX"}
  {"action": "labels"}
  {"action": "attachment", "uid": "123", "index": 0, "destino": "/abs/path", "folder": "INBOX"}

Imprime um único JSON: {"ok": true, ...} ou {"ok": false, "error": "..."}.
Credenciais: GMAIL_USER e GMAIL_APP_PASSWORD no ambiente.
"""
import email
import imaplib
import json
import mimetypes
import os
import re
import smtplib
import sys
from email import policy
from email.message import EmailMessage
from email.parser import BytesParser
from html.parser import HTMLParser

IMAP_HOST = os.environ.get("GMAIL_IMAP_HOST", "imap.gmail.com")
SMTP_HOST = os.environ.get("GMAIL_SMTP_HOST", "smtp.gmail.com")
USER = os.environ.get("GMAIL_USER", "")
PASSWORD = os.environ.get("GMAIL_APP_PASSWORD", "")


def out(obj):
    print(json.dumps(obj, ensure_ascii=False, default=str))
    sys.exit(0)


def fail(msg):
    out({"ok": False, "error": str(msg)})


def imap_quote(value):
    return '"' + str(value).replace("\\", "\\\\").replace('"', '\\"') + '"'


def connect():
    if not USER or not PASSWORD:
        fail("Gmail não configurado: defina GMAIL_USER e GMAIL_APP_PASSWORD (senha de app).")
    try:
        c = imaplib.IMAP4_SSL(IMAP_HOST, 993, timeout=25)
        c.login(USER, PASSWORD)
        return c
    except Exception as e:
        fail(f"falha ao conectar no Gmail (IMAP): {e}")


def select_folder(conn, folder, readonly=True):
    name = str(folder or "INBOX")
    typ, data = conn.select(imap_quote(name), readonly=readonly)
    if typ != "OK":
        fail(f"pasta não encontrada: {name} ({data})")
    return name


def header_summary(conn, uids, limit):
    items = []
    uids = [u.decode() if isinstance(u, bytes) else str(u) for u in uids if u]
    for uid in uids[-limit:][::-1]:
        typ, data = conn.uid("FETCH", uid, "(FLAGS BODY.PEEK[HEADER.FIELDS (FROM TO SUBJECT DATE)])")
        if typ != "OK":
            continue
        meta = b""
        raw = b""
        for part in data:
            if isinstance(part, tuple):
                meta += part[0]
                raw += part[1]
            elif isinstance(part, bytes):
                meta += part
        flags_match = re.search(rb"FLAGS \(([^)]*)\)", meta)
        flags = flags_match.group(1).decode("utf-8", "replace") if flags_match else ""
        msg = BytesParser(policy=policy.default).parsebytes(raw)
        items.append(
            {
                "uid": uid,
                "de": str(msg.get("From", "")),
                "para": str(msg.get("To", "")),
                "assunto": str(msg.get("Subject", "")),
                "data": str(msg.get("Date", "")),
                "flags": flags,
            }
        )
    return items


class TextExtractor(HTMLParser):
    def __init__(self):
        super().__init__()
        self.parts = []
        self.skip = 0

    def handle_starttag(self, tag, attrs):
        if tag in ("script", "style"):
            self.skip += 1
        elif tag in ("br", "p", "div", "tr", "li"):
            self.parts.append("\n")

    def handle_endtag(self, tag):
        if tag in ("script", "style") and self.skip:
            self.skip -= 1

    def handle_data(self, data):
        if not self.skip:
            self.parts.append(data)

    def text(self):
        return re.sub(r"\n{3,}", "\n\n", "".join(self.parts)).strip()


def part_text(part):
    try:
        return part.get_content()
    except Exception:
        payload = part.get_payload(decode=True) or b""
        charset = part.get_content_charset() or "utf-8"
        try:
            return payload.decode(charset, "replace")
        except Exception:
            return payload.decode("utf-8", "replace")


def parse_message(raw):
    msg = BytesParser(policy=policy.default).parsebytes(raw)
    plain, html, attachments = [], [], []
    attachments_objects = []
    if msg.is_multipart():
        for part in msg.walk():
            if part.is_multipart():
                continue
            disp = part.get_content_disposition()
            filename = part.get_filename()
            if disp == "attachment" or filename:
                attachments.append(
                    {
                        "indice": len(attachments_objects),
                        "nome": filename or "anexo",
                        "tipo": part.get_content_type(),
                        "bytes": len(part.get_payload(decode=True) or b""),
                    }
                )
                attachments_objects.append(part)
                continue
            ctype = part.get_content_type()
            if ctype == "text/plain":
                plain.append(part_text(part))
            elif ctype == "text/html":
                html.append(part_text(part))
    else:
        ctype = msg.get_content_type()
        if ctype == "text/html":
            html.append(part_text(msg))
        else:
            plain.append(part_text(msg))
    body = "\n".join(p.strip() for p in plain if p and p.strip())
    if not body and html:
        text = "\n".join(html)
        parser = TextExtractor()
        parser.feed(text)
        body = parser.text()
    return msg, body, attachments, attachments_objects


def action_list(payload):
    conn = connect()
    folder = select_folder(conn, payload.get("folder", "INBOX"), readonly=True)
    limit = max(1, min(100, int(payload.get("limit") or 20)))
    typ, data = conn.uid("SEARCH", None, "ALL")
    if typ != "OK":
        fail(f"falha ao listar: {data}")
    uids = (data[0] or b"").split()
    items = header_summary(conn, uids, limit)
    out({"ok": True, "pasta": folder, "total": len(uids), "itens": items})


def action_search(payload):
    query = str(payload.get("query") or "").strip()
    if not query:
        fail("consulta vazia")
    conn = connect()
    folder = select_folder(conn, payload.get("folder", "[Gmail]/All Mail"), readonly=True)
    limit = max(1, min(100, int(payload.get("limit") or 20)))
    typ, data = conn.uid("SEARCH", None, "X-GM-RAW", imap_quote(query))
    if typ != "OK":
        fail(f"busca falhou: {data}")
    uids = (data[0] or b"").split()
    items = header_summary(conn, uids, limit)
    out({"ok": True, "consulta": query, "pasta": folder, "total": len(uids), "itens": items})


def fetch_message(conn, payload):
    uid = str(payload.get("uid") or "").strip()
    if not uid:
        fail("uid vazio")
    select_folder(conn, payload.get("folder", "INBOX"), readonly=True)
    typ, data = conn.uid("FETCH", uid, "(RFC822)")
    if typ != "OK":
        fail(f"falha ao buscar mensagem {uid}: {data}")
    raw = None
    for part in data:
        if isinstance(part, tuple):
            raw = part[1]
            break
    if raw is None:
        fail(f"mensagem não encontrada: uid {uid}")
    return raw


def action_read(payload):
    conn = connect()
    raw = fetch_message(conn, payload)
    msg, body, attachments, _ = parse_message(raw)
    out(
        {
            "ok": True,
            "uid": str(payload.get("uid")),
            "de": str(msg.get("From", "")),
            "para": str(msg.get("To", "")),
            "cc": str(msg.get("Cc", "")),
            "assunto": str(msg.get("Subject", "")),
            "data": str(msg.get("Date", "")),
            "mensagem_id": str(msg.get("Message-ID", "")),
            "corpo": body,
            "anexos": attachments,
        }
    )


def action_send(payload):
    to = payload.get("to")
    subject = str(payload.get("subject") or "").strip()
    body = str(payload.get("body") or "")
    recipients = [to] if isinstance(to, str) else list(to or [])
    recipients = [r.strip() for r in recipients if str(r).strip()]
    if not recipients:
        fail("destinatário vazio ('to')")
    msg = EmailMessage()
    msg["From"] = USER
    msg["To"] = ", ".join(recipients)
    if payload.get("cc"):
        msg["Cc"] = payload["cc"]
    if payload.get("bcc"):
        msg["Bcc"] = payload["bcc"]
    msg["Subject"] = subject
    msg.set_content(body)
    for path in payload.get("anexos") or []:
        p = str(path)
        if not os.path.isfile(p):
            fail(f"anexo não existe: {p}")
        ctype, encoding = mimetypes.guess_type(p)
        if ctype is None or encoding is not None:
            ctype = "application/octet-stream"
        maintype, subtype = ctype.split("/", 1)
        with open(p, "rb") as fh:
            msg.add_attachment(fh.read(), maintype=maintype, subtype=subtype, filename=os.path.basename(p))
    try:
        smtp = smtplib.SMTP_SSL(SMTP_HOST, 465, timeout=30)
        smtp.login(USER, PASSWORD)
        smtp.send_message(msg)
        smtp.quit()
    except Exception as e:
        fail(f"falha ao enviar: {e}")
    out({"ok": True, "enviado": True, "para": recipients, "assunto": subject})


def action_modify(payload):
    uid = str(payload.get("uid") or "").strip()
    acao = str(payload.get("acao") or "").strip().lower()
    if not uid or not acao:
        fail("informe uid e acao")
    conn = connect()
    select_folder(conn, payload.get("folder", "INBOX"), readonly=False)
    commands = {
        "lida": ("+FLAGS.SILENT", r"(\Seen)"),
        "nao_lida": ("-FLAGS.SILENT", r"(\Seen)"),
        "estrela": ("+FLAGS.SILENT", r"(\Flagged)"),
        "sem_estrela": ("-FLAGS.SILENT", r"(\Flagged)"),
        "arquivar": ("-X-GM-LABELS", imap_quote(r"\Inbox")),
        "lixeira": ("+X-GM-LABELS", imap_quote(r"\Trash")),
    }
    if acao not in commands:
        fail(f"ação inválida: {acao} (use lida, nao_lida, estrela, sem_estrela, arquivar ou lixeira)")
    op, value = commands[acao]
    typ, data = conn.uid("STORE", uid, op, value)
    if typ != "OK":
        fail(f"falha ao modificar {uid}: {data}")
    out({"ok": True, "uid": uid, "acao": acao})


def action_labels(payload):
    conn = connect()
    uid = str(payload.get("uid") or "").strip()
    labels = payload.get("labels") or []
    if isinstance(labels, str):
        labels = [labels]
    labels = [str(l) for l in labels if str(l).strip()]
    if not uid or not labels:
        fail("informe uid e labels")
    op = "+X-GM-LABELS" if payload.get("action") == "labels_add" else "-X-GM-LABELS"
    conn2 = connect()
    select_folder(conn2, payload.get("folder", "INBOX"), readonly=False)
    joined = "(" + " ".join(imap_quote(l) for l in labels) + ")"
    typ, data = conn2.uid("STORE", uid, op, joined)
    if typ != "OK":
        fail(f"falha ao alterar rótulos: {data}")
    out({"ok": True, "uid": uid, "op": op, "labels": labels})


def action_labels_list():
    conn = connect()
    typ, data = conn.list()
    if typ != "OK":
        fail(f"falha ao listar rótulos: {data}")
    folders = []
    for row in data or []:
        if isinstance(row, bytes):
            row = row.decode("utf-8", "replace")
        folders.append(row)
    out({"ok": True, "pasta": "rótulos/pastas do Gmail", "rotulos": folders})


def action_attachment(payload):
    uid = str(payload.get("uid") or "").strip()
    index = int(payload.get("index") or 0)
    destino = str(payload.get("destino") or "").strip()
    if not uid or not destino:
        fail("informe uid e destino")
    conn = connect()
    raw = fetch_message(conn, payload)
    _, _, _, objects = parse_message(raw)
    if index < 0 or index >= len(objects):
        fail(f"índice de anexo inválido: {index} (a mensagem tem {len(objects)} anexos)")
    part = objects[index]
    data = part.get_payload(decode=True) or b""
    if os.path.exists(destino):
        fail(f"destino já existe: {destino}")
    os.makedirs(os.path.dirname(destino) or ".", exist_ok=True)
    with open(destino, "wb") as fh:
        fh.write(data)
    out({"ok": True, "uid": uid, "index": index, "destino": destino, "bytes": len(data)})


def main():
    action = ""
    payload = {}
    try:
        payload = json.loads(sys.argv[1]) if len(sys.argv) > 1 else {}
    except Exception as e:
        fail(f"argumento inválido: {e}")
    action = str(payload.get("action") or "")
    if action == "list":
        action_list(payload)
    elif action == "search":
        action_search(payload)
    elif action == "read":
        action_read(payload)
    elif action == "send":
        action_send(payload)
    elif action == "modify":
        action_modify(payload)
    elif action in ("labels_add", "labels_remove"):
        action_labels(payload)
    elif action == "labels":
        action_labels_list()
    elif action == "attachment":
        action_attachment(payload)
    else:
        fail(f"ação desconhecida: {action}")


if __name__ == "__main__":
    main()
