/**
 * WorkDev Harness — MCP local "acessos".
 *
 * Dá aos agentes do Harness acesso a recursos fora da pasta do projeto aberto:
 *   - arquivos do home/Desktop/Documentos e das pastas dos programas WorkDev
 *     (DMD, FeedOptimize, Studio, etc.) para listar, buscar, ler, editar, gravar e salvar;
 *   - Google Drive via rclone (remote `gdrive:` já configurado na máquina);
 *   - VPS 1 e 2 via SSH (aliases do ~/.ssh/config: vps1, vps2, vps2w).
 *
 * Segurança:
 *   - só trabalha dentro das raízes liberadas (`raizes` em .home/acessos.json, padrão: "~");
 *   - bloqueia nomes ocultos (dotfiles/dotdirs: .ssh, .config, .dsh, .home, .env, …)
 *     e arquivos de chave (*.pem, *.key, id_rsa, …);
 *   - SSH só em hosts da lista `sshHosts` e bloqueia comandos catastróficos;
 *   - não apaga arquivos (não há ferramenta de remoção).
 *
 * O engine prefixa as ferramentas com o nome do servidor:
 *   acessos_local_listar, acessos_local_ler, acessos_drive_listar, acessos_vps_exec, …
 */
import { spawn } from "node:child_process"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  openSync,
  readSync,
  closeSync,
} from "node:fs"
import { userInfo } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"

const HARNESS_HOME = process.env.WORKDEV_HARNESS_HOME || resolve(import.meta.dir, "..")
const REAL_HOME =
  process.env.ACESSOS_HOME ||
  (() => {
    try {
      return userInfo().homedir
    } catch {
      return process.env.HOME || "/home/claudio-luiz-xavier-nunes"
    }
  })()
const CONFIG_FILE = join(HARNESS_HOME, ".home", "acessos.json")
const TMP_DIR = join(HARNESS_HOME, ".home", "tmp")
const RCLONE = existsSync("/usr/bin/rclone") ? "/usr/bin/rclone" : "rclone"
const SSH = existsSync("/usr/bin/ssh") ? "/usr/bin/ssh" : "ssh"

const MAX_READ = 500_000
const DEFAULT_READ = 100_000
const MAX_WRITE = 5_000_000
const MAX_OUT = 200_000
const SEARCH_TIME_MS = 8_000
const SEARCH_MAX_FILES = 20_000

type AcessosConfig = {
  raizes: string[]
  driveRemoto: string
  sshHosts: string[]
}

const DEFAULT_CONFIG: AcessosConfig = {
  raizes: ["~"],
  driveRemoto: "gdrive:",
  sshHosts: ["vps1", "vps2", "vps2w"],
}

function loadConfig(): AcessosConfig {
  try {
    const raw = JSON.parse(readFileSync(CONFIG_FILE, "utf8")) as Partial<AcessosConfig>
    return {
      raizes: Array.isArray(raw.raizes) && raw.raizes.length ? raw.raizes.map(String) : DEFAULT_CONFIG.raizes,
      driveRemoto: typeof raw.driveRemoto === "string" && raw.driveRemoto ? raw.driveRemoto : DEFAULT_CONFIG.driveRemoto,
      sshHosts: Array.isArray(raw.sshHosts) && raw.sshHosts.length ? raw.sshHosts.map(String) : DEFAULT_CONFIG.sshHosts,
    }
  } catch {
    return DEFAULT_CONFIG
  }
}

function ensureConfigFile() {
  if (existsSync(CONFIG_FILE)) return
  try {
    mkdirSync(dirname(CONFIG_FILE), { recursive: true })
    writeFileSync(CONFIG_FILE, `${JSON.stringify(DEFAULT_CONFIG, null, 2)}\n`)
  } catch {
    // sem config é usado o padrão em memória
  }
}

function expand(p: string): string {
  const value = String(p ?? "").trim()
  if (value === "~") return REAL_HOME
  if (value.startsWith("~/")) return join(REAL_HOME, value.slice(2))
  return value
}

function realish(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    const parent = dirname(p)
    if (parent === p) return p
    return join(realish(parent), basename(p))
  }
}

function denySegment(seg: string) {
  if (!seg) return
  if (seg.startsWith(".")) throw new Error(`caminho protegido (oculto): ${seg}`)
  if (/^(id_rsa|id_ed25519|id_ecdsa|id_dsa)/i.test(seg)) throw new Error(`arquivo de chave protegido: ${seg}`)
  if (/\.(pem|key|p12|pfx)$/i.test(seg)) throw new Error(`arquivo de chave protegido: ${seg}`)
  if (/^engine-password$|^preview-token$/i.test(seg)) throw new Error(`segredo protegido: ${seg}`)
}

/** Resolve um caminho local e garante que ele está dentro de uma raiz liberada. */
function resolveLocal(raw: string, mustExist = false): string {
  if (!raw || !String(raw).trim()) throw new Error("caminho vazio")
  const abs = resolve(REAL_HOME, expand(String(raw)))
  const realAbs = realish(abs)
  const cfg = loadConfig()
  let inside: string | null = null
  for (const root of cfg.raizes) {
    const rootAbs = realish(resolve(REAL_HOME, expand(root)))
    if (realAbs === rootAbs || realAbs.startsWith(rootAbs + sep)) {
      inside = rootAbs
      break
    }
  }
  if (!inside) throw new Error(`caminho fora das raízes liberadas (${cfg.raizes.join(", ")}): ${raw}`)
  const rel = relative(inside, realAbs)
  for (const seg of rel.split(sep).filter(Boolean)) denySegment(seg)
  if (mustExist && !existsSync(realAbs)) throw new Error(`não existe: ${realAbs}`)
  return realAbs
}

function displayPath(abs: string): string {
  if (abs === REAL_HOME) return "~"
  if (abs.startsWith(REAL_HOME + sep)) return `~/${relative(REAL_HOME, abs)}`
  return abs
}

function fmtSize(bytes: number): string {
  if (!Number.isFinite(bytes)) return "?"
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function hostEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: REAL_HOME }
  try {
    env.USER = userInfo().username
  } catch {
    // mantém USER atual
  }
  const rcloneCfg = join(REAL_HOME, ".config", "rclone", "rclone.conf")
  if (existsSync(rcloneCfg)) env.RCLONE_CONFIG = rcloneCfg
  return env
}

type RunResult = { code: number | null; stdout: string; stderr: string; truncated: boolean; timedOut: boolean }

