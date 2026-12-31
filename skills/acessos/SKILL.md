---
name: acessos
description: Use quando precisar acessar ou alterar recursos fora do projeto aberto — arquivos do desktop/home/Documentos e das pastas dos programas WorkDev (DMD, FeedOptimize, Studio Nova, etc.), o Google Drive (rclone gdrive:) e as VPS 1 e 2 por SSH (vps1, vps2, vps2w), além do Gmail (listar, buscar, ler, enviar, rotular, anexos). Acione quando o pedido mencionar desktop, Área de trabalho, Documentos, programas WorkDev/DMD/FeedOptimize, Google Drive, Drive, Gmail, e-mail, vps1, vps2, servidor, ou "arquivos que estão na minha máquina".
---

# Acessos externos do WorkDev Harness

As ferramentas ficam no MCP local `acessos` (`acessos/server.ts`, registrado em `.home/config/opencode/opencode.json`) e aparecem no chat com o prefixo `acessos_`.

## Arquivos locais (desktop, home, Documentos, programas WorkDev)

Raízes liberadas: `~` (o quê em `.home/acessos.json`, padrão `["~"]`). São bloqueados nomes ocultos (`.ssh`, `.config`, `.dsh`, `.env`, …) e chaves (`*.pem`, `*.key`, `id_rsa…`).

| Ferramenta | Para quê |
|---|---|
| `acessos_local_raizes` | Mostra as raízes liberadas e as pastas visíveis da home |
| `acessos_local_listar` | Lista um diretório (`caminho`, `limite`) |
| `acessos_local_buscar` | Busca por nome (e conteúdo com `conteudo: true`) |
| `acessos_local_ler` | Lê arquivo de texto (`caminho`, `limite`) |
| `acessos_local_gravar` | Cria/sobrescreve/anexa arquivo (`caminho`, `conteudo`, `modo`) |
| `acessos_local_mover` | Move ou copia (`origem`, `destino`, `copiar`) |
| `acessos_local_criar_pasta` | Cria pasta recursivamente |

Pastas úteis: `~/Área de trabalho` (desktop), `~/Documentos`, `~/DMD-Programas`, `~/FeedOptimize-*`, `~/DMD-*-NEW`, `~/Studio Nova`, `~/feed-bpf-main`. Não há ferramenta de apagar.

## Google Drive

Usa o remote `gdrive:` já configurado no rclone; busca por nome usa a API do Drive direto (rápida), listagem/leitura/escrita usam rclone.

| Ferramenta | Para quê |
|---|---|
| `acessos_drive_listar` | Lista `caminho` (padrão raiz) com `profundidade` (1–3) |
| `acessos_drive_buscar` | Busca por nome em todo o Drive (ou numa pasta em `caminho`) |
| `acessos_drive_ler` | Lê texto do Drive por `caminho` ou `id`; Google Docs/Sheets/Slides são exportados como texto/CSV. Se o nome tiver `/`, use o `id` mostrado por `drive_buscar` |
| `acessos_drive_gravar` | Cria/sobrescreve arquivo de texto no Drive |
| `acessos_drive_baixar` | Baixa para caminho local liberado |
| `acessos_drive_enviar` | Envia arquivo local para o Drive |
| `acessos_drive_sobre` | Quota/uso |

## VPS 1 e 2 (SSH)

Aliases do `~/.ssh/config` liberados em `.home/acessos.json` (`sshHosts`): `vps1`, `vps2` (root) e `vps2w` (usuário workdev). Comandos destrutivos são recusados.

| Ferramenta | Para quê |
|---|---|
| `acessos_vps_hosts` | Lista hosts permitidos |
| `acessos_vps_exec` | Executa comando (`host`, `comando`, `timeout_seg` até 120) |
| `acessos_vps_listar` | Lista diretório no host (`host`, `caminho`, padrão `~`) |
| `acessos_vps_ler` | Lê arquivo de texto no host |
| `acessos_vps_gravar` | Grava/anexa arquivo no host (`anexar: true`) |
| `acessos_vps_buscar` | Busca texto (rg/grep) numa pasta do host |

## Gmail (IMAP/SMTP com senha de app)

Credencial: arquivo `.home/secrets/gmail-app-password` (fora do git, permissão 600) ou variável `GMAIL_APP_PASSWORD`; conta padrão `claudiolx.nunes@gmail.com` (`GMAIL_USER`). O `start.sh` exporta a senha do arquivo.

Para gerar a senha: entre em https://myaccount.google.com/apppasswords (exige verificação em duas etapas ligada), crie uma senha de app (ex.: "WorkDev Harness") e salve o valor em `.home/secrets/gmail-app-password`:

```bash
printf '%s\n' 'SENHA_DE_APP_AQUI' > .home/secrets/gmail-app-password
chmod 600 .home/secrets/gmail-app-password
```

| Ferramenta | Para quê |
|---|---|
| `acessos_gmail_listar` | Lista mensagens recentes (`pasta` padrão INBOX, `limite`) |
| `acessos_gmail_buscar` | Busca na sintaxe do Gmail (`from:`, `has:attachment`, `after:`, `is:unread`, …) |
| `acessos_gmail_ler` | Lê mensagem pelo `uid` (corpo em texto + `anexos` com índice) |
| `acessos_gmail_enviar` | Envia e-mail (`para`, `assunto`, `corpo`, `cc`, `cco`, `anexos` locais) |
| `acessos_gmail_modificar` | `lida`, `nao_lida`, `estrela`, `sem_estrela`, `arquivar`, `lixeira` |
| `acessos_gmail_rotular` | Adiciona/remove rótulos (`adicionar`, `remover`) |
| `acessos_gmail_rotulos` | Lista rótulos/pastas |
| `acessos_gmail_salvar_anexo` | Salva anexo num caminho local liberado |

## Configuração

`.home/acessos.json` (criado com padrões na primeira execução):

```json
{
  "raizes": ["~"],
  "driveRemoto": "gdrive:",
  "sshHosts": ["vps1", "vps2", "vps2w"]
}
```

Alterar esse arquivo só é possível por fora do MCP (o próprio MCP não edita `.home`). Ferramentas do MCP não usam o sandbox Landlock (rodam direto no host, como o usuário), por isso as guardas acima.
