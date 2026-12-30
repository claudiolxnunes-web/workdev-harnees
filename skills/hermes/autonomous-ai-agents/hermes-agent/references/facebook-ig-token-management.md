# Facebook/Instagram Page Token Management for Hermes

## Generating a long‑lived page token
1. Open **https://developers.facebook.com/tools/explorer/**
2. Select the app **Radar BPF** (id 1926907511996251, modo dev)
3. Click **Get Access Token** and authorize **pages_read_engagement** and **pages_manage_posts**
4. The token shown is already **long‑lived** (60 dias a partir de hoje)
5. Copy the token value.

## Saving the token
```bash
nano /home/hermes/canal-bpf/dados/meta_app.json
```
Replace line 15 (`"token_pagina": "..."`) with the copied value.
Save (**Ctrl+O** → Enter) and exit (**Ctrl+X**).

```bash
chmod 600 /home/hermes/canal-bpf/dados/meta_app.json
```

## Testing the publish
```bash
TOKEN=$(python3 -c "import json; print(json.load(open('/home/hermes/canal-bpf/dados/meta_app.json'))['token_pagina'])")
curl -X POST "https://graph.facebook.com/v20.0/1307889212417442/feed?message=Teste%20Radar%20BPF&access_token=$TOKEN"
```

## Pitfalls
- **Error 200** – token missing `pages_read_engagement` / `pages_manage_posts`; re‑authorize those scopes.
- **Error 190** – token expired; generate a new long‑lived token.
- **Permission denied /root** – run the curl command from a non‑root shell or use the python3 wrapper shown above.
- Never store short‑lived user tokens for page publishing; always use the page token.