function run(
  bin: string,
  args: string[],
  opts: { input?: string; timeoutMs?: number; maxOut?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<RunResult> {
  const timeoutMs = opts.timeoutMs ?? 30_000
  const maxOut = opts.maxOut ?? MAX_OUT
  return new Promise((resolvePromise) => {
    let child
    try {
      child = spawn(bin, args, { env: opts.env ?? hostEnv(), stdio: ["pipe", "pipe", "pipe"] })
    } catch (e) {
      resolvePromise({ code: null, stdout: "", stderr: e instanceof Error ? e.message : String(e), truncated: false, timedOut: false })
      return
    }
    const out: Buffer[] = []
    const err: Buffer[] = []
    let outLen = 0
    let errLen = 0
    let truncated = false
    let timedOut = false
    let settled = false
    const finish = (code: number | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise({
        code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        truncated,
        timedOut,
      })
    }
    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill("SIGKILL")
      } catch {
        // nada
      }
      finish(null)
    }, timeoutMs)
    child.stdout.on("data", (chunk: Buffer) => {
      if (outLen >= maxOut) {
        truncated = true
        return
      }
      const remaining = maxOut - outLen
      if (chunk.length > remaining) {
        out.push(chunk.subarray(0, remaining))
        outLen += remaining
        truncated = true
      } else {
        out.push(chunk)
        outLen += chunk.length
      }
    })
    child.stderr.on("data", (chunk: Buffer) => {
      if (errLen >= 20_000) return
      const remaining = 20_000 - errLen
      err.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk)
      errLen += Math.min(chunk.length, remaining)
    })
    child.on("error", (e) => {
      err.push(Buffer.from(String(e)))
      finish(null)
    })
    child.on("close", (code) => finish(code))
    if (opts.input !== undefined) {
      try {
        child.stdin.write(opts.input)
        child.stdin.end()
      } catch {
        // processo encerrou antes
      }
    } else {
      try {
        child.stdin.end()
      } catch {
        // nada
      }
    }
  })
}

function shq(value: string): string {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

function remotePath(p: string): string {
  const value = String(p ?? "").trim()
  if (value === "~") return `"$HOME"`
  if (value.startsWith("~/")) return `"$HOME"/${shq(value.slice(2))}`
  if (value.startsWith("$HOME/")) return `"$HOME"/${shq(value.slice(6))}`
  return shq(value)
}

function readText(abs: string, limitRaw?: unknown): string {
  const limit = Math.min(MAX_READ, Math.max(1, Number(limitRaw) || DEFAULT_READ))
  const st = statSync(abs)
  if (!st.isFile()) throw new Error(`não é um arquivo: ${abs}`)
  const fd = openSync(abs, "r")
  try {
    const buf = Buffer.alloc(Math.min(limit, st.size))
    const n = readSync(fd, buf, 0, buf.length, 0)
    const slice = buf.subarray(0, n)
    if (slice.includes(0)) throw new Error(`arquivo binário não pode ser lido como texto (${fmtSize(st.size)}): ${displayPath(abs)}`)
    const text = slice.toString("utf8")
    const suffix = st.size > n ? `\n\n[truncado: mostrados ${n} de ${st.size} bytes; use "limite" para ler mais]` : ""
    return `${text}${suffix}`
  } finally {
    closeSync(fd)
  }
}

function walkSearch(
  startAbs: string,
  query: string,
  content: boolean,
  limit: number,
): string[] {
  const q = query.toLowerCase()
  const hits: string[] = []
  const started = Date.now()
  let visited = 0
  let contentChecked = 0
  const skipDirs = new Set(["node_modules", "GoogleDrive", "venv", "__pycache__", "dist", "build", ".git"])
  const stack: string[] = [startAbs]
  while (stack.length > 0 && hits.length < limit) {
    if (Date.now() - started > SEARCH_TIME_MS || visited > SEARCH_MAX_FILES) break
    const dir = stack.pop() as string
    let entries: import("node:fs").Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (hits.length >= limit) break
      if (Date.now() - started > SEARCH_TIME_MS) break
      const name = entry.name
      if (name.startsWith(".")) continue
      const abs = join(dir, name)
      let st: import("node:fs").Stats
      try {
        st = statSync(abs)
      } catch {
        continue
      }
      visited++
      if (st.isDirectory()) {
        if (!skipDirs.has(name)) stack.push(abs)
        continue
      }
      if (!st.isFile()) continue
      const inName = name.toLowerCase().includes(q)
      let inContent = false
      if (!inName && content && st.size <= 2_000_000 && contentChecked < 400) {
        contentChecked++
        try {
          const buf = readFileSync(abs)
          if (!buf.includes(0)) inContent = buf.toString("utf8").toLowerCase().includes(q)
        } catch {
          // arquivo ilegível: ignora
        }
      }
      if (inName || inContent) hits.push(`${abs}${inContent && !inName ? " (conteúdo)" : ""}`)
    }
  }
  return hits
}

// ---------- Google Drive (rclone) ----------

function driveRemote(): string {
  const cfg = loadConfig()
  const remote = cfg.driveRemoto.trim()
  if (!remote.endsWith(":")) throw new Error(`driveRemoto inválido em ${CONFIG_FILE}: ${remote}`)
  return remote
}

function driveRef(raw: string): string {
  const rel = String(raw ?? "").replace(/^\/+/, "").trim()
  if (rel.split("/").some((s) => s === "..")) throw new Error("caminho do Drive inválido (..)")
  if (rel && rel.split("/").some((s) => s.startsWith("."))) throw new Error("caminho do Drive oculto não é permitido")
  return `${driveRemote()}${rel}`
}

async function drive(args: string[], timeoutMs = 30_000): Promise<RunResult> {
  return run(RCLONE, args, { env: hostEnv(), timeoutMs, maxOut: MAX_OUT })
}

// ---------- Google Drive (API direta para busca rápida) ----------

type RcloneGdriveCreds = { clientId: string; clientSecret: string; token: { access_token?: string; refresh_token?: string; expiry?: string } }
let driveTokenCache: { token: string; expiresAt: number } | null = null

function parseIniSections(text: string): Map<string, Map<string, string>> {
  const sections = new Map<string, Map<string, string>>()
  let current: Map<string, string> | null = null
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith(";") || line.startsWith("#")) continue
    const header = line.match(/^\[([^\]]+)\]$/)
    if (header) {
      current = new Map()
      sections.set(header[1].trim(), current)
      continue
    }
    if (!current) continue
    const eq = line.indexOf("=")
    if (eq === -1) continue
    current.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim())
  }
  return sections
}

function gdriveCreds(): RcloneGdriveCreds | null {
  const remote = driveRemote()
  const name = remote.slice(0, remote.indexOf(":")) || "gdrive"
  let text: string
  try {
    text = readFileSync(join(REAL_HOME, ".config", "rclone", "rclone.conf"), "utf8")
  } catch {
    return null
  }
  const section = parseIniSections(text).get(name)
  if (!section) return null
  const clientId = section.get("client_id") || ""
  const clientSecret = section.get("client_secret") || ""
  const tokenRaw = section.get("token") || ""
  if (!tokenRaw) return null
  try {
    const token = JSON.parse(tokenRaw) as { access_token?: string; refresh_token?: string; expiry?: string }
    if (!token.refresh_token && !token.access_token) return null
    return { clientId, clientSecret, token }
  } catch {
    return null
  }
}

async function driveAccessToken(): Promise<{ token: string } | null> {
  const creds = gdriveCreds()
  if (!creds) return null
  if (driveTokenCache && driveTokenCache.expiresAt > Date.now() + 60_000) return { token: driveTokenCache.token }
  const accessToken = creds.token.access_token || ""
  const expiry = creds.token.expiry ? Date.parse(creds.token.expiry) : 0
  if (accessToken && expiry > Date.now() + 60_000) {
    driveTokenCache = { token: accessToken, expiresAt: expiry }
    return { token: accessToken }
  }
  if (!creds.token.refresh_token) {
    if (accessToken) return { token: accessToken }
    return null
  }
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: creds.token.refresh_token,
    ...(creds.clientId ? { client_id: creds.clientId } : {}),
    ...(creds.clientSecret ? { client_secret: creds.clientSecret } : {}),
  })
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
    signal: AbortSignal.timeout(15_000),
  })
  const data = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string; error_description?: string }
  if (!res.ok || !data.access_token) {
    throw new Error(`não foi possível renovar o token do Google Drive (${data.error || res.status}): ${data.error_description || ""}`)
  }
  driveTokenCache = { token: data.access_token, expiresAt: Date.now() + (data.expires_in ? data.expires_in * 1000 : 3_600_000) }
  return { token: data.access_token }
}

