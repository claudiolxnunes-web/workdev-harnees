// Gerenciador de preview do WorkDev Harness.
// Sobe o dev server de um projeto (detecta o script dev/preview/start do package.json),
// captura a URL publicada, guarda logs e permite parar o processo.
//
// Segurança: escuta só em 127.0.0.1, exige token (X-WorkDev-Token) em todas as rotas
// exceto GET /inspect (a página do preview), valida Host e Origin, e limita fs/git ao
// projeto aberto (com realpath, bloqueando ".." e links simbólicos para fora).
//
// Rodar: PREVIEW_TOKEN=... WORKSPACE_ROOT=... bun preview/server.ts
import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { timingSafeEqual } from "node:crypto"
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path"
import { pathToFileURL } from "node:url"
import {
  chatMessages,
  clineConfig,
  createChat,
  getUpload,
  interruptChat,
  killAll as killAllCline,
  listChats,
  promptChat,
} from "./cline"
import {
  curatorStatus,
  isCuratorRunning,
  runCurator,
  saveConfig as saveCuratorConfig,
  startCuratorScheduler,
} from "../curator/server"
import {
  chatMessages as localChatMessages,
  createChat as createLocalChat,
  getUpload as getLocalUpload,
  interruptChat as interruptLocalChat,
  killAll as killAllLocal,
  listChats as listLocalChats,
  localModels,
  promptChat as promptLocalChat,
  setChatModel,
} from "./local"
import { usageReport } from "./usage"

const PORT = Number(process.env.PREVIEW_PORT ?? 8790)
const TOKEN = process.env.PREVIEW_TOKEN ?? ""
if (TOKEN.length < 16) {
  console.error("PREVIEW_TOKEN ausente ou curto (mínimo 16 caracteres).")
  process.exit(1)
}
const APP_ORIGINS = new Set(
  (process.env.APP_ORIGINS ?? "http://127.0.0.1:5273,http://localhost:5273").split(",").filter(Boolean),
)
const ALLOWED_HOST = `127.0.0.1:${PORT}`
const INSPECTOR_SCRIPT = readFileSync(new URL("./inspector.js", import.meta.url), "utf8")
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g
const URL_RE = /https?:\/\/(?:localhost|127\.0\.0\.1):\d+\/?/
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const IGNORED = new Set(["node_modules", ".git", "dist", "build", "coverage", ".next", ".turbo", ".cache"])
const HARNESS_DIR = resolve(import.meta.dir, "..")
const AGENT_NAME = /^[a-z0-9_-]{1,40}$/
const MODEL_REF = /^[a-z0-9._-]+\/[a-z0-9._:@+-]+$/i

function agentConfigPath(name: string) {
  if (!AGENT_NAME.test(name)) throw new Error("Agente inválido.")
  const dir = resolve(HARNESS_DIR, ".home", "config", "opencode", "agents")
  const file = resolve(dir, `${name}.md`)
  if (!file.startsWith(dir + sep)) throw new Error("Agente inválido.")
  return file
}

function readAgentModel(name: string) {
  const text = readFileSync(agentConfigPath(name), "utf8")
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? ""
  const model = /^model:\s*(\S+)\s*$/m.exec(fm)?.[1] ?? null
  return { agent: name, model }
}

/** Só troca (ou remove, se vazio) a linha `model:` do frontmatter; o restante do arquivo fica intacto. */
function writeAgentModel(name: string, model: string) {
  if (model && !MODEL_REF.test(model)) throw new Error("Modelo inválido (use provider/modelo).")
  const file = agentConfigPath(name)
  const text = readFileSync(file, "utf8")
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  if (!m) throw new Error("Agente sem frontmatter.")
  let fm = m[1]
  if (!model) {
    fm = fm.replace(/^model:[^\n]*\n?/m, "").replace(/\n+$/, "")
  } else if (/^model:\s*.*$/m.test(fm)) {
    fm = fm.replace(/^model:\s*.*$/m, `model: ${model}`)
  } else {
    fm = fm.replace(/^mode:\s*.*$/m, (line) => `${line}\nmodel: ${model}`)
    if (!/^model:/m.test(fm)) fm += `\nmodel: ${model}`
  }
  const updated = text.slice(0, m.index) + `---\n${fm}\n---` + text.slice(m.index + m[0].length)
  writeFileSync(file, updated, "utf8")
  return { ok: true, agent: name, model: model || null }
}

// ---------- Roteamento: cadeia de fallback por função (config do harness, ignorada pelo git) ----------
const ROUTING_FILE = resolve(HARNESS_DIR, ".home", "roteamento.json")

type Routing = { fallbacks: Record<string, string[]> }

function readRouting(): Routing {
  try {
    const raw = JSON.parse(readFileSync(ROUTING_FILE, "utf8")) as { fallbacks?: Record<string, unknown> }
    const fallbacks: Record<string, string[]> = {}
    for (const [name, list] of Object.entries(raw.fallbacks ?? {})) {
      if (!AGENT_NAME.test(name) || !Array.isArray(list)) continue
      const clean = list.filter((x): x is string => typeof x === "string" && MODEL_REF.test(x)).slice(0, 5)
      if (clean.length) fallbacks[name] = clean
    }
    return { fallbacks }
  } catch {
    return { fallbacks: {} }
  }
}

function writeRouting(raw: unknown): Routing {
  const body = (raw ?? {}) as { fallbacks?: unknown }
  if (!body.fallbacks || typeof body.fallbacks !== "object" || Array.isArray(body.fallbacks)) {
    throw new Error('Informe { fallbacks: { agente: ["provedor/modelo", ...] } }.')
  }
  const fallbacks: Record<string, string[]> = {}
  for (const [name, list] of Object.entries(body.fallbacks as Record<string, unknown>)) {
    if (!AGENT_NAME.test(name)) throw new Error(`Agente inválido: ${name}`)
    if (!Array.isArray(list)) throw new Error(`Fallbacks de ${name} devem ser uma lista.`)
    if (list.length > 5) throw new Error(`Máximo de 5 fallbacks por agente (${name}).`)
    const clean: string[] = []
    for (const item of list) {
      if (typeof item !== "string" || !MODEL_REF.test(item)) {
        throw new Error(`Modelo inválido em ${name}: ${String(item)}`)
      }
      if (!clean.includes(item)) clean.push(item)
    }
    if (clean.length) fallbacks[name] = clean
  }
  writeFileSync(ROUTING_FILE, `${JSON.stringify({ fallbacks }, null, 2)}\n`, "utf8")
  return { fallbacks }
}

// ---------- Configuração completa dos agentes (prompt, descrição, modo, modelo e permissões) ----------
const AGENT_MODES = new Set(["primary", "subagent", "all"])
const PERMISSION_EFFECTS = new Set(["allow", "ask", "deny"])

type AgentPermission = { action: string; resource: string; effect: string; comment?: string }
type AgentFile = {
  name: string
  description: string
  mode: string
  model: string | null
  permissions: AgentPermission[]
  prompt: string
}

function agentsDir() {
  return resolve(HARNESS_DIR, ".home", "config", "opencode", "agents")
}

/** Escalar YAML: sem aspas quando é seguro (mantém o formato dos arquivos), senão JSON entre aspas. */
function yamlString(value: string) {
  if (
    value !== "" &&
    value.trim() === value &&
    !/^[\s\-?:,[\]{}#&*!|>'"%@`]/.test(value) &&
    !/[\n\r\t]/.test(value) &&
    !/: |:$| #/.test(value)
  ) {
    return value
  }
  return JSON.stringify(value)
}

function parseYamlScalar(raw: string) {
  const value = raw.trim()
  if (value.startsWith('"')) {
    try {
      const parsed = JSON.parse(value)
      if (typeof parsed === "string") return parsed
    } catch {}
  }
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replaceAll("''", "'")
  return value
}

function splitAgentMarkdown(text: string) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n?([\s\S]*)$/.exec(text)
  if (!m) return null
  return { front: m[1].split(/\r?\n/), prompt: m[2] ?? "" }
}