function gq(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")
}

type GFile = { id: string; name?: string; mimeType?: string; size?: string; modifiedTime?: string; parents?: string[] }

async function gdriveGet(url: string, token: string): Promise<unknown> {
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    signal: AbortSignal.timeout(20_000),
  })
  const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } }
  if (!res.ok) throw new Error(`Drive API falhou (${res.status}): ${body.error?.message || ""}`)
  return body
}

async function gdriveFolderId(path: string, token: string): Promise<string> {
  const segments = path.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean)
  let parent = "root"
  for (const seg of segments) {
    const q = `name = '${gq(seg)}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false and '${parent}' in parents`
    const url = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=5&supportsAllDrives=true&includeItemsFromAllDrives=true`
    const data = (await gdriveGet(url, token)) as { files?: { id: string; name?: string }[] }
    if (!data.files || data.files.length === 0) throw new Error(`pasta não encontrada no Drive: ${path}`)
    parent = data.files[0].id
  }
  return parent
}

async function gdrivePaths(ids: string[], token: string): Promise<Map<string, string>> {
  const metaCache = new Map<string, { name: string; parent?: string }>()
  const out = new Map<string, string>()
  const metaOf = async (id: string): Promise<{ name: string; parent?: string }> => {
    const cached = metaCache.get(id)
    if (cached) return cached
    const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}?fields=id,name,parents&supportsAllDrives=true`
    const data = (await gdriveGet(url, token)) as GFile
    const m = {
      name: data.name || "",
      parent: data.parents && data.parents.length > 0 ? data.parents[0] : undefined,
    }
    metaCache.set(id, m)
    return m
  }
  for (const id of ids) {
    const parts: string[] = []
    let cur: string | undefined = id
    for (let depth = 0; depth < 12 && cur; depth++) {
      const m = await metaOf(cur)
      if (!m.parent) break
      parts.unshift(m.name)
      cur = m.parent
    }
    out.set(id, parts.join("/"))
  }
  return out
}