function parseAgentPermissions(lines: string[]): AgentPermission[] {
  const rules: AgentPermission[] = []
  let pendingComments: string[] = []
  let current: AgentPermission | null = null
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    if (trimmed.startsWith("#")) {
      pendingComments.push(trimmed.replace(/^#\s?/, ""))
      continue
    }
    const start = /^\s*-\s+([A-Za-z_][\w-]*):\s*(.*)$/.exec(line)
    if (start) {
      current = { action: "", resource: "", effect: "", ...(pendingComments.length ? { comment: pendingComments.join(" ") } : {}) }
      pendingComments = []
      rules.push(current)
      setPermissionField(current, start[1], parseYamlScalar(start[2]))
      continue
    }
    const prop = /^\s+([A-Za-z_][\w-]*):\s*(.*)$/.exec(line)
    if (prop && current) setPermissionField(current, prop[1], parseYamlScalar(prop[2]))
  }
  return rules.filter((r) => r.action && r.resource)
}

function setPermissionField(rule: AgentPermission, key: string, value: string) {
  if (key === "action") rule.action = value
  else if (key === "resource") rule.resource = value
  else if (key === "effect") rule.effect = value
}

function readAgentFile(name: string): AgentFile {
  const text = readFileSync(agentConfigPath(name), "utf8")
  const split = splitAgentMarkdown(text)
  if (!split) throw new Error("Agente sem frontmatter.")
  const { front, prompt } = split
  const scalar = (key: string) => {
    const line = front.find((l) => new RegExp(`^${key}:`).test(l))
    if (line === undefined) return ""
    return parseYamlScalar(line.slice(line.indexOf(":") + 1))
  }
  const start = front.findIndex((l) => /^permissions:\s*$/.test(l))
  let permissions: AgentPermission[] = []
  if (start >= 0) {
    const block: string[] = []
    for (let i = start + 1; i < front.length; i++) {
      if (/^[A-Za-z_][\w-]*:/.test(front[i])) break
      block.push(front[i])
    }
    permissions = parseAgentPermissions(block)
  }
  const rawMode = scalar("mode")
  return {
    name,
    description: scalar("description"),
    mode: AGENT_MODES.has(rawMode) ? rawMode : "subagent",
    model: scalar("model") || null,
    permissions,
    prompt: prompt.replace(/^\r?\n+/, "").trimEnd(),
  }
}

function listAgentFiles(): AgentFile[] {
  const dir = agentsDir()
  if (!existsSync(dir)) return []
  const names = readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .map((f) => f.slice(0, -3))
    .filter((n) => AGENT_NAME.test(n))
    .sort()
  const agents: AgentFile[] = []
  for (const name of names) {
    try {
      agents.push(readAgentFile(name))
    } catch {}
  }
  return agents
}

function agentPermissionLines(rules: AgentPermission[]) {
  if (rules.length === 0) return [] as string[]
  const lines = ["permissions:"]
  for (const rule of rules) {
    const comment = (rule.comment ?? "").trim().replace(/\s+/g, " ")
    if (comment) lines.push(`  # ${comment}`)
    lines.push(`  - action: ${yamlString(rule.action)}`)
    lines.push(`    resource: ${yamlString(rule.resource)}`)
    lines.push(`    effect: ${yamlString(rule.effect)}`)
  }
  return lines
}

function validateAgentInput(raw: unknown, create: boolean): AgentFile {
  const body = (raw ?? {}) as Record<string, unknown>
  const name = typeof body.name === "string" ? body.name.trim() : ""
  if (!AGENT_NAME.test(name)) throw new Error("Nome de agente inválido (use a-z, 0-9, _ ou -, até 40).")
  const file = agentConfigPath(name)
  if (create && existsSync(file)) throw new Error("Já existe um agente com esse nome.")
  if (!create && !existsSync(file)) throw new Error("Agente não encontrado.")

  const description = typeof body.description === "string" ? body.description.trim() : ""
  if (description.length > 500 || /[\r\n]/.test(description)) {
    throw new Error("Descrição inválida (uma linha, até 500 caracteres).")
  }
  const mode = typeof body.mode === "string" ? body.mode.trim() : ""
  if (!AGENT_MODES.has(mode)) throw new Error("Modo inválido (primary, subagent ou all).")
  const model = typeof body.model === "string" ? body.model.trim() : ""
  if (model && !MODEL_REF.test(model)) throw new Error("Modelo inválido (use provider/modelo).")
  const prompt = typeof body.prompt === "string" ? body.prompt : ""
  if (prompt.length > 200_000) throw new Error("Prompt grande demais.")

  const permissions: AgentPermission[] = []
  for (const item of Array.isArray(body.permissions) ? body.permissions : []) {
    const rule = (item ?? {}) as Record<string, unknown>
    const action = typeof rule.action === "string" ? rule.action.trim() : ""
    const resource = typeof rule.resource === "string" ? rule.resource.trim() : ""
    const effect = typeof rule.effect === "string" ? rule.effect.trim() : ""
    const comment = typeof rule.comment === "string" ? rule.comment.trim() : ""
    if (!action || !resource) throw new Error("Cada permissão precisa de action e resource.")
    if (/[\r\n]/.test(action) || /[\r\n]/.test(resource) || action.length > 200 || resource.length > 200) {
      throw new Error("Permissão inválida.")
    }
    if (!PERMISSION_EFFECTS.has(effect)) throw new Error("Efeito de permissão inválido (allow, ask ou deny).")
    if (/[\r\n]/.test(comment) || comment.length > 300) throw new Error("Comentário de permissão inválido.")
    permissions.push({ action, resource, effect, ...(comment ? { comment } : {}) })
  }

  return { name, description, mode, model: model || null, permissions, prompt }
}

function writeAgentFile(fields: AgentFile, create: boolean) {
  const file = agentConfigPath(fields.name)
  let front: string[]
  if (create || !existsSync(file)) {
    front = [`name: ${fields.name}`]
  } else {
    const split = splitAgentMarkdown(readFileSync(file, "utf8"))
    if (!split) throw new Error("Agente sem frontmatter.")
    front = split.front
  }
  const upsert = (key: string, value: string | null, after: string[]) => {
    const re = new RegExp(`^${key}:`)
    const idx = front.findIndex((l) => re.test(l))
    if (value === null) {
      if (idx >= 0) front.splice(idx, 1)
      return
    }
    const line = `${key}: ${yamlString(value)}`
    if (idx >= 0) {
      front[idx] = line
      return
    }
    for (const prev of after) {
      const p = front.findIndex((l) => new RegExp(`^${prev}:`).test(l))
      if (p >= 0) {
        front.splice(p + 1, 0, line)
        return
      }
    }
    front.push(line)
  }
  upsert("description", fields.description, ["name"])
  upsert("mode", fields.mode, ["description", "name"])
  upsert("model", fields.model, ["mode", "description", "name"])

  const permStart = front.findIndex((l) => /^permissions:\s*$/.test(l))
  if (permStart >= 0) {
    let end = permStart + 1
    while (end < front.length && !/^[A-Za-z_][\w-]*:/.test(front[end])) end++
    front.splice(permStart, end - permStart, ...agentPermissionLines(fields.permissions))
  } else if (fields.permissions.length > 0) {
    front.push(...agentPermissionLines(fields.permissions))
  }
  while (front.length > 0 && front[front.length - 1].trim() === "") front.pop()

  const prompt = fields.prompt.replace(/\r\n/g, "\n").trimEnd()
  const output = `---\n${front.join("\n")}\n---\n${prompt ? `${prompt}\n` : ""}`
  writeFileSync(file, output, "utf8")
  return readAgentFile(fields.name)
}

function realOrThrow(raw: string): string {
  try {
    return realpathSync(resolve(raw))
  } catch {
    throw new Error("Caminho inexistente ou inacessível.")
  }
}

const WORKSPACE_ROOT = realOrThrow(process.env.WORKSPACE_ROOT ?? resolve(import.meta.dir, "../playground"))
const PROJECTS_ROOT = realOrThrow(process.env.PROJECTS_ROOT ?? homedir())
// Nomes proibidos relativos à raiz verificada (nunca pelo caminho absoluto: o
// próprio workspace pode viver sob ~/.dsh). `.home` é o diretório de segredos do harness.
const DENIED_SEGMENTS = new Set([".home", ".dsh", ".ssh", ".gnupg"])
const PROJECT_DENIED = new Set([".home", ".ssh", ".gnupg"])
let projectRoot = WORKSPACE_ROOT

function deniedSegment(path: string, names: Set<string> = DENIED_SEGMENTS) {
  return path.split(/[\\/]/).some((segment) => names.has(segment))
}

function inside(root: string, real: string) {
  return real === root || real.startsWith(root + sep)
}

/** Resolve e valida que o caminho real está dentro do projeto aberto. */
function ensureAllowed(target: string): string {
  const real = realOrThrow(target)
  if (!inside(projectRoot, real) || deniedSegment(relative(projectRoot, real))) {
    throw new Error("Acesso fora do projeto aberto.")
  }
  return real
}

function listDir(rawPath: string) {
  const dir = ensureAllowed(rawPath || projectRoot)
  if (!statSync(dir).isDirectory()) throw new Error("O caminho não é uma pasta.")
  const entries = readdirSync(dir, { withFileTypes: true })
    .filter((e) => !IGNORED.has(e.name) && !deniedSegment(e.name))
    .map((e) => {
      const p = join(dir, e.name)
      let size = 0
      try {
        if (e.isFile()) size = statSync(p).size
      } catch {}
      return { name: e.name, path: p, type: e.isDirectory() ? "dir" : "file", size }
    })
    .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1))
  const parentRaw = dirname(dir)
  let parent: string | null = null
  try {
    if (parentRaw !== dir) parent = ensureAllowed(parentRaw)
  } catch {}
  return { path: dir, name: basename(dir) || dir, parent, entries }
}