async function gdriveFindFile(path: string, token: string): Promise<GFile | null> {
  const segments = path.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean)
  if (segments.length === 0) return null
  let parent = "root"
  for (let i = 0; i < segments.length; i++) {
    const last = i === segments.length - 1
    const q = `name = '${gq(segments[i])}' and trashed = false and '${parent}' in parents` + (last ? "" : " and mimeType = 'application/vnd.google-apps.folder'")
    const url = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name,mimeType,size,parents)&pageSize=5&supportsAllDrives=true&includeItemsFromAllDrives=true`
    const data = (await gdriveGet(url, token)) as { files?: GFile[] }
    if (!data.files || data.files.length === 0) return null
    const f = last ? data.files.find((x) => x.mimeType !== "application/vnd.google-apps.folder") || data.files[0] : data.files.find((x) => x.mimeType === "application/vnd.google-apps.folder")
    if (!f) return null
    if (last) return f
    parent = f.id
  }
  return null
}

async function gdriveExportText(id: string, mimeType: string, token: string): Promise<string> {
  const targets: Record<string, string> = {
    "application/vnd.google-apps.document": "text/plain",
    "application/vnd.google-apps.spreadsheet": "text/csv",
    "application/vnd.google-apps.presentation": "text/plain",
  }
  const target = targets[mimeType]
  if (!target) throw new Error(`tipo de arquivo do Google não suportado para leitura direta (${mimeType}); baixe com acessos_drive_baixar`)
  const res = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}/export?mimeType=${encodeURIComponent(target)}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(25_000),
  })
  if (!res.ok) throw new Error(`exportação do Google Drive falhou (${res.status})`)
  return await res.text()
}

async function gdriveSearchApi(query: string, folderPath: string, limit: number): Promise<string> {
  const auth = await driveAccessToken()
  if (!auth) throw new Error("sem credencial do Google Drive (rclone gdrive: não configurado)")
  const token = auth.token
  const hits: GFile[] = []
  const fold = (name: string) => name.toLowerCase().includes(query.toLowerCase())
  if (!folderPath.trim()) {
    const q = `name contains '${gq(query)}' and trashed = false`
    const url = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name,mimeType,size,modifiedTime,parents)&pageSize=${Math.min(100, limit)}&supportsAllDrives=true&includeItemsFromAllDrives=true&orderBy=modifiedTime desc`
    const data = (await gdriveGet(url, token)) as { files?: GFile[] }
    hits.push(...(data.files || []).slice(0, limit))
  } else {
    const start = await gdriveFolderId(folderPath, token)
    const queue: string[] = [start]
    const visited = new Set<string>([start])
    const started = Date.now()
    while (queue.length > 0 && hits.length < limit && Date.now() - started < 12_000) {
      const folderId = queue.shift() as string
      let pageToken = ""
      do {
        const url = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(`'${folderId}' in parents and trashed = false`)}&fields=${encodeURIComponent("nextPageToken,files(id,name,mimeType,size,modifiedTime,parents)")}&pageSize=1000&supportsAllDrives=true&includeItemsFromAllDrives=true${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`
        const data = (await gdriveGet(url, token)) as { files?: GFile[]; nextPageToken?: string }
        for (const f of data.files || []) {
          if (!f.name) continue
          if (f.mimeType === "application/vnd.google-apps.folder") {
            if (!visited.has(f.id)) {
              visited.add(f.id)
              queue.push(f.id)
            }
          } else if (fold(f.name)) {
            hits.push(f)
          }
        }
        pageToken = data.nextPageToken || ""
      } while (pageToken && hits.length < limit && Date.now() - started < 12_000)
    }
  }
  if (hits.length === 0) return `Nenhum resultado para "${query}" em ${folderPath.trim() || "todo o Drive"}.`
  const paths = await gdrivePaths(hits.map((f) => f.id), token)
  return hits
    .map((f) => {
      const kind = f.mimeType === "application/vnd.google-apps.folder" ? "dir " : "file"
      const size = f.mimeType === "application/vnd.google-apps.folder" ? 0 : Number(f.size || 0)
      return `${kind} ${String(size).padStart(10)} ${paths.get(f.id) || f.name}  (id: ${f.id})`
    })
    .join("\n")
}

// ---------- Gmail (IMAP/SMTP via gmail.py) ----------

const GMAIL_PY = join(HARNESS_HOME, "acessos", "gmail.py")

function gmailPassword(): string {
  const fromEnv = process.env.GMAIL_APP_PASSWORD || ""
  if (fromEnv) return fromEnv
  const file = process.env.GMAIL_APP_PASSWORD_FILE || join(HARNESS_HOME, ".home", "secrets", "gmail-app-password")
  try {
    return readFileSync(file, "utf8").trim()
  } catch {
    return ""
  }
}

async function gmail(payload: Record<string, unknown>, timeoutMs = 60_000): Promise<string> {
  const password = gmailPassword()
  if (!password) {
    throw new Error(
      "Gmail não configurado: falta a senha de app em " +
        displayPath(join(HARNESS_HOME, ".home", "secrets", "gmail-app-password")) +
        " (crie uma senha de app do Google — ver skills/acessos/SKILL.md).",
    )
  }
  const env: NodeJS.ProcessEnv = {
    ...hostEnv(),
    GMAIL_USER: process.env.GMAIL_USER || "claudiolx.nunes@gmail.com",
    GMAIL_APP_PASSWORD: password,
  }
  const res = await run("python3", [GMAIL_PY, JSON.stringify(payload)], { env, timeoutMs, maxOut: MAX_OUT })
  if (res.timedOut) throw new Error("Gmail demorou demais para responder")
  const text = res.stdout.trim()
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(text) as Record<string, unknown>
  } catch {
    throw new Error(`gmail falhou: ${(res.stderr || text).slice(-400)}`)
  }
  if (parsed.ok !== true) throw new Error(String(parsed.error || "erro desconhecido do Gmail"))
  return JSON.stringify(parsed, null, 2)
}

// ---------- SSH / VPS ----------

function checkHost(host: unknown): string {
  const value = String(host ?? "").trim()
  const cfg = loadConfig()
  if (!cfg.sshHosts.includes(value)) {
    throw new Error(`host SSH não permitido: "${value}" (permitidos: ${cfg.sshHosts.join(", ")})`)
  }
  return value
}

function sshArgs(host: string, command: string): string[] {
  const config = join(REAL_HOME, ".ssh", "config")
  return [
    "-F",
    config,
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=10",
    "-o",
    "StrictHostKeyChecking=accept-new",
    host,
    command,
  ]
}

async function ssh(host: string, command: string, opts: { input?: string; timeoutMs?: number } = {}): Promise<RunResult> {
  return run(SSH, sshArgs(host, command), {
    input: opts.input,
    timeoutMs: opts.timeoutMs ?? 30_000,
    maxOut: MAX_OUT,
    env: hostEnv(),
  })
}

function assertSafeRemote(command: string) {
  const checks: RegExp[] = [
    /\bmkfs(\.\w+)?\b/i,
    /\bwipefs\b/i,
    /\bdd\b[^\n]*\bof=\/dev\/(sd|nvme|vd|hd|xvd)/i,
    /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
    /\brm\s+-[a-zA-Z]*r[a-zA-Z]*\s+-[a-zA-Z]*f[a-zA-Z]*\s+(\/|\/\*|~|\$HOME)(\s|$)/,
    /\brm\s+-[a-zA-Z]*f[a-zA-Z]*\s+-[a-zA-Z]*r[a-zA-Z]*\s+(\/|\/\*|~|\$HOME)(\s|$)/,
    /\brm\s+-rf\s+(\/|\/\*|~|\$HOME)(\s|$)/,
  ]
  if (checks.some((re) => re.test(command))) {
    throw new Error("comando remoto bloqueado por segurança (operação destrutiva)")
  }
}

// ---------- ferramentas ----------

type ToolDef = { name: string; description: string; inputSchema: Record<string, unknown> }

const TOOLS: ToolDef[] = [
  {
    name: "local_raizes",
    description:
      "Lista as raízes locais liberadas (padrão: ~, ou seja, a pasta pessoal) e explica o que é bloqueado (ocultos/dotfiles, chaves).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "local_listar",
    description:
      "Lista um diretório local (ex.: ~, ~/Área de trabalho, ~/Documentos, ~/DMD-Programas, ~/FeedOptimize-Leite). Retorna caminhos absolutos.",
    inputSchema: {
      type: "object",
      properties: {
        caminho: { type: "string", description: "Diretório (padrão: ~). Aceita ~/subpasta ou caminho absoluto." },
        limite: { type: "number", description: "Máximo de entradas (padrão 200)." },
      },
    },
  },
  {
    name: "local_buscar",
    description:
      "Busca arquivos por nome (e opcionalmente por conteúdo) dentro de uma pasta liberada. Use antes de ler/editar arquivos do desktop, documentos ou programas WorkDev.",
    inputSchema: {
      type: "object",
      properties: {
        consulta: { type: "string", description: "Texto a procurar no nome do arquivo (ou no conteúdo se conteudo=true)." },
        caminho: { type: "string", description: "Pasta inicial (padrão: ~)." },
        conteudo: { type: "boolean", description: "Se true, procura também dentro do conteúdo de arquivos de texto." },
        limite: { type: "number", description: "Máximo de resultados (padrão 50)." },
      },
      required: ["consulta"],
    },
  },
  {
    name: "local_ler",
    description: "Lê um arquivo de texto local (UTF-8) dentro das raízes liberadas.",
    inputSchema: {
      type: "object",
      properties: {
        caminho: { type: "string", description: "Caminho do arquivo (absoluto ou ~/...)." },
        limite: { type: "number", description: "Máximo de bytes lidos (padrão 100000, máx. 500000)." },
      },
      required: ["caminho"],
    },
  },
  {
    name: "local_gravar",
    description:
      "Cria ou sobrescreve um arquivo de texto local (ou anexa) dentro das raízes liberadas, criando diretórios-pai quando necessário.",
    inputSchema: {
      type: "object",
      properties: {
        caminho: { type: "string", description: "Caminho do arquivo (absoluto ou ~/...)." },
        conteudo: { type: "string", description: "Conteúdo de texto a gravar." },
        modo: { type: "string", enum: ["sobrescrever", "anexar"], description: "Padrão: sobrescrever." },
      },
      required: ["caminho", "conteudo"],
    },
  },
  {
    name: "local_mover",
    description: "Move ou copia um arquivo/pasta entre caminhos liberados.",
    inputSchema: {
      type: "object",
      properties: {
        origem: { type: "string", description: "Caminho de origem." },
        destino: { type: "string", description: "Caminho de destino." },
        copiar: { type: "boolean", description: "Se true, copia em vez de mover." },
      },
      required: ["origem", "destino"],
    },
  },
  {
    name: "local_criar_pasta",
    description: "Cria uma pasta (recursivamente) dentro das raízes liberadas.",
    inputSchema: {
      type: "object",
      properties: { caminho: { type: "string", description: "Caminho da pasta." } },
      required: ["caminho"],
    },
  },
  {
    name: "drive_listar",
    description:
      "Lista arquivos/pastas do Google Drive (remote rclone gdrive:). Ex.: caminho vazio = raiz; 'Docs Pessoais CLXN/2026'.",
    inputSchema: {
      type: "object",
      properties: {
        caminho: { type: "string", description: "Pasta no Drive (padrão: raiz)." },
        profundidade: { type: "number", description: "Profundidade da listagem (1 a 3; padrão 1)." },
        limite: { type: "number", description: "Máximo de entradas (padrão 200)." },
      },
    },
  },
  {
    name: "drive_buscar",
    description: "Procura arquivos/pastas no Google Drive por nome, opcionalmente dentro de uma pasta.",
    inputSchema: {
      type: "object",
      properties: {
        consulta: { type: "string", description: "Texto no nome do arquivo (sem diferenciar maiúsculas)." },
        caminho: { type: "string", description: "Pasta inicial no Drive (padrão: raiz)." },
        limite: { type: "number", description: "Máximo de resultados (padrão 30)." },
      },
      required: ["consulta"],
    },
  },
  {
    name: "drive_ler",
    description:
      "Lê um arquivo do Google Drive: texto UTF-8, ou Google Docs/Sheets/Slides (exportados como texto/CSV). Use o caminho ou o id retornado por drive_buscar (o id funciona mesmo quando o nome tem '/' ou ':' ).",
    inputSchema: {
      type: "object",
      properties: {
        caminho: { type: "string", description: "Caminho do arquivo no Drive." },
        id: { type: "string", description: "ID do arquivo no Drive (opcional; alternativa ao caminho)." },
        limite: { type: "number", description: "Máximo de bytes (padrão 100000, máx. 500000)." },
      },
    },
  },
  {
    name: "drive_gravar",
    description: "Cria ou sobrescreve um arquivo de texto no Google Drive.",
    inputSchema: {
      type: "object",
      properties: {
        caminho: { type: "string", description: "Caminho do arquivo no Drive (pastas são criadas pelo rclone)." },
        conteudo: { type: "string", description: "Conteúdo de texto." },
      },
      required: ["caminho", "conteudo"],
    },
  },
  {
    name: "drive_baixar",
    description: "Baixa um arquivo do Google Drive para um caminho local liberado (ex.: ~/Documentos ou ~/Área de trabalho).",
    inputSchema: {
      type: "object",
      properties: {
        caminho_drive: { type: "string", description: "Arquivo no Drive." },
        caminho_local: { type: "string", description: "Destino local (~/... ou absoluto)." },
      },
      required: ["caminho_drive", "caminho_local"],
    },
  },
  {
    name: "drive_enviar",
    description: "Envia um arquivo local liberado para o Google Drive.",
    inputSchema: {
      type: "object",
      properties: {
        caminho_local: { type: "string", description: "Arquivo local de origem." },
        caminho_drive: { type: "string", description: "Destino no Drive." },
      },
      required: ["caminho_local", "caminho_drive"],
    },
  },
  {
    name: "drive_sobre",
    description: "Mostra informações do Google Drive (quota/uso) via rclone.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "vps_hosts",
    description: "Lista os hosts SSH permitidos (vps1, vps2, vps2w por padrão) e os aliases do ~/.ssh/config.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "vps_exec",
    description:
      "Executa um comando na VPS via SSH (aliases permitidos: vps1, vps2, vps2w). Roda como o usuário do host (vps1/vps2 = root). Retorna saída, erro e código.",
    inputSchema: {
      type: "object",
      properties: {
        host: { type: "string", description: "vps1, vps2 ou vps2w." },
        comando: { type: "string", description: "Comando shell a executar no host." },
        timeout_seg: { type: "number", description: "Tempo máximo em segundos (padrão 30, máx. 120)." },
      },
      required: ["host", "comando"],
    },
  },
  {
    name: "vps_listar",
    description: "Lista um diretório numa das VPS (alias vps1/vps2/vps2w).",
    inputSchema: {
      type: "object",
      properties: {
        host: { type: "string" },
        caminho: { type: "string", description: "Diretório no host (padrão: ~)." },
      },
      required: ["host"],
    },
  },
  {
    name: "vps_ler",
    description: "Lê um arquivo de texto numa das VPS (até 100000 bytes por padrão).",
    inputSchema: {
      type: "object",
      properties: {
        host: { type: "string" },
        caminho: { type: "string" },
        limite: { type: "number", description: "Máximo de bytes (padrão 100000, máx. 500000)." },
      },
      required: ["host", "caminho"],
    },
  },
  {
    name: "vps_gravar",
    description: "Cria/sobrescreve (ou anexa) um arquivo de texto numa das VPS, criando diretórios-pai.",
    inputSchema: {
      type: "object",
      properties: {
        host: { type: "string" },
        caminho: { type: "string" },
        conteudo: { type: "string" },
        anexar: { type: "boolean", description: "Se true, acrescenta ao final em vez de sobrescrever." },
      },
      required: ["host", "caminho", "conteudo"],
    },
  },
  {
    name: "vps_buscar",
    description: "Procura texto (por padrão em conteúdo de arquivos; também lista nomes) numa pasta da VPS.",
    inputSchema: {
      type: "object",
      properties: {
        host: { type: "string" },
        consulta: { type: "string" },
        caminho: { type: "string", description: "Pasta inicial no host (padrão: ~)." },
        limite: { type: "number", description: "Máximo de linhas (padrão 50)." },
      },
      required: ["host", "consulta"],
    },
  },
  {
    name: "gmail_listar",
    description:
      "Lista as mensagens mais recentes do Gmail (padrão: INBOX). Retorna uid, remetente, assunto, data e flags; use o uid com gmail_ler.",
    inputSchema: {
      type: "object",
      properties: {
        pasta: { type: "string", description: "Pasta/rótulo (padrão: INBOX; ex.: [Gmail]/Sent Mail, [Gmail]/All Mail)." },
        limite: { type: "number", description: "Máximo de mensagens (padrão 20, máx. 100)." },
      },
    },
  },
  {
    name: "gmail_buscar",
    description:
      'Busca mensagens no Gmail usando a sintaxe do Google (ex.: "from:fulano has:attachment", "assunto do pedido", "is:unread após:2026/12/01"). Procura em todas as mensagens por padrão.',
    inputSchema: {
      type: "object",
      properties: {
        consulta: { type: "string", description: "Consulta na sintaxe de busca do Gmail." },
        pasta: { type: "string", description: "Pasta/rótulo inicial (padrão: [Gmail]/All Mail)." },
        limite: { type: "number", description: "Máximo de resultados (padrão 20, máx. 100)." },
      },
      required: ["consulta"],
    },
  },
  {
    name: "gmail_ler",
    description: "Lê uma mensagem do Gmail pelo uid (cabeçalhos, corpo em texto e lista de anexos com índice).",
    inputSchema: {
      type: "object",
      properties: {
        uid: { type: "string", description: "uid da mensagem (veja em gmail_listar/gmail_buscar)." },
        pasta: { type: "string", description: "Pasta/rótulo onde ela está (padrão: INBOX)." },
      },
      required: ["uid"],
    },
  },
  {
    name: "gmail_enviar",
    description: "Envia um e-mail pelo Gmail, com cópia (cc/cco) e anexos de arquivos locais liberados (use caminhos absolutos ou ~/...).",
    inputSchema: {
      type: "object",
      properties: {
        para: { type: "string", description: "Destinatário(s), separados por vírgula." },
        assunto: { type: "string", description: "Assunto." },
        corpo: { type: "string", description: "Corpo em texto." },
        cc: { type: "string", description: "Cópia (opcional)." },
        cco: { type: "string", description: "Cópia oculta (opcional)." },
        anexos: { type: "array", items: { type: "string" }, description: "Caminhos locais de anexos (opcional)." },
      },
      required: ["para", "assunto", "corpo"],
    },
  },
  {
    name: "gmail_modificar",
    description:
      "Altera uma mensagem do Gmail: marcar como lida (lida), não lida (nao_lida), estrela (estrela/sem_estrela), arquivar (arquivar) ou mandar para a lixeira (lixeira).",
    inputSchema: {
      type: "object",
      properties: {
        uid: { type: "string" },
        acao: { type: "string", enum: ["lida", "nao_lida", "estrela", "sem_estrela", "arquivar", "lixeira"] },
        pasta: { type: "string", description: "Pasta/rótulo da mensagem (padrão: INBOX)." },
      },
      required: ["uid", "acao"],
    },
  },
  {
    name: "gmail_rotular",
    description: "Adiciona e/ou remove rótulos do Gmail de uma mensagem.",
    inputSchema: {
      type: "object",
      properties: {
        uid: { type: "string" },
        adicionar: { type: "array", items: { type: "string" }, description: "Rótulos para adicionar." },
        remover: { type: "array", items: { type: "string" }, description: "Rótulos para remover." },
        pasta: { type: "string", description: "Pasta/rótulo da mensagem (padrão: INBOX)." },
      },
      required: ["uid"],
    },
  },
  {
    name: "gmail_rotulos",
    description: "Lista os rótulos/pastas do Gmail.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "gmail_salvar_anexo",
    description: "Salva um anexo de uma mensagem do Gmail num arquivo local liberado (pasta existente ou criada).",
    inputSchema: {
      type: "object",
      properties: {
        uid: { type: "string" },
        indice: { type: "number", description: "Índice do anexo (começa em 0; veja gmail_ler → anexos)." },
        destino: { type: "string", description: "Caminho local de destino (~/... ou absoluto)." },
        pasta: { type: "string", description: "Pasta/rótulo da mensagem (padrão: INBOX)." },
      },
      required: ["uid", "indice", "destino"],
    },
  },
]

async function runTool(name: string, args: Record<string, unknown>): Promise<string> {
  if (name === "local_raizes") {
    const cfg = loadConfig()
    const lines: string[] = []
    lines.push(`Raízes liberadas: ${cfg.raizes.join(", ")}`)
    lines.push(`Home real: ${REAL_HOME}`)
    lines.push(`Config: ${displayPath(CONFIG_FILE)}`)
    lines.push("Bloqueados: nomes ocultos (ex.: .ssh, .config, .dsh, .home, .env), chaves (*.pem, *.key, id_rsa…), engine-password/preview-token.")
    lines.push("Acesso ao Google Drive: ferramentas acessos_drive_* (remote rclone " + cfg.driveRemoto + ").")
    lines.push(`Acesso às VPS (SSH): ${cfg.sshHosts.join(", ")}.`)
    try {
      const entries = readdirSync(REAL_HOME, { withFileTypes: true })
        .filter((e) => !e.name.startsWith(".") && e.isDirectory())
        .map((e) => e.name)
        .sort()
      lines.push("Pastas visíveis na home: " + entries.join(", "))
    } catch {
      // sem listagem
    }
    return lines.join("\n")
  }

  if (name === "local_listar") {
    const abs = resolveLocal(String(args.caminho ?? "~"), true)
    const limit = Math.max(1, Math.min(1000, Number(args.limite) || 200))
    const st = statSync(abs)
    if (!st.isDirectory()) throw new Error(`não é um diretório: ${displayPath(abs)}`)
    const all = readdirSync(abs, { withFileTypes: true })
      .filter((e) => !e.name.startsWith("."))
      .map((e) => {
        const p = join(abs, e.name)
        let size = 0
        let isDir = e.isDirectory()
        try {
          const s = statSync(p)
          size = s.size
          isDir = s.isDirectory()
        } catch {
          // ok
        }
        return { name: e.name, isDir, size }
      })
      .sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name))
    const shown = all.slice(0, limit)
    const lines = shown.map((e) => `${e.isDir ? "dir " : "file"} ${String(e.size).padStart(10)} ${e.name}`)
    if (all.length > shown.length) lines.push(`... (${all.length - shown.length} entradas não mostradas)`)
    return `${displayPath(abs)} (${all.length} entradas)\n${lines.join("\n")}`
  }

  if (name === "local_buscar") {
    const consulta = String(args.consulta ?? "").trim()
    if (!consulta) throw new Error("consulta vazia")
    const abs = resolveLocal(String(args.caminho ?? "~"), true)
    const limit = Math.max(1, Math.min(200, Number(args.limite) || 50))
    const hits = walkSearch(abs, consulta, args.conteudo === true, limit)
    if (hits.length === 0) return `Nenhum resultado para "${consulta}" em ${displayPath(abs)}.`
    return hits.map((h) => displayPath(h)).join("\n")
  }

  if (name === "local_ler") {
    const abs = resolveLocal(String(args.caminho ?? ""), true)
    return readText(abs, args.limite)
  }

  if (name === "local_gravar") {
    const abs = resolveLocal(String(args.caminho ?? ""), false)
    resolveLocal(dirname(abs), true)
    const content = String(args.conteudo ?? "")
    if (Buffer.byteLength(content, "utf8") > MAX_WRITE) throw new Error(`conteúdo grande demais (máx. ${MAX_WRITE} bytes)`)
    mkdirSync(dirname(abs), { recursive: true })
    const mode = String(args.modo ?? "sobrescrever")
    if (mode === "anexar") writeFileSync(abs, content, { encoding: "utf8", flag: "a" })
    else writeFileSync(abs, content, "utf8")
    return `ok: ${mode === "anexar" ? "anexado a" : "gravado"} ${displayPath(abs)} (${Buffer.byteLength(content, "utf8")} bytes)`
  }

  if (name === "local_mover") {
    const from = resolveLocal(String(args.origem ?? ""), true)
    const to = resolveLocal(String(args.destino ?? ""), false)
    resolveLocal(dirname(to), true)
    mkdirSync(dirname(to), { recursive: true })
    if (!existsSync(to)) {
      // destino ainda não existe: resolveLocal já validou o caminho via realish
    } else {
      // sobrescreve explicitamente? não: evita perder arquivo sem pedido
      throw new Error(`destino já existe: ${displayPath(to)}`)
    }
    if (args.copiar === true) copyFileSync(from, to)
    else renameSync(from, to)
    return `ok: ${args.copiar === true ? "copiado" : "movido"} ${displayPath(from)} → ${displayPath(to)}`
  }

  if (name === "local_criar_pasta") {
    const abs = resolveLocal(String(args.caminho ?? ""), false)
    resolveLocal(dirname(abs), true)
    mkdirSync(abs, { recursive: true })
    return `ok: pasta ${displayPath(abs)}`
  }

  if (name === "drive_listar") {
    const ref = driveRef(String(args.caminho ?? ""))
    const depth = Math.max(1, Math.min(3, Number(args.profundidade) || 1))
    const limit = Math.max(1, Math.min(500, Number(args.limite) || 200))
    const res = await drive(["lsjson", "--no-mimetype", "--max-depth", String(depth), ref], 30_000)
    if (res.timedOut) throw new Error("rclone demorou demais para listar o Drive")
    if (res.code !== 0) throw new Error(`rclone falhou (${res.code}): ${res.stderr.slice(-300)}`)
    const data = JSON.parse(res.stdout || "[]") as { Path?: string; Name?: string; Size?: number; IsDir?: boolean }[]
    const entries = data.sort((a, b) => Number(Boolean(b.IsDir)) - Number(Boolean(a.IsDir)) || String(a.Path || "").localeCompare(String(b.Path || "")))
    const shown = entries.slice(0, limit)
    const lines = shown.map((e) => `${e.IsDir ? "dir " : "file"} ${String(e.Size ?? 0).padStart(10)} ${e.Path || e.Name || ""}`)
    if (entries.length > shown.length) lines.push(`... (${entries.length - shown.length} entradas não mostradas)`)
    return `Drive:${String(args.caminho ?? "").replace(/^\/+/, "")} (${entries.length} entradas)\n${lines.join("\n")}`
  }

  if (name === "drive_buscar") {
    const q = String(args.consulta ?? "").trim()
    if (!q) throw new Error("consulta vazia")
    const limit = Math.max(1, Math.min(100, Number(args.limite) || 30))
    try {
      return await gdriveSearchApi(q, String(args.caminho ?? ""), limit)
    } catch (err) {
      const fallback = `${String(args.caminho ?? "").replace(/^\/+/, "").trim() || "raiz"}; não foi possível usar a busca direta (${err instanceof Error ? err.message : err}). Verifique se o rclone gdrive: está configurado ou passe uma pasta em 'caminho'.`
      throw new Error(fallback)
    }
  }

  if (name === "drive_ler") {
    const path = String(args.caminho ?? "")
    const id = String(args.id ?? "").trim()
    const limit = Math.min(MAX_READ, Math.max(1, Number(args.limite) || DEFAULT_READ))
    try {
      const auth = await driveAccessToken()
      if (auth) {
        const file = id
          ? ((await gdriveGet(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}?fields=id,name,mimeType,size,parents&supportsAllDrives=true`, auth.token)) as GFile)
          : await gdriveFindFile(path, auth.token)
        if (file && file.mimeType && file.mimeType.startsWith("application/vnd.google-apps.")) {
          const text = await gdriveExportText(file.id, file.mimeType, auth.token)
          return text.length > limit ? text.slice(0, limit) + "\n[truncado]" : text
        }
        if (file) {
          // arquivo binário/texto comum: baixa pela API e devolve texto se for UTF-8
          if (Number(file.size || 0) > MAX_READ && limit <= MAX_READ) {
            // segue para rclone por caminho quando possível
          } else {
            const resApi = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.id)}?alt=media&supportsAllDrives=true`, {
              headers: { Authorization: `Bearer ${auth.token}` },
              signal: AbortSignal.timeout(25_000),
            })
            if (resApi.ok) {
              const buf = Buffer.from(await resApi.arrayBuffer())
              if (buf.includes(0)) throw new Error("arquivo binário; baixe com acessos_drive_baixar")
              const text = buf.subarray(0, limit).toString("utf8")
              return text + (buf.length > limit ? "\n[truncado]" : "")
            }
          }
        }
      }
    } catch (err) {
      if (id) throw err instanceof Error ? err : new Error(String(err))
      // cai para o rclone por caminho
    }
    if (!path.trim()) throw new Error("informe 'caminho' ou 'id'")
    const ref = driveRef(path)
    const res = await drive(["cat", ref, "--count", String(limit)], 40_000)
    if (res.timedOut) throw new Error("rclone demorou demais para ler o arquivo do Drive")
    if (res.code !== 0) throw new Error(`rclone falhou (${res.code}): ${res.stderr.slice(-300)}`)
    if (res.stdout.includes("\u0000")) throw new Error("arquivo binário; baixe com acessos_drive_baixar")
    return res.stdout + (res.truncated ? "\n[truncado]" : "")
  }

  if (name === "drive_gravar") {
    const ref = driveRef(String(args.caminho ?? ""))
    const content = String(args.conteudo ?? "")
    if (Buffer.byteLength(content, "utf8") > MAX_WRITE) throw new Error(`conteúdo grande demais (máx. ${MAX_WRITE} bytes)`)
    mkdirSync(TMP_DIR, { recursive: true })
    const tmp = join(TMP_DIR, `acessos-drive-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`)
    writeFileSync(tmp, content, "utf8")
    try {
      const res = await drive(["copyto", tmp, ref], 60_000)
      if (res.timedOut) throw new Error("rclone demorou demais para gravar no Drive")
      if (res.code !== 0) throw new Error(`rclone falhou (${res.code}): ${res.stderr.slice(-300)}`)
    } finally {
      try {
        unlinkSync(tmp)
      } catch {
        // nada
      }
    }
    return `ok: gravado no Drive em ${String(args.caminho ?? "")} (${Buffer.byteLength(content, "utf8")} bytes)`
  }

  if (name === "drive_baixar") {
    const ref = driveRef(String(args.caminho_drive ?? ""))
    const localAbs = resolveLocal(String(args.caminho_local ?? ""), false)
    if (existsSync(localAbs)) throw new Error(`destino local já existe: ${displayPath(localAbs)}`)
    resolveLocal(dirname(localAbs), true)
    mkdirSync(dirname(localAbs), { recursive: true })
    const res = await drive(["copyto", ref, localAbs], 120_000)
    if (res.timedOut) throw new Error("rclone demorou demais para baixar do Drive")
    if (res.code !== 0) throw new Error(`rclone falhou (${res.code}): ${res.stderr.slice(-300)}`)
    return `ok: baixado para ${displayPath(localAbs)} (${fmtSize(statSync(localAbs).size)})`
  }

  if (name === "drive_enviar") {
    const localAbs = resolveLocal(String(args.caminho_local ?? ""), true)
    if (!statSync(localAbs).isFile()) throw new Error(`não é um arquivo: ${displayPath(localAbs)}`)
    const ref = driveRef(String(args.caminho_drive ?? ""))
    const res = await drive(["copyto", localAbs, ref], 120_000)
    if (res.timedOut) throw new Error("rclone demorou demais para enviar ao Drive")
    if (res.code !== 0) throw new Error(`rclone falhou (${res.code}): ${res.stderr.slice(-300)}`)
    return `ok: enviado ${displayPath(localAbs)} → Drive:${String(args.caminho_drive ?? "")} (${fmtSize(statSync(localAbs).size)})`
  }

  if (name === "drive_sobre") {
    const res = await drive(["about", driveRemote()], 20_000)
    if (res.code !== 0) throw new Error(`rclone falhou (${res.code}): ${res.stderr.slice(-300)}`)
    return res.stdout.trim() || "(sem informações)"
  }

  if (name === "vps_hosts") {
    const cfg = loadConfig()
    const lines = cfg.sshHosts.map((h) => `- ${h} (alias do ~/.ssh/config)`)
    return `Hosts SSH permitidos:\n${lines.join("\n")}`
  }

  if (name === "vps_exec") {
    const host = checkHost(args.host)
    const command = String(args.comando ?? "").trim()
    if (!command) throw new Error("comando vazio")
    assertSafeRemote(command)
    const timeoutSec = Math.max(1, Math.min(120, Number(args.timeout_seg) || 30))
    const res = await ssh(host, command, { timeoutMs: timeoutSec * 1000 })
    const parts: string[] = []
    if (res.timedOut) parts.push(`[timeout de ${timeoutSec}s]`)
    parts.push(`[exit ${res.code === null ? "?" : res.code}]`)
    if (res.stdout) parts.push(res.stdout)
    if (res.stderr) parts.push(`[stderr]\n${res.stderr}`)
    if (res.truncated) parts.push("[saída truncada]")
    return parts.join("\n")
  }

  if (name === "vps_listar") {
    const host = checkHost(args.host)
    const path = String(args.caminho ?? "~")
    const res = await ssh(host, `ls -la -- ${remotePath(path)}`, { timeoutMs: 20_000 })
    if (res.code !== 0) throw new Error(`ssh falhou (${res.code}): ${res.stderr.slice(-300)}`)
    return res.stdout.trim()
  }

  if (name === "vps_ler") {
    const host = checkHost(args.host)
    const path = String(args.caminho ?? "")
    if (!path.trim()) throw new Error("caminho vazio")
    const limit = Math.min(MAX_READ, Math.max(1, Number(args.limite) || DEFAULT_READ))
    const res = await ssh(host, `head -c ${limit} -- ${remotePath(path)}`, { timeoutMs: 30_000 })
    if (res.code !== 0) throw new Error(`ssh falhou (${res.code}): ${res.stderr.slice(-300)}`)
    if (res.stdout.includes("\u0000")) throw new Error("arquivo binário; use vps_exec ou baixe antes")
    return res.stdout
  }

  if (name === "vps_gravar") {
    const host = checkHost(args.host)
    const path = String(args.caminho ?? "")
    if (!path.trim()) throw new Error("caminho vazio")
    const content = String(args.conteudo ?? "")
    if (Buffer.byteLength(content, "utf8") > MAX_WRITE) throw new Error(`conteúdo grande demais (máx. ${MAX_WRITE} bytes)`)
    const append = args.anexar === true
    const dir = dirname(path)
    const cmd = `mkdir -p -- ${remotePath(dir)} && cat ${append ? ">>" : ">"} ${remotePath(path)}`
    const res = await ssh(host, cmd, { input: content, timeoutMs: 30_000 })
    if (res.code !== 0) throw new Error(`ssh falhou (${res.code}): ${res.stderr.slice(-300)}`)
    return `ok: ${append ? "anexado a" : "gravado"} ${path} em ${host} (${Buffer.byteLength(content, "utf8")} bytes)`
  }

  if (name === "vps_buscar") {
    const host = checkHost(args.host)
    const q = String(args.consulta ?? "").trim()
    if (!q) throw new Error("consulta vazia")
    const path = String(args.caminho ?? "~")
    const limit = Math.max(1, Math.min(200, Number(args.limite) || 50))
    const cmd =
      `if command -v rg >/dev/null 2>&1; then ` +
      `rg -n --hidden --glob '!.git' --glob '!node_modules' -F -e ${shq(q)} -- ${remotePath(path)} 2>/dev/null | head -n ${limit}; ` +
      `else grep -RIn --exclude-dir=.git --exclude-dir=node_modules -F -e ${shq(q)} -- ${remotePath(path)} 2>/dev/null | head -n ${limit}; fi`
    const res = await ssh(host, cmd, { timeoutMs: 45_000 })
    if (res.timedOut) throw new Error("busca demorou demais na VPS")
    return res.stdout.trim() || `Nenhum resultado para "${q}" em ${host}:${path}`
  }

  if (name === "gmail_listar") {
    return gmail({ action: "list", folder: args.pasta ?? "INBOX", limit: Number(args.limite) || 20 })
  }

  if (name === "gmail_buscar") {
    const q = String(args.consulta ?? "").trim()
    if (!q) throw new Error("consulta vazia")
    return gmail({ action: "search", query: q, folder: args.pasta ?? "[Gmail]/All Mail", limit: Number(args.limite) || 20 })
  }

  if (name === "gmail_ler") {
    return gmail({ action: "read", uid: String(args.uid ?? ""), folder: args.pasta ?? "INBOX" })
  }

  if (name === "gmail_enviar") {
    const anexos: string[] = []
    for (const raw of (Array.isArray(args.anexos) ? args.anexos : []) as unknown[]) {
      anexos.push(resolveLocal(String(raw), true))
    }
    return gmail({
      action: "send",
      to: String(args.para ?? ""),
      subject: String(args.assunto ?? ""),
      body: String(args.corpo ?? ""),
      cc: args.cc ? String(args.cc) : undefined,
      bcc: args.cco ? String(args.cco) : undefined,
      anexos,
    })
  }

  if (name === "gmail_modificar") {
    return gmail({ action: "modify", uid: String(args.uid ?? ""), acao: String(args.acao ?? ""), folder: args.pasta ?? "INBOX" })
  }

  if (name === "gmail_rotular") {
    const folder = args.pasta ?? "INBOX"
    const results: string[] = []
    if (Array.isArray(args.adicionar) && args.adicionar.length > 0) {
      results.push(await gmail({ action: "labels_add", uid: String(args.uid ?? ""), labels: args.adicionar, folder }))
    }
    if (Array.isArray(args.remover) && args.remover.length > 0) {
      results.push(await gmail({ action: "labels_remove", uid: String(args.uid ?? ""), labels: args.remover, folder }))
    }
    if (results.length === 0) throw new Error("informe 'adicionar' ou 'remover'")
    return results.join("\n")
  }

  if (name === "gmail_rotulos") {
    return gmail({ action: "labels" })
  }

  if (name === "gmail_salvar_anexo") {
    const destino = resolveLocal(String(args.destino ?? ""), false)
    resolveLocal(dirname(destino), true)
    return gmail({
      action: "attachment",
      uid: String(args.uid ?? ""),
      index: Number(args.indice) || 0,
      destino,
      folder: args.pasta ?? "INBOX",
    })
  }

  throw new Error(`ferramenta desconhecida: ${name}`)
}

function reply(id: unknown, result: unknown) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n")
}

function replyError(id: unknown, code: number, message: string) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n")
}

async function handle(msg: any) {
  const { id, method, params } = msg
  if (id === undefined || id === null) return
  try {
    if (method === "initialize") {
      reply(id, {
        protocolVersion: params?.protocolVersion || "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "acessos", version: "0.1.0" },
      })
      return
    }
    if (method === "ping") {
      reply(id, {})
      return
    }
    if (method === "tools/list") {
      reply(id, { tools: TOOLS })
      return
    }
    if (method === "tools/call") {
      const name = params?.name
      const args = (params?.arguments || {}) as Record<string, unknown>
      if (typeof name !== "string") {
        replyError(id, -32602, "tools/call sem nome de ferramenta")
        return
      }
      try {
        const text = await runTool(name, args)
        reply(id, { content: [{ type: "text", text }] })
      } catch (err) {
        reply(id, {
          content: [{ type: "text", text: `Erro: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        })
      }
      return
    }
    replyError(id, -32601, `Método não suportado: ${method}`)
  } catch (err) {
    replyError(id, -32603, err instanceof Error ? err.message : String(err))
  }
}

ensureConfigFile()

let buffer = ""
let pending = 0
let ended = false
process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk: string) => {
  buffer += chunk
  let newline: number
  while ((newline = buffer.indexOf("\n")) !== -1) {
    const line = buffer.slice(0, newline).trim()
    buffer = buffer.slice(newline + 1)
    if (!line) continue
    let msg: unknown
    try {
      msg = JSON.parse(line)
    } catch {
      continue
    }
    pending++
    void handle(msg).finally(() => {
      pending--
      if (pending === 0 && ended) process.exit(0)
    })
  }
})
process.stdin.on("end", () => {
  ended = true
  if (pending === 0) process.exit(0)
})