/** Listagem de pastas permitida apenas para o seletor de projeto (somente diretórios). */
function listProjects(rawPath: string) {
  const dir = realOrThrow(rawPath || projectRoot)
  if (!inside(PROJECTS_ROOT, dir) || deniedSegment(relative(PROJECTS_ROOT, dir), PROJECT_DENIED)) {
    throw new Error("Acesso fora da pasta de projetos.")
  }
  if (!statSync(dir).isDirectory()) throw new Error("O caminho não é uma pasta.")
  const entries = readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !IGNORED.has(e.name) && !e.name.startsWith("."))
    .map((e) => ({ name: e.name, path: join(dir, e.name), type: "dir" as const, size: 0 }))
    .sort((a, b) => a.name.localeCompare(b.name))
  const parentRaw = dirname(dir)
  let parent: string | null = null
  if (parentRaw !== dir && inside(PROJECTS_ROOT, parentRaw)) parent = parentRaw
  return { path: dir, name: basename(dir) || dir, parent, entries }
}

function setProject(rawDir: string) {
  const dir = realOrThrow(rawDir)
  if (!inside(PROJECTS_ROOT, dir) || deniedSegment(relative(PROJECTS_ROOT, dir), PROJECT_DENIED)) {
    throw new Error("Projeto fora da pasta permitida.")
  }
  if (!statSync(dir).isDirectory()) throw new Error("O projeto precisa ser uma pasta.")
  // O app reenvia a pasta atual ao carregar; seguir só derruba o preview quando
  // o projeto muda de verdade.
  if (state.proc && dir !== projectRoot) stop()
  projectRoot = dir
  return { projectRoot }
}

// ---------- Anexos .zip: extrai para dentro do projeto aberto (para o agente ler com as ferramentas) ----------
const ZIP_MAX_ENCODED = 30_000_000 // base64 de um anexo de 20 MB + folga
const ZIP_MAX_BYTES = 20 * 1024 * 1024
const ZIP_EXTRACT_SCRIPT = `
import sys, zipfile, os
zip_path, dest = sys.argv[1], sys.argv[2]
max_files = 2000
max_total = 300 * 1024 * 1024
with zipfile.ZipFile(zip_path) as z:
    infos = z.infolist()
    if len(infos) > max_files:
        raise SystemExit("zip com arquivos demais (%d; limite %d)" % (len(infos), max_files))
    for info in infos:
        name = info.filename
        if "\\x00" in name:
            raise SystemExit("entrada invalida no zip")
        norm = name.replace("\\\\", "/")
        if norm.startswith("/") or (len(norm) > 1 and norm[1] == ":"):
            raise SystemExit("caminho absoluto no zip: " + name)
        if ".." in norm.split("/"):
            raise SystemExit("caminho com .. no zip: " + name)
    total = 0
    for info in infos:
        out = os.path.join(dest, info.filename)
        if info.is_dir():
            os.makedirs(out, exist_ok=True)
            continue
        os.makedirs(os.path.dirname(out), exist_ok=True)
        with z.open(info) as src, open(out, "wb") as dst:
            while True:
                chunk = src.read(1024 * 1024)
                if not chunk:
                    break
                total += len(chunk)
                if total > max_total:
                    raise SystemExit("zip descompacta alem do limite")
                dst.write(chunk)
print(total)
`

function zipSlug(raw: string) {
  return (
    raw
      .replace(/\.zip$/i, "")
      .replace(/[^\p{L}\p{N}._-]+/gu, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "anexo"
  )
}

function zipSizeLabel(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function walkZipFiles(root: string, rel = ""): { rel: string; size: number }[] {
  const out: { rel: string; size: number }[] = []
  const dir = rel ? join(root, rel) : root
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const next = rel ? `${rel}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      out.push(...walkZipFiles(root, next))
    } else if (entry.isFile()) {
      let size = 0
      try {
        size = statSync(join(root, next)).size
      } catch {}
      out.push({ rel: next, size })
    }
  }
  return out
}

function unzipAttachment(rawName: unknown, rawData: unknown) {
  const name = basename(String(rawName ?? "")).trim()
  if (!name) throw new Error("Informe o nome do anexo.")
  if (typeof rawData !== "string" || rawData.trim() === "") throw new Error("Anexo vazio.")
  const data = rawData.trim()
  if (data.length > ZIP_MAX_ENCODED) throw new Error("Zip muito grande (limite 20 MB).")
  if (!/^[A-Za-z0-9+/=\r\n\s]+$/.test(data)) throw new Error("Conteúdo base64 inválido.")
  const bytes = Buffer.from(data, "base64")
  if (bytes.length > ZIP_MAX_BYTES) throw new Error("Zip muito grande (limite 20 MB).")
  if (bytes.length < 22 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    throw new Error("O arquivo não é um zip válido.")
  }
  const root = join(projectRoot, ".workdev-anexos")
  mkdirSync(root, { recursive: true })
  const realRoot = realpathSync(root)
  if (!inside(projectRoot, realRoot) || deniedSegment(relative(projectRoot, realRoot), PROJECT_DENIED)) {
    throw new Error("Acesso fora do projeto aberto.")
  }
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\..+$/, "")
    .replace("T", "-")
  const rand = Math.random().toString(36).slice(2, 8)
  const dest = join(realRoot, `${zipSlug(name)}-${stamp}-${rand}`)
  mkdirSync(dest)
  const tmp = mkdtempSync(join(tmpdir(), "workdev-zip-"))
  try {
    writeFileSync(join(tmp, "anexo.zip"), bytes)
    const result = spawnSync("python3", ["-I", "-c", ZIP_EXTRACT_SCRIPT, join(tmp, "anexo.zip"), dest], {
      encoding: "utf8",
      timeout: 120_000,
      maxBuffer: 1024 * 1024,
    })
    if (result.error) throw new Error(`Não foi possível descompactar: ${result.error.message}`)
    if (result.status !== 0) {
      const msg = (result.stderr || result.stdout || "").trim().split("\n").pop() || "erro ao descompactar"
      throw new Error(msg.slice(0, 300))
    }
  } catch (e) {
    rmSync(dest, { recursive: true, force: true })
    throw e
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
  const files = walkZipFiles(dest)
  const totalBytes = files.reduce((sum, f) => sum + f.size, 0)
  const shown = files.slice(0, 1500)
  const manifest = [
    `Conteúdo de "${name}" extraído em: ${dest}`,
    `Arquivos: ${files.length} · Tamanho: ${zipSizeLabel(totalBytes)}`,
    "",
    ...shown.map((f) => `${f.rel} (${zipSizeLabel(f.size)})`),
    ...(files.length > shown.length ? [`… e mais ${files.length - shown.length} arquivos`] : []),
  ].join("\n")
  return {
    ok: true,
    name,
    dir: dest,
    uri: pathToFileURL(dest).href,
    fileCount: files.length,
    totalBytes,
    manifest,
  }
}

function readText(rawPath: string) {
  const file = ensureAllowed(rawPath)
  const st = statSync(file)
  if (!st.isFile()) throw new Error("O caminho não é um arquivo.")
  if (st.size > 300_000) throw new Error(`Arquivo muito grande (${st.size} bytes; limite 300 KB).`)
  const buf = readFileSync(file)
  for (let i = 0; i < Math.min(buf.length, 8192); i++) if (buf[i] === 0) throw new Error("Arquivo binário.")
  return { path: file, name: basename(file), size: st.size, content: buf.toString("utf8") }
}

function writeText(rawPath: string, content: string) {
  const abs = resolve(rawPath)
  const dir = ensureAllowed(dirname(abs))
  const file = join(dir, basename(abs))
  let exists = false
  try {
    lstatSync(file)
    exists = true
  } catch {}
  if (exists) {
    // Segue links simbólicos e confirma que o alvo final continua dentro do projeto.
    const real = ensureAllowed(file)
    if (!statSync(real).isFile()) throw new Error("O caminho não é um arquivo.")
    const size = Buffer.byteLength(content, "utf8")
    if (size > 2_000_000) throw new Error(`Conteúdo muito grande (${size} bytes; limite 2 MB).`)
    writeFileSync(real, content, "utf8")
    return { path: real, name: basename(real), size, content }
  }
  const size = Buffer.byteLength(content, "utf8")
  if (size > 2_000_000) throw new Error(`Conteúdo muito grande (${size} bytes; limite 2 MB).`)
  writeFileSync(file, content, "utf8")
  return { path: file, name: basename(file), size, content }
}

// ---- Git integrado (status, diff, checkpoints em refs próprias e restauração) ----
// Checkpoints ficam em refs/workdev/checkpoints/* com um índice temporário:
// nunca há commit, checkout, reset ou push na branch atual do usuário.
const CHECKPOINT_PREFIX = "refs/workdev/checkpoints/"
const SENSITIVE_EXCLUDES = [
  ":(exclude).env",
  ":(exclude).env.*",
  ":(exclude,glob)**/.env",
  ":(exclude,glob)**/.env.*",
  ":(exclude,glob)**/*.pem",
  ":(exclude,glob)**/*.key",
  ":(exclude,glob)**/*.p12",
  ":(exclude,glob)**/*.pfx",
  ":(exclude,glob)**/id_rsa*",
  ":(exclude,glob)**/id_ed25519*",
  ":(exclude,glob)**/id_ecdsa*",
  ":(exclude).npmrc",
  ":(exclude,glob)**/.npmrc",
  ":(exclude).pypirc",
  ":(exclude,glob)**/.pypirc",
  ":(exclude,glob)**/.home",
  ":(exclude,glob)**/.home/**",
  ":(exclude,glob)**/.dsh",
  ":(exclude,glob)**/.dsh/**",
]
const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: "WorkDev",
  GIT_AUTHOR_EMAIL: "workdev@local",
  GIT_COMMITTER_NAME: "WorkDev",
  GIT_COMMITTER_EMAIL: "workdev@local",
}

function isSensitivePath(path: string) {
  const normalized = path.replace(/\\/g, "/")
  const base = basename(normalized).toLowerCase()
  if (base === ".env" || base.startsWith(".env.")) return true
  if ([".pem", ".key", ".p12", ".pfx", ".keystore", ".jks"].includes(extname(base))) return true
  if (base.startsWith("id_rsa") || base.startsWith("id_ed25519") || base.startsWith("id_ecdsa")) return true
  if ([".npmrc", ".pypirc"].includes(base)) return true
  return normalized.split("/").some((segment) => DENIED_SEGMENTS.has(segment))
}

function runGit(dir: string, args: string[], extraEnv: Record<string, string> = {}) {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: "/nonexistent",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_PAGER: "cat",
    PAGER: "cat",
    GIT_EDITOR: "false",
    GIT_SEQUENCE_EDITOR: "false",
    ...extraEnv,
  }
  const overrides = [
    "-c", "core.hooksPath=/dev/null",
    "-c", "core.fsmonitor=false",
    "-c", "core.attributesFile=/dev/null",
    "-c", "core.untrackedCache=false",
  ]
  // Filtros definidos no .git/config do projeto (inclusive via include): neutraliza
  // clean/smudge/process antes de qualquer comando que possa executá-los.
  try {
    const cfg = Bun.spawnSync(["git", "-C", dir, "config", "--name-only", "--get-regexp", "^filter\\."], {
      stdout: "pipe",
      stderr: "pipe",
      env,
    })
    if (cfg.exitCode === 0) {
      const names = new Set<string>()
      for (const line of cfg.stdout.toString().split("\n")) {
        const m = line.trim().match(/^filter\.(.+)\.(clean|smudge|process|required)$/)
        if (m) names.add(m[1])
      }
      for (const name of names) {
        overrides.push(
          "-c", `filter.${name}.clean=cat`,
          "-c", `filter.${name}.smudge=cat`,
          "-c", `filter.${name}.process=`,
          "-c", `filter.${name}.required=false`,
        )
      }
    }
  } catch {}
  const res = Bun.spawnSync(["git", "-C", dir, "--no-pager", ...overrides, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env,
  })
  return { ok: res.exitCode === 0, stdout: res.stdout.toString(), stderr: res.stderr.toString() }
}

function isRepo(dir: string) {
  return runGit(dir, ["rev-parse", "--is-inside-work-tree"]).stdout.trim() === "true"
}

function ensureGitIgnores(dir: string) {
  const file = join(dir, ".git", "info", "exclude")
  const wanted = ["node_modules/", "dist/", "build/", "coverage/", ".next/", ".turbo/", ".cache/"]
  try {
    let current = ""
    try {
      current = readFileSync(file, "utf8")
    } catch {}
    const lines = current.split(/\r?\n/)
    const missing = wanted.filter((w) => !lines.includes(w))
    if (missing.length) writeFileSync(file, `${current.trimEnd()}\n${missing.join("\n")}\n`, "utf8")
  } catch {}
}

function ensureRepo(dir: string) {
  if (isRepo(dir)) return
  const init = runGit(dir, ["init", "-q"])
  if (!init.ok) throw new Error(`git init falhou: ${init.stderr.trim()}`)
  ensureGitIgnores(dir)
}

/** Operações Git só na raiz do projeto aberto. */
function gitDir(rawDir?: string | null) {
  const real = ensureAllowed(rawDir || projectRoot)
  if (real !== projectRoot) throw new Error("Use a raiz do projeto aberto para operações Git.")
  return real
}

function gitStatus(rawDir?: string | null) {
  const dir = ensureAllowed(rawDir || projectRoot)
  if (!isRepo(dir)) return { repo: false, branch: null, files: [] as { path: string; code: string; status: string }[] }
  const branch = runGit(dir, ["symbolic-ref", "--short", "-q", "HEAD"]).stdout.trim() || null
  const out = runGit(dir, ["status", "--porcelain=v1"]).stdout
  const files = out
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const code = line.slice(0, 2)
      const path = line.slice(3).replace(/^"|"$/g, "")
      const status =
        code.trim() === "??"
          ? "untracked"
          : code.includes("D")
            ? "deleted"
            : code.includes("A")
              ? "added"
              : code.includes("R")
                ? "renamed"
                : "modified"
      return { path, code, status }
    })
    .filter((f) => !isSensitivePath(f.path))
  return { repo: true, branch, files }
}

function listCheckpoints(dir: string) {
  if (!isRepo(dir)) return { repo: false, commits: [] as { id: string; hash: string; short: string; subject: string; date: string; author: string }[] }
  const out = runGit(dir, [
    "for-each-ref",
    "--sort=-creatordate",
    "--format=%(refname)%1f%(objectname)%1f%(subject)%1f%(creatordate:iso-strict)%1f%(authorname)",
    CHECKPOINT_PREFIX,
  ]).stdout
  const commits = out
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [refname, hash, subject, date, author] = line.split("\x1f")
      const id = refname.startsWith(CHECKPOINT_PREFIX) ? refname.slice(CHECKPOINT_PREFIX.length) : refname
      return { id, hash, short: hash.slice(0, 7), subject: subject || "checkpoint", date: date || "", author: author || "WorkDev" }
    })
  return { repo: true, commits }
}

function gitLog(rawDir?: string | null) {
  const dir = ensureAllowed(rawDir || projectRoot)
  return listCheckpoints(dir)
}

function gitDiff(rawDir?: string | null) {
  const dir = ensureAllowed(rawDir || projectRoot)
  if (!isRepo(dir)) return { repo: false, diff: "" }
  const hasHead = runGit(dir, ["rev-parse", "--verify", "HEAD"]).ok
  let diff = hasHead
    ? runGit(dir, ["diff", "--no-ext-diff", "--no-textconv", "HEAD", "--no-color", "--", ".", ...SENSITIVE_EXCLUDES]).stdout
    : ""
  const untracked = runGit(dir, ["ls-files", "--others", "--exclude-standard"]).stdout.split("\n").filter(Boolean)
  for (const f of untracked.slice(0, 8)) {
    if (isSensitivePath(f)) continue
    try {
      const st = statSync(join(dir, f))
      if (!st.isFile() || st.size > 60_000) continue
      const out = runGit(dir, ["diff", "--no-ext-diff", "--no-textconv", "--no-index", "--no-color", "/dev/null", f], {
        GIT_OPTIONAL_LOCKS: "0",
      }).stdout
      if (out) diff += out
    } catch {}
  }
  return { repo: true, diff: diff.slice(0, 80_000) }
}

function withTempIndex<T>(fn: (env: Record<string, string>) => T): T {
  const tmp = mkdtempSync(join(process.env.TMPDIR || "/tmp", "workdev-idx-"))
  try {
    return fn({ GIT_INDEX_FILE: join(tmp, "index") })
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

/** Árvore Git do estado atual da pasta (inclui não commitados; exclui ignorados, .env e chaves). */
function snapshotTree(dir: string): string {
  return withTempIndex((env) => {
    // `git add -A` já respeita o .gitignore (inclusive .env ignorado). Passar
    // `:(exclude)` para um arquivo ignorado faz o git abortar o add, então a
    // exclusão de sensíveis é feita depois, tirando-os do índice temporário.
    const add = runGit(dir, ["add", "-A", "--", "."], env)
    if (!add.ok) throw new Error(`git add falhou: ${add.stderr.trim()}`)
    const listed = runGit(dir, ["ls-files", "-z"], env)
    if (!listed.ok) throw new Error(`git ls-files falhou: ${listed.stderr.trim()}`)
    const sensitive = listed.stdout.split("\0").filter(Boolean).filter(isSensitivePath)
    if (sensitive.length) {
      const rm = runGit(dir, ["update-index", "--force-remove", "--", ...sensitive], env)
      if (!rm.ok) throw new Error(`git update-index falhou: ${rm.stderr.trim()}`)
    }
    const tree = runGit(dir, ["write-tree"], env)
    if (!tree.ok) throw new Error(`git write-tree falhou: ${tree.stderr.trim()}`)
    return tree.stdout.trim()
  })
}

function createCheckpoint(dir: string, message: string) {
  ensureRepo(dir)
  const tree = snapshotTree(dir)
  const head = runGit(dir, ["rev-parse", "--verify", "HEAD"])
  const args = ["commit-tree", tree, "-m", message || "checkpoint"]
  if (head.ok) args.push("-p", head.stdout.trim())
  const commit = runGit(dir, args, GIT_IDENTITY)
  if (!commit.ok) throw new Error(`git commit-tree falhou: ${commit.stderr.trim()}`)
  const hash = commit.stdout.trim()
  const id = `ck-${Date.now()}-${hash.slice(0, 7)}`
  const upd = runGit(dir, ["update-ref", `${CHECKPOINT_PREFIX}${id}`, hash])
  if (!upd.ok) throw new Error(`git update-ref falhou: ${upd.stderr.trim()}`)
  return { ok: true, id, hash, message: "Checkpoint salvo." }
}

function gitCheckpoint(rawDir: string | null | undefined, message: string) {
  const dir = gitDir(rawDir)
  return createCheckpoint(dir, message || "checkpoint")
}

function resolveCheckpoint(dir: string, hash: string) {
  if (!/^[0-9a-f]{4,40}$/i.test(hash)) throw new Error("Hash inválido.")
  const list = listCheckpoints(dir)
  const found = list.commits.find((c) => c.hash.toLowerCase().startsWith(hash.toLowerCase()))
  if (!found) throw new Error("Checkpoint não encontrado.")
  return found
}

type RestoreFile = { path: string; status: "M" | "A" | "D"; action: string }
function restorePlan(dir: string, hash: string) {
  ensureRepo(dir)
  const target = resolveCheckpoint(dir, hash)
  const targetTree = runGit(dir, ["rev-parse", `${target.hash}^{tree}`]).stdout.trim()
  const currentTree = snapshotTree(dir)
  const files: RestoreFile[] = []
  if (targetTree !== currentTree) {
    const out = runGit(dir, ["diff", "--no-ext-diff", "--no-textconv", "--name-status", "-z", targetTree, currentTree]).stdout
    const parts = out.split("\0").filter(Boolean)
    for (let i = 0; i < parts.length; ) {
      const raw = parts[i]
      const status = raw[0] as "M" | "A" | "D"
      if (raw.startsWith("R") || raw.startsWith("C")) {
        const from = parts[i + 1]
        const to = parts[i + 2]
        i += 3
        if (status === "R" || status === "C") {
          if (!isSensitivePath(from)) files.push({ path: from, status: "D", action: "apagado (será recriado)" })
          if (!isSensitivePath(to)) files.push({ path: to, status: "A", action: "novo (será removido)" })
        }
        continue
      }
      const path = parts[i + 1]
      i += 2
      if (!path || isSensitivePath(path)) continue
      files.push({
        path,
        status,
        action:
          status === "M"
            ? "modificado (será sobrescrito)"
            : status === "A"
              ? "novo (será removido)"
              : "apagado (será recriado)",
      })
    }
  }
  return { target, targetTree, currentTree, files }
}

function gitRollbackPreview(rawDir: string | null | undefined, hash: string) {
  const dir = gitDir(rawDir)
  const plan = restorePlan(dir, hash)
  return {
    ok: true,
    hash: plan.target.hash,
    short: plan.target.short,
    subject: plan.target.subject,
    files: plan.files,
  }
}

function gitRollback(rawDir: string | null | undefined, hash: string, confirm: boolean) {
  const dir = gitDir(rawDir)
  const plan = restorePlan(dir, hash)
  if (!confirm) {
    return { ok: false, needsConfirm: true, hash: plan.target.hash, short: plan.target.short, subject: plan.target.subject, files: plan.files }
  }
  // 1) Salva o estado atual (com não commitados) antes de tocar em qualquer arquivo.
  const backup = createCheckpoint(dir, `backup antes de restaurar ${plan.target.short}`)
  // 2) Materializa a árvore do checkpoint via índice temporário (não mexe em HEAD/branch).
  withTempIndex((env) => {
    const read = runGit(dir, ["read-tree", plan.targetTree], env)
    if (!read.ok) throw new Error(`git read-tree falhou: ${read.stderr.trim()}`)
    const out = runGit(dir, ["checkout-index", "-a", "-f"], env)
    if (!out.ok) throw new Error(`git checkout-index falhou: ${out.stderr.trim()}`)
  })
  // 3) Remove arquivos que não existiam no checkpoint (nunca toca em ignorados/.env/chaves).
  for (const f of plan.files) {
    if (f.status !== "A" || isSensitivePath(f.path)) continue
    try {
      const p = ensureAllowed(join(dir, f.path))
      if (statSync(p).isFile()) unlinkSync(p)
    } catch {}
  }
  return {
    ok: true,
    hash: plan.target.hash,
    short: plan.target.short,
    backup: { id: backup.id, hash: backup.hash, short: backup.hash.slice(0, 7) },
    lost: plan.files,
    branch: gitStatus(dir).branch,
    files: gitStatus(dir).files,
  }
}

type State = {
  proc: ChildProcess | null
  url: string | null
  dir: string | null
  command: string | null
  script: string | null
  error: string | null
  startedAt: number | null
  logs: string
}

const state: State = {
  proc: null,
  url: null,
  dir: null,
  command: null,
  script: null,
  error: null,
  startedAt: null,
  logs: "",
}

function snapshot() {
  return {
    running: !!state.proc,
    url: state.url,
    dir: state.dir,
    command: state.command,
    script: state.script,
    error: state.error,
    startedAt: state.startedAt,
    logs: state.logs.slice(-8000),
  }
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  })
}

function stop() {
  const proc = state.proc
  state.proc = null
  state.url = null
  if (proc?.pid) {
    const pid = proc.pid
    try {
      process.kill(-pid, "SIGTERM")
    } catch {
      try {
        proc.kill("SIGTERM")
      } catch {}
    }
    setTimeout(() => {
      try {
        process.kill(-pid, "SIGKILL")
      } catch {}
    }, 2000).unref()
  }
}

function safeToken(value: string) {
  const a = Buffer.from(value)
  const b = Buffer.from(TOKEN)
  return a.length === b.length && timingSafeEqual(a, b)
}

/** Valida Host, Origin e token. Retorna uma Response de erro ou null quando liberado. */
function guard(req: Request, url: URL): Response | null {
  const host = (req.headers.get("host") || "").toLowerCase()
  if (host !== ALLOWED_HOST) return json({ error: "Host não permitido." }, 403)
  const origin = req.headers.get("origin")
  const allowedOrigin = !!origin && APP_ORIGINS.has(origin)
  if (origin && !allowedOrigin) return json({ error: "Origin não permitida." }, 403)
  // A página do preview é servida a navegações do iframe (sem token, somente leitura).
  if (url.pathname === "/inspect" && req.method === "GET") return null
  const method = req.method.toUpperCase()
  if (method !== "GET" && method !== "HEAD" && !allowedOrigin) {
    return json({ error: "Origin obrigatória e permitida para esta operação." }, 403)
  }
  if (!safeToken(req.headers.get("x-workdev-token") || "")) {
    return json({ error: "Token ausente ou inválido." }, 401)
  }
  return null
}

function executableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false
    accessSync(path, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Launcher do sandbox. FALHA FECHADA: env definido inválido ou binário local ausente/sem X_OK recusa o preview. */
function sandboxLauncher(): { path?: string; error?: string } {
  const fromEnv = process.env.WORKDEV_SANDBOX_BIN
  if (fromEnv !== undefined) {
    if (!fromEnv.trim()) {
      return { error: "Isolamento indisponível: WORKDEV_SANDBOX_BIN está vazio. Rode ./start.sh ou aponte para .home/bin/landlock-run." }
    }
    if (!existsSync(fromEnv)) {
      return { error: `Isolamento indisponível: WORKDEV_SANDBOX_BIN aponta para um caminho inexistente (${fromEnv}).` }
    }
    if (!executableFile(fromEnv)) {
      return { error: `Isolamento indisponível: ${fromEnv} não tem permissão de execução.` }
    }
    return { path: fromEnv }
  }
  const local = resolve(import.meta.dir, "../.home/bin/landlock-run")
  if (!existsSync(local)) {
    return { error: "Isolamento indisponível: .home/bin/landlock-run não encontrado. Rode ./start.sh." }
  }
  if (!executableFile(local)) {
    return { error: `Isolamento indisponível: ${local} não tem permissão de execução. Rode ./start.sh.` }
  }
  return { path: local }
}

async function start(rawDir: string) {
  if (state.proc) throw new Error("Já existe um preview rodando — pare antes de iniciar outro.")
  const dir = ensureAllowed(rawDir)
  const pkgPath = resolve(dir, "package.json")
  if (!existsSync(pkgPath)) throw new Error(`package.json não encontrado em ${dir}`)
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: Record<string, string> }
  const scripts = pkg.scripts ?? {}
  const script = ["dev", "preview", "start"].find((k) => typeof scripts[k] === "string")
  if (!script) throw new Error(`Nenhum script dev/preview/start em ${pkgPath}`)
  const bun = process.env.BUN ?? "bun"
  const args = ["run", script]

  state.logs = ""
  state.error = null
  state.url = null
  state.dir = dir
  state.script = script
  state.command = `${bun} ${args.join(" ")}  (script "${script}")`
  state.startedAt = Date.now()

  // O processo do preview não recebe tokens/senhas/chaves do harness.
  // O dev server roda dentro do sandbox (Landlock): escrita só no projeto aberto,
  // sistema em leitura, sem $HOME real/.home e com ambiente limpo pelo launcher.
  const launcher = sandboxLauncher()
  if (!launcher.path) {
    throw new Error(launcher.error ?? "Isolamento indisponível.")
  }
  const proc = spawn(launcher.path, ["--root", projectRoot, "--", bun, ...args], {
    cwd: dir,
    env: { PATH: "/usr/local/bin:/usr/bin:/bin", WORKDEV_SANDBOX_ROOT: projectRoot },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  })
  state.proc = proc

  const append = (chunk: Buffer) => {
    const text = chunk.toString()
    state.logs = (state.logs + text).slice(-20000)
    const clean = text.replace(ANSI, "")
    const match = clean.match(URL_RE)
    if (match && !state.url) state.url = match[0]
  }
  proc.stdout?.on("data", append)
  proc.stderr?.on("data", append)
  proc.on("exit", (code, signal) => {
    state.logs = (state.logs + `\n[preview] processo encerrado (code=${code ?? "null"}, signal=${signal ?? "null"})\n`).slice(-20000)
    if (state.proc === proc) {
      state.proc = null
      state.url = null
    }
  })
  proc.on("error", (err) => {
    state.logs = (state.logs + `\n[preview] erro ao iniciar: ${err.message}\n`).slice(-20000)
  })

  for (let i = 0; i < 300; i++) {
    if (state.url) break
    if (!state.proc) throw new Error(`O preview saiu antes de publicar uma URL.\n${state.logs.slice(-1500)}`)
    await sleep(100)
  }
  if (!state.url) {
    stop()
    throw new Error(`Timeout aguardando a URL do dev server (30s).\n${state.logs.slice(-1500)}`)
  }
  return snapshot()
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url)
    if (url.pathname === "/health" || url.pathname === "/status" || url.pathname === "/logs" || url.pathname === "/inspect" || url.pathname === "/inspect/") {
      // segue abaixo
    }
    const blocked = guard(req, url)
    if (blocked) return blocked
    if (req.method === "OPTIONS") return new Response(null, { status: 204 })
    if (url.pathname === "/health") return json({ ok: true })
    if (url.pathname === "/status") return json({ ...snapshot(), projectRoot })
    if (url.pathname === "/logs") return json({ logs: state.logs.slice(-8000) })
    if (url.pathname === "/project" && req.method === "POST") {
      try {
        const body = (await req.json().catch(() => ({}))) as { dir?: string }
        if (!body.dir) return json({ error: "Informe { dir }." }, 400)
        return json({ ok: true, ...setProject(body.dir) })
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : String(e) }, 400)
      }
    }
    if (url.pathname === "/attachments/zip" && req.method === "POST") {
      try {
        const body = (await req.json().catch(() => ({}))) as { name?: unknown; data?: unknown }
        return json(unzipAttachment(body.name, body.data))
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : String(e) }, 400)
      }
    }
    if (url.pathname === "/projects/list") {
      try {
        return json(listProjects(url.searchParams.get("path") || ""))
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : String(e) }, 400)
      }
    }
    if (url.pathname === "/inspect" || url.pathname === "/inspect/") {
      if (!state.url) {
        return new Response("Nenhum preview rodando.", {
          status: 404,
          headers: { "content-type": "text/plain; charset=utf-8" },
        })
      }
      try {
        const target = new URL(state.url)
        const upstream = await fetch(target, { headers: { accept: "text/html" } })
        if (!upstream.ok) {
          return new Response(`O preview respondeu ${upstream.status}.`, { status: 502 })
        }
        const html = await upstream.text()
        const base = `<base href="${target.origin}/">`
        const config = `<script>window.__WORKDEV_APP_ORIGINS__=${JSON.stringify([...APP_ORIGINS])};</script>`
        const script = `${config}<script>${INSPECTOR_SCRIPT}</script>`
        const head = /<head[^>]*>/i.exec(html)
        const out = head
          ? html.slice(0, head.index + head[0].length) + base + script + html.slice(head.index + head[0].length)
          : base + script + html
        return new Response(out, {
          headers: {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
            "content-security-policy": `frame-ancestors ${[...APP_ORIGINS].join(" ")}`,
            "referrer-policy": "no-referrer",
          },
        })
      } catch (e) {
        return new Response(`Falha ao carregar o preview: ${e instanceof Error ? e.message : String(e)}`, {
          status: 502,
        })
      }
    }
    if (url.pathname === "/fs/list") {
      try {
        return json(listDir(url.searchParams.get("path") || ""))
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : String(e) }, 400)
      }
    }
    if (url.pathname === "/fs/read") {
      try {
        const p = url.searchParams.get("path")
        if (!p) return json({ error: "Informe ?path=" }, 400)
        return json(readText(p))
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : String(e) }, 400)
      }
    }
    if (url.pathname === "/fs/write" && req.method === "POST") {
      try {
        const body = (await req.json().catch(() => ({}))) as { path?: string; content?: string }
        if (!body.path || typeof body.content !== "string") {
          return json({ error: "Informe { path, content }." }, 400)
        }
        return json(writeText(body.path, body.content))
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : String(e) }, 400)
      }
    }
    if (url.pathname === "/agents") {
      try {
        if (req.method !== "GET") return json({ error: "Método não permitido." }, 405)
        return json({ agents: listAgentFiles() })
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : String(e) }, 400)
      }
    }
    if (url.pathname === "/agent") {
      try {
        if (req.method === "GET") {
          const name = url.searchParams.get("agent") || ""
          if (!AGENT_NAME.test(name)) return json({ error: "Agente inválido." }, 400)
          return json(readAgentFile(name))
        }
        if (req.method === "POST") {
          const body = await req.json().catch(() => ({}))
          const create = Boolean((body as { create?: unknown }).create)
          return json({ ok: true, agent: writeAgentFile(validateAgentInput(body, create), create) })
        }
        return json({ error: "Método não permitido." }, 405)
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : String(e) }, 400)
      }
    }
    if (url.pathname === "/agent-model") {
      try {
        const agent = url.searchParams.get("agent") || "revisor"
        if (req.method === "GET") return json(readAgentModel(agent))
        if (req.method === "POST") {
          const body = (await req.json().catch(() => ({}))) as { agent?: string; model?: string }
          if (typeof body.model !== "string") return json({ error: "Informe { agent, model } (string vazia = padrão)." }, 400)
          return json(writeAgentModel(body.agent || "revisor", body.model))
        }
        return json({ error: "Método não permitido." }, 405)
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : String(e) }, 400)
      }
    }
    if (url.pathname === "/routing") {
      try {
        if (req.method === "GET") return json(readRouting())
        if (req.method === "POST") {
          const body = await req.json().catch(() => ({}))
          return json({ ok: true, ...writeRouting(body) })
        }
        return json({ error: "Método não permitido." }, 405)
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : String(e) }, 400)
      }
    }
    if (url.pathname === "/lessons") {
      // Lições globais do Harness (arquivo lido como instrução em toda sessão).
      const lessons = resolve(HARNESS_DIR, ".home", "memory", "licoes.md")
      try {
        if (req.method === "GET") {
          const content = existsSync(lessons) ? readFileSync(lessons, "utf8") : ""
          return json({ content, path: lessons })
        }
        if (req.method === "POST") {
          const body = (await req.json().catch(() => ({}))) as { content?: unknown }
          if (typeof body.content !== "string") return json({ error: "Informe { content }." }, 400)
          mkdirSync(dirname(lessons), { recursive: true })
          writeFileSync(lessons, body.content)
          return json({ ok: true, path: lessons })
        }
        return json({ error: "Método não permitido." }, 405)
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : String(e) }, 400)
      }
    }
    if (url.pathname === "/usage" && req.method === "GET") {
      try {
        return json(await usageReport(projectRoot, url.searchParams.get("refresh") === "1"))
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : String(e) }, 500)
      }
    }
    if (url.pathname === "/curator" && req.method === "GET") {
      return json(curatorStatus())
    }
    if (url.pathname === "/curator/settings" && req.method === "POST") {
      try {
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
        const config = saveCuratorConfig(body)
        return json({ ok: true, config, status: curatorStatus() })
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : String(e) }, 400)
      }
    }
    if (url.pathname === "/curator/run" && req.method === "POST") {
      if (isCuratorRunning()) return json({ started: false, error: "o curador já está rodando" }, 409)
      const body = (await req.json().catch(() => ({}))) as { dryRun?: unknown }
      const dryRun = body.dryRun === true
      void runCurator({ trigger: dryRun ? "simulacao" : "manual", dryRun }).catch((e) =>
        console.warn("[curador] falhou:", String(e)),
      )
      return json({ started: true, dryRun })
    }
    if (url.pathname === "/queue" || url.pathname === "/queue/clear") {
      const base = "http://127.0.0.1:8791"
      try {
        if (url.pathname === "/queue" && req.method === "GET") {
          const r = await fetch(`${base}/api/queue`, { signal: AbortSignal.timeout(2000) })
          return json(await r.json(), r.status)
        }
        if (url.pathname === "/queue/clear" && req.method === "POST") {
          const r = await fetch(`${base}/api/queue/clear`, { method: "POST", signal: AbortSignal.timeout(2000) })
          return json(await r.json(), r.status)
        }
        return json({ error: "Método não permitido." }, 405)
      } catch {
        return json({ ok: false, error: "fila local fora do ar (porta 8791)" }, 503)
      }
    }
    if (url.pathname === "/cline/config" && req.method === "GET") {
      return json(clineConfig())
    }
    if (url.pathname === "/cline/chats" && req.method === "GET") {
      return json({ chats: listChats() })
    }
    if (url.pathname === "/cline/chats" && req.method === "POST") {
      try {
        const body = (await req.json().catch(() => ({}))) as { cwd?: string; title?: string }
        const cwd = ensureAllowed(body.cwd || projectRoot)
        if (!statSync(cwd).isDirectory()) throw new Error("Caminho do projeto inválido.")
        return json({ chat: createChat(cwd, body.title) }, 201)
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : String(e) }, 400)
      }
    }
    if (url.pathname === "/cline/messages" && req.method === "GET") {
      const res = chatMessages(url.searchParams.get("session") || "")
      if (!res) return json({ error: "Conversa do Cline não encontrada." }, 404)
      return json(res)
    }
    if (url.pathname === "/cline/prompt" && req.method === "POST") {
      try {
        const body = (await req.json().catch(() => ({}))) as {
          session?: string
          text?: string
          files?: { name?: string; uri?: string }[]
        }
        if (!body.session) return json({ error: "Informe { session, text }." }, 400)
        await promptChat(body.session, String(body.text ?? ""), Array.isArray(body.files) ? body.files : [])
        return json({ ok: true })
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : String(e) }, 400)
      }
    }
    if (url.pathname === "/cline/interrupt" && req.method === "POST") {
      try {
        const body = (await req.json().catch(() => ({}))) as { session?: string }
        if (!body.session) return json({ error: "Informe { session }." }, 400)
        return json({ ok: interruptChat(body.session) })
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : String(e) }, 400)
      }
    }
    if (url.pathname === "/cline/upload" && req.method === "GET") {
      const got = getUpload(url.searchParams.get("chat") || "", url.searchParams.get("name") || "")
      if (!got) return new Response("Anexo não encontrado.", { status: 404 })
      return new Response(got.data, {
        headers: { "content-type": got.type, "cache-control": "no-store", "x-content-type-options": "nosniff" },
      })
    }
    if (url.pathname === "/local/models" && req.method === "GET") {
      try {
        return json({ models: await localModels() })
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : String(e) }, 503)
      }
    }
    if (url.pathname === "/local/chats" && req.method === "GET") {
      return json({ chats: listLocalChats() })
    }
    if (url.pathname === "/local/chats" && req.method === "POST") {
      try {
        const body = (await req.json().catch(() => ({}))) as { cwd?: string; model?: string; title?: string }
        const cwd = ensureAllowed(body.cwd || projectRoot)
        if (!statSync(cwd).isDirectory()) throw new Error("Caminho do projeto inválido.")
        return json({ chat: createLocalChat(cwd, body.model, body.title) }, 201)
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : String(e) }, 400)
      }
    }
    if (url.pathname === "/local/messages" && req.method === "GET") {
      const res = localChatMessages(url.searchParams.get("session") || "")
      if (!res) return json({ error: "Conversa local não encontrada." }, 404)
      return json(res)
    }
    if (url.pathname === "/local/prompt" && req.method === "POST") {
      try {
        const body = (await req.json().catch(() => ({}))) as {
          session?: string
          text?: string
          files?: { name?: string; uri?: string }[]
        }
        if (!body.session) return json({ error: "Informe { session, text }." }, 400)
        await promptLocalChat(body.session, String(body.text ?? ""), Array.isArray(body.files) ? body.files : [])
        return json({ ok: true })
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : String(e) }, 400)
      }
    }
    if (url.pathname === "/local/interrupt" && req.method === "POST") {
      try {
        const body = (await req.json().catch(() => ({}))) as { session?: string }
        if (!body.session) return json({ error: "Informe { session }." }, 400)
        return json({ ok: interruptLocalChat(body.session) })
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : String(e) }, 400)
      }
    }
    if (url.pathname === "/local/model" && req.method === "POST") {
      try {
        const body = (await req.json().catch(() => ({}))) as { session?: string; model?: string }
        if (!body.session || typeof body.model !== "string") {
          return json({ error: "Informe { session, model }." }, 400)
        }
        if (!setChatModel(body.session, body.model)) return json({ error: "Conversa local não encontrada." }, 404)
        return json({ ok: true })
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : String(e) }, 400)
      }
    }
    if (url.pathname === "/local/upload" && req.method === "GET") {
      const got = getLocalUpload(url.searchParams.get("chat") || "", url.searchParams.get("name") || "")
      if (!got) return new Response("Anexo não encontrado.", { status: 404 })
      return new Response(got.data, {
        headers: { "content-type": got.type, "cache-control": "no-store", "x-content-type-options": "nosniff" },
      })
    }
    if (url.pathname === "/git/status") {
      try {
        return json(gitStatus(url.searchParams.get("dir")))
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : String(e) }, 400)
      }
    }
    if (url.pathname === "/git/log") {
      try {
        return json(gitLog(url.searchParams.get("dir")))
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : String(e) }, 400)
      }
    }
    if (url.pathname === "/git/diff") {
      try {
        return json(gitDiff(url.searchParams.get("dir")))
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : String(e) }, 400)
      }
    }
    if (url.pathname === "/git/checkpoint" && req.method === "POST") {
      try {
        const body = (await req.json().catch(() => ({}))) as { dir?: string; message?: string }
        return json(gitCheckpoint(body.dir, body.message || ""))
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : String(e) }, 400)
      }
    }
    if (url.pathname === "/git/rollback-preview" && req.method === "POST") {
      try {
        const body = (await req.json().catch(() => ({}))) as { dir?: string; hash?: string }
        if (!body.hash) return json({ error: "Informe { dir, hash }." }, 400)
        return json(gitRollbackPreview(body.dir, body.hash))
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : String(e) }, 400)
      }
    }
    if (url.pathname === "/git/rollback" && req.method === "POST") {
      try {
        const body = (await req.json().catch(() => ({}))) as { dir?: string; hash?: string; confirm?: boolean }
        if (!body.hash) return json({ error: "Informe { dir, hash, confirm }." }, 400)
        const result = gitRollback(body.dir, body.hash, body.confirm === true)
        return json(result, result.needsConfirm ? 409 : 200)
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : String(e) }, 400)
      }
    }
    if (url.pathname === "/start" && req.method === "POST") {
      try {
        const body = (await req.json().catch(() => ({}))) as { dir?: string }
        if (!body.dir) return json({ error: "Informe { dir } com o caminho absoluto do projeto." }, 400)
        return json(await start(body.dir))
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e)
        state.error = message
        return json({ error: message, ...snapshot() }, 400)
      }
    }
    if (url.pathname === "/stop" && req.method === "POST") {
      stop()
      return json(snapshot())
    }
    return json({ error: "Not found" }, 404)
  },
})

startCuratorScheduler()
console.log(`preview manager on http://127.0.0.1:${server.port}`)

process.on("SIGTERM", () => {
  killAllCline()
  killAllLocal()
  stop()
  process.exit(0)
})
process.on("SIGINT", () => {
  killAllCline()
  killAllLocal()
  stop()
  process.exit(0)
})
