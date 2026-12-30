/**
 * WorkDev Harness · curador de skills.
 *
 * Transforma lições (`.home/memory/licoes.md`) e uso de skills em habilidades
 * duráveis: cria/reescreve skills próprias em `skills/<nome>/SKILL.md`, aposenta
 * skills curadas sem uso e registra tudo em ledger + relatório.
 *
 * Segurança:
 *  - só altera skills criadas pelo próprio curador (`created_by: "curador"`);
 *    skills importadas/externas/do usuário nunca são reescritas nem arquivadas;
 *  - nunca apaga: retirar = mover para `skills/.archive/` (não carregada pelo engine);
 *  - backup de `skills/` antes de qualquer alteração (últimos 5);
 *  - toda escrita passa por ledger com sha256 antes/depois.
 *
 * Arquivos (fora do git):
 *  .home/memory/curator.json         configuração
 *  .home/memory/curator-state.json   estado/last_run/lições promovidas
 *  .home/memory/curator-ledger.jsonl ledger de ações
 *  .home/memory/curator-report.md    último relatório
 *  .home/memory/skill-usage.json     uso por skill (plugin aprendizad / curador)
 *  skills/.archive/                  skills arquivadas
 *  .home/backups/skills-curator/     backups
 *
 * Uso:
 *  bun curator/server.ts status
 *  bun curator/server.ts run
 *  bun curator/server.ts run --dry-run
 */
import { createHash } from "node:crypto"
import {
  appendFileSync,
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs"
import { basename, dirname, join, relative, resolve } from "node:path"

const HARNESS_DIR = process.env.WORKDEV_HARNESS_HOME?.trim() || resolve(import.meta.dir, "..")
const SKILLS_DIR = join(HARNESS_DIR, "skills")
const ARCHIVE_DIR = join(SKILLS_DIR, ".archive")
const MEMORY_DIR = join(HARNESS_DIR, ".home", "memory")
const USAGE_FILE = join(MEMORY_DIR, "skill-usage.json")
const CONFIG_FILE = join(MEMORY_DIR, "curator.json")
const STATE_FILE = join(MEMORY_DIR, "curator-state.json")
const LEDGER_FILE = join(MEMORY_DIR, "curator-ledger.jsonl")
const REPORT_FILE = join(MEMORY_DIR, "curator-report.md")
const LESSONS_FILE = join(MEMORY_DIR, "licoes.md")
const LOCK_FILE = join(MEMORY_DIR, "curator.lock")
const BACKUPS_DIR = join(HARNESS_DIR, ".home", "backups", "skills-curator")
const ENGINE_URL = process.env.OPENCODE_URL?.trim() || "http://127.0.0.1:4096"
const ENGINE_SECRET_FILE = join(HARNESS_DIR, ".home", "secrets", "engine-password")

const DAY_MS = 24 * 60 * 60 * 1000
const LOCK_STALE_MS = 15 * 60 * 1000
const MAX_SKILL_CHARS = 12000
const MAX_FILE_CHARS = 20000
const MAX_LESSONS_IN_PROMPT = 25
const MAX_MANAGED_IN_PROMPT = 8
const BACKUPS_KEPT = 5

export type CuratorConfig = {
  enabled: boolean
  intervalHours: number
  model: string
  staleAfterDays: number
  archiveAfterDays: number
  maxActions: number
}

const DEFAULT_CONFIG: CuratorConfig = {
  enabled: true,
  intervalHours: 24,
  model: "deepseek/deepseek-flash",
  staleAfterDays: 14,
  archiveAfterDays: 30,
  maxActions: 8,
}

type CuratorState = {
  last_run_at: string | null
  last_trigger: string | null
  last_model: string | null
  last_summary: string
  last_error: string | null
  last_duration_ms: number | null
  run_count: number
  /** lições que já viraram skill (hash → skill) */
  promoted_lessons: Record<string, string>
  /** lições já avaliadas pelo LLM (hash → data ISO), mesmo sem ação */
  reviewed_lessons: Record<string, string>
}

type UsageRecord = {
  use_count?: number
  first_used_at?: string
  last_used_at?: string
  created_at?: string
  created_by?: string
  pinned?: boolean
  state?: "active" | "stale" | "archived"
  archived_at?: string
  absorbed_into?: string
  patch_count?: number
  last_patched_at?: string
  description?: string
}

type UsageStore = Record<string, UsageRecord>

type SkillEntry = {
  id: string
  name: string
  description: string
  dir: string
  rel: string
  content: string
}

type LessonEntry = {
  index: number
  hash: string
  body: string
  raw: string
}

type ActionLog = {
  op: string
  skill: string
  reason?: string
  status: "aplicada" | "ignorada" | "simulada"
  detail?: string
}

type LedgerEntry = {
  id: string
  ts: string
  actor: "curator"
  action: string
  skill: string
  trigger: string
  model?: string
  reason?: string
  absorbed_into?: string
  before: { path: string; sha256: string }[]
  after: { path: string; sha256: string }[]
  lessons?: string[]
}

export type CuratorRunOptions = {
  trigger?: "manual" | "automatico" | "simulacao"
  dryRun?: boolean
}

export type CuratorRunResult = {
  ok: boolean
  dryRun: boolean
  summary: string
  report: string
  actions: number
  error?: string
}

let running = false
let schedulerTimers: ReturnType<typeof setTimeout>[] = []

// ---------- utilidades básicas ----------

const nowIso = () => new Date().toISOString()
const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`)
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex")
const normalize = (text: string) => text.replace(/\s+/g, " ").trim()

function readJson<T>(file: string, fallback: T): T {
  try {
    if (!existsSync(file)) return fallback
    return JSON.parse(readFileSync(file, "utf8")) as T
  } catch {
    return fallback
  }
}

function writeJson(file: string, value: unknown) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
}

// ---------- configuração ----------

function normalizeConfig(raw: Record<string, unknown>): CuratorConfig {
  const num = (v: unknown, fallback: number, min: number, max: number) => {
    const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN
    if (!Number.isFinite(n)) return fallback
    return Math.min(max, Math.max(min, Math.round(n)))
  }
  return {
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_CONFIG.enabled,
    intervalHours: num(raw.intervalHours, DEFAULT_CONFIG.intervalHours, 1, 720),
    model:
      typeof raw.model === "string" && raw.model.includes("/") && raw.model.trim().length <= 120
        ? raw.model.trim()
        : DEFAULT_CONFIG.model,
    staleAfterDays: num(raw.staleAfterDays, DEFAULT_CONFIG.staleAfterDays, 1, 90),
    archiveAfterDays: Math.max(
      num(raw.staleAfterDays, DEFAULT_CONFIG.staleAfterDays, 1, 90) + 1,
      num(raw.archiveAfterDays, DEFAULT_CONFIG.archiveAfterDays, 2, 365),
    ),
    maxActions: num(raw.maxActions, DEFAULT_CONFIG.maxActions, 0, 20),
  }
}

export function loadConfig(): CuratorConfig {
  return normalizeConfig(readJson<Record<string, unknown>>(CONFIG_FILE, {}))
}

export function saveConfig(patch: Record<string, unknown>): CuratorConfig {
  const current = loadConfig()
  const next = normalizeConfig({ ...current, ...patch })
  writeJson(CONFIG_FILE, next)
  return next
}

// ---------- estado / uso / lições ----------

function emptyState(): CuratorState {
  return {
    last_run_at: null,
    last_trigger: null,
    last_model: null,
    last_summary: "",
    last_error: null,
    last_duration_ms: null,
    run_count: 0,
    promoted_lessons: {},
    reviewed_lessons: {},
  }
}

function readState(): CuratorState {
  const raw = readJson<Partial<CuratorState>>(STATE_FILE, {})
  return {
    ...emptyState(),
    ...raw,
    promoted_lessons: raw.promoted_lessons && typeof raw.promoted_lessons === "object" ? raw.promoted_lessons : {},
    reviewed_lessons: raw.reviewed_lessons && typeof raw.reviewed_lessons === "object" ? raw.reviewed_lessons : {},
  }
}

function readUsage(): UsageStore {
  const raw = readJson<Record<string, unknown>>(USAGE_FILE, {})
  const out: UsageStore = {}
  for (const [id, record] of Object.entries(raw)) {
    if (record && typeof record === "object") out[id] = record as UsageRecord
  }
  return out
}

function readLessons(): LessonEntry[] {
  if (!existsSync(LESSONS_FILE)) return []
  const out: LessonEntry[] = []
  for (const line of readFileSync(LESSONS_FILE, "utf8").split(/\r?\n/)) {
    const m = /^\s*[-*]\s+(.+)$/.exec(line)
    if (!m) continue
    const raw = m[1].trim()
    const prefix = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC · [^—]+ — (.*)$/.exec(raw)
    const body = (prefix ? prefix[1] : raw).trim()
    if (body.length < 8) continue
    out.push({ index: out.length + 1, hash: sha256(normalize(body)).slice(0, 12), body, raw })
  }
  return out
}

// ---------- skills em disco ----------

function parseFrontmatter(content: string): { name: string; description: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content)
  const block = m ? m[1] : ""
  const field = (key: string) => {
    const line = new RegExp(`^${key}:\\s*(.+)$`, "m").exec(block)
    if (!line) return ""
    let value = line[1].trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      try {
        value = key === "description" && value.startsWith('"') ? (JSON.parse(value) as string) : value.slice(1, -1)
      } catch {
        value = value.slice(1, -1)
      }
    }
    return value
  }
  return { name: field("name"), description: field("description") }
}

function scanSkills(): SkillEntry[] {
  const out: SkillEntry[] = []
  const seen = new Set<string>()
  const walk = (dir: string, depth: number) => {
    if (depth > 6) return
    let entries: ReturnType<typeof readdirSync>
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "dist") continue
      const child = join(dir, entry.name)
      const skillFile = join(child, "SKILL.md")
      if (existsSync(skillFile)) {
        const id = basename(child)
        if (!seen.has(id)) {
          const content = readFileSync(skillFile, "utf8")
          const fm = parseFrontmatter(content)
          seen.add(id)
          out.push({
            id,
            name: fm.name || id,
            description: fm.description,
            dir: child,
            rel: relative(SKILLS_DIR, child).split("\\").join("/"),
            content,
          })
        }
      }
      walk(child, depth + 1)
    }
  }
  walk(SKILLS_DIR, 0)
  return out
}

function stripFrontmatter(content: string): string {
  return content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim()
}

function renderSkillMd(name: string, description: string, body: string): string {
  return `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${body.trim()}\n`
}

function fileHashes(dir: string): { path: string; sha256: string }[] {
  const out: { path: string; sha256: string }[] = []
  const walk = (current: string) => {
    let entries: ReturnType<typeof readdirSync>
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      if (!entry.isFile()) continue
      out.push({ path: relative(dir, full).split("\\").join("/"), sha256: sha256(readFileSync(full)) })
    }
  }
  walk(dir)
  return out.sort((a, b) => a.path.localeCompare(b.path))
}

// ---------- lock / backup / ledger ----------

function acquireLock(): boolean {
  mkdirSync(MEMORY_DIR, { recursive: true })
  const tryCreate = () => {
    try {
      const fd = openSync(LOCK_FILE, "wx")
      writeSync(fd, String(process.pid))
      closeSync(fd)
      return true
    } catch {
      return false
    }
  }
  if (tryCreate()) return true
  try {
    const age = Date.now() - statSync(LOCK_FILE).mtimeMs
    if (age > LOCK_STALE_MS) {
      rmSync(LOCK_FILE, { force: true })
      return tryCreate()
    }
  } catch {
    return tryCreate()
  }
  return false
}

function releaseLock() {
  try {
    rmSync(LOCK_FILE, { force: true })
  } catch {
    // nada
  }
}

function backupSkills(runId: string): string | null {
  try {
    const dir = join(BACKUPS_DIR, runId)
    cpSync(SKILLS_DIR, dir, {
      recursive: true,
      filter: (src) => !relative(SKILLS_DIR, src).split("\\").join("/").startsWith(".archive"),
    })
    const kept = readdirSync(BACKUPS_DIR)
      .filter((name) => statSync(join(BACKUPS_DIR, name)).isDirectory())
      .sort()
    for (const old of kept.slice(0, Math.max(0, kept.length - BACKUPS_KEPT))) {
      rmSync(join(BACKUPS_DIR, old), { recursive: true, force: true })
    }
    return dir
  } catch (e) {
    console.warn("[curador] backup falhou:", String(e))
    return null
  }
}

function appendLedger(entry: LedgerEntry) {
  mkdirSync(MEMORY_DIR, { recursive: true })
  appendFileSync(LEDGER_FILE, `${JSON.stringify(entry)}\n`)
}

// ---------- engine generate/text ----------

function enginePassword(): string {
  if (process.env.OPENCODE_PASSWORD?.trim()) return process.env.OPENCODE_PASSWORD.trim()
  try {
    return readFileSync(ENGINE_SECRET_FILE, "utf8").trim()
  } catch {
    return ""
  }
}

async function callEngineText(model: string, prompt: string): Promise<string> {
  const slash = model.indexOf("/")
  if (slash <= 0) throw new Error(`modelo inválido: ${model} (esperado provider/modelo)`)
  const password = enginePassword()
  if (!password) throw new Error("senha do engine não encontrada")
  // Os modelos do engine carregam em paralelo no boot (plugins de provedor); um 404
  // ModelNotFoundError logo após subir o engine é transitório — tenta de novo algumas vezes.
  let res: Response | null = null
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 20_000 * attempt))
    res = await fetch(
      `${ENGINE_URL}/api/experimental/generate/text?directory=${encodeURIComponent(HARNESS_DIR)}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
        },
        body: JSON.stringify({ prompt, model: { providerID: model.slice(0, slash), id: model.slice(slash + 1) } }),
        signal: AbortSignal.timeout(180_000),
      },
    )
    if (res.ok) break
    const raw = await res.text().catch(() => "")
    if (!raw.includes("ModelNotFoundError") || attempt === 3) throw new Error(`engine ${res.status}: ${clip(raw, 300)}`)
  }
  if (!res) throw new Error("engine sem resposta")
  const raw = await res.text()
  if (!res.ok) throw new Error(`engine ${res.status}: ${clip(raw, 300)}`)
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(`resposta do engine não é JSON: ${clip(raw, 200)}`)
  }
  const root = parsed as { data?: { text?: unknown }; text?: unknown }
  const text = root.data?.text ?? root.text
  if (typeof text !== "string") throw new Error("resposta do engine sem data.text")
  return text
}

// ---------- prompt do curador ----------

type PromptInput = {
  lessons: LessonEntry[]
  managed: SkillEntry[]
  catalog: SkillEntry[]
  usage: UsageStore
  maxActions: number
}

function buildPrompt(input: PromptInput): string {
  const lessons = input.lessons
    .map((l) => `${l.index}. [${l.hash}] ${l.body}`)
    .join("\n")
  const managed = input.managed.length
    ? input.managed
        .map((s) => {
          const u = input.usage[s.id] || {}
          return `### ${s.id} (usos: ${u.use_count ?? 0}, patches: ${u.patch_count ?? 0}, criada em: ${u.created_at ?? "?"})\n${s.description ? `descrição: ${s.description}\n` : ""}${clip(stripFrontmatter(s.content), 3500)}`
        })
        .join("\n\n")
    : "(nenhuma)"
  const managedIds = new Set(input.managed.map((s) => s.id))
  const catalog = input.catalog
    .filter((s) => !managedIds.has(s.id))
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((s) => {
      const uses = input.usage[s.id]?.use_count ?? 0
      return `- ${s.id}${uses > 0 ? ` (usos: ${uses})` : ""}: ${clip(s.description || "(sem descrição)", 110)}`
    })
    .join("\n")

  return `Você é o curador de skills do WorkDev Harness (um fork do OpenCode). A biblioteca são instruções procedurais reutilizáveis em skills/<nome>/SKILL.md, com frontmatter YAML (name, description) e corpo markdown. Skills são carregadas em todas as sessões — mantenha-as curtas, acionáveis e sem duplicar o que já existe.

Sua tarefa neste ciclo:
1. Ler as lições novas (aprendizados gravados pelo revisor, por agentes ou pelo usuário).
2. Comparar com o catálogo de skills existentes.
3. Decidir ações que transformem lições reutilizáveis em skills duráveis e melhorem skills criadas pelo curador:
   - create: nova skill quando a lição descreve um procedimento reutilizável que nenhuma skill existente cobre.
   - patch: reescrever o SKILL.md de uma skill criada pelo curador quando a lição corrige ou refina o procedimento.
   - add-file: adicionar arquivo de apoio (references/, templates/, scripts/, assets/) a uma skill criada pelo curador.
   - archive: aposentar skill criada pelo curador que ficou obsoleta ou foi absorvida por outra (nunca apague; apenas archive).

Regras:
- NUNCA proponha patch, add-file ou archive de skill fora de "Skills gerenciadas pelo curador".
- Não crie skill duplicada de uma existente; se a lição já está coberta, não faça nada.
- Lição específica de uma tarefa/arquivo/sessão (sem valor reutilizável) NÃO vira skill.
- Cada create/patch deve citar em "lessons" os índices das lições novas (1-based) que o justificam — pelo menos um índice.
- Skill nova: "name" em kebab-case (a-z, 0-9, hífen, 2–48 chars); "description" em uma frase (o índice de skills mostra só os primeiros 60 caracteres — coloque o essencial no começo); "content" é o corpo markdown, entre 200 e 6000 caracteres, com passos objetivos.
- Sem segredos, chaves, tokens, dados pessoais, caminhos absolutos de usuário nem detalhes de uma tarefa única.
- No máximo ${input.maxActions} ações.
- Responda APENAS com JSON válido (sem cercas de código), no formato:
{"summary":"resumo curto em português","actions":[{"op":"create","name":"...","description":"...","content":"...","lessons":[1],"reason":"..."},{"op":"patch","skill":"...","description":"opcional","content":"...","lessons":[2],"reason":"..."},{"op":"add-file","skill":"...","path":"references/exemplo.md","content":"...","reason":"..."},{"op":"archive","skill":"...","absorbed_into":"skill-existente","reason":"..."}]}

## Lições novas (não promovidas)
${lessons || "(nenhuma)"}

## Skills gerenciadas pelo curador (editáveis)
${managed}

## Catálogo de skills existentes (somente leitura)
${catalog || "(vazio)"}
`
}

// ---------- aplicação das ações ----------

type RawAction = Record<string, unknown>

function parseLlmJson(text: string): { summary: string; actions: RawAction[] } {
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim()
  const start = cleaned.indexOf("{")
  const end = cleaned.lastIndexOf("}")
  if (start < 0 || end <= start) throw new Error("resposta do curador não veio em JSON")
  const parsed = JSON.parse(cleaned.slice(start, end + 1)) as { summary?: unknown; actions?: unknown }
  const actions = Array.isArray(parsed.actions)
    ? parsed.actions.filter((a): a is RawAction => Boolean(a) && typeof a === "object")
    : []
  return { summary: typeof parsed.summary === "string" ? parsed.summary.trim() : "", actions }
}

function asString(value: unknown, max = 100000): string {
  return typeof value === "string" ? value.slice(0, max) : ""
}

function asStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((v): v is string => typeof v === "string").map((v) => v.trim()).filter(Boolean)
}

const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{1,47}$/
const SUPPORT_PATH_RE = /^(references|templates|scripts|assets)\/[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/

function archiveSkillDir(id: string, dryRun: boolean): string {
  const ts = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)
  let target = join(ARCHIVE_DIR, id)
  if (existsSync(target)) target = join(ARCHIVE_DIR, `${id}-${ts}`)
  if (!dryRun) {
    mkdirSync(ARCHIVE_DIR, { recursive: true })
    renameSync(join(SKILLS_DIR, id), target)
  }
  return relative(SKILLS_DIR, target).split("\\").join("/")
}

// ---------- execução ----------

export function isCuratorRunning(): boolean {
  return running
}

export async function runCurator(options: CuratorRunOptions = {}): Promise<CuratorRunResult> {
  const dryRun = Boolean(options.dryRun)
  const trigger = options.trigger || (dryRun ? "simulacao" : "manual")
  if (running) {
    return { ok: false, dryRun, summary: "curador já está rodando", report: "", actions: 0, error: "curador já está rodando" }
  }
  if (!acquireLock()) {
    return {
      ok: false,
      dryRun,
      summary: "outro processo do curador está rodando",
      report: "",
      actions: 0,
      error: "outro processo do curador está rodando",
    }
  }
  running = true
  const startedMs = Date.now()
  const startedAt = new Date(startedMs).toISOString()
  const runId = startedAt.replace(/[-:T]/g, "").slice(0, 14)
  const cfg = loadConfig()
  const state = readState()
  const usage = readUsage()
  const lessons = readLessons()
  const unpromoted = lessons.filter((l) => !state.reviewed_lessons[l.hash] && !state.promoted_lessons[l.hash])
  const actionsLog: ActionLog[] = []
  const transitions: { skill: string; from: string; to: string; anchor: string }[] = []
  const ledgerEntries: LedgerEntry[] = []
  let error: string | null = null
  let summary = ""
  let backupDir: string | null = null
  let mutated = false
  const model = cfg.model

  const ensureBackup = () => {
    if (dryRun || backupDir) return
    backupDir = backupSkills(runId)
  }

  try {
    // 1) transições determinísticas (stale / active / archive) — só skills do curador
    const skillsNow = scanSkills()
    const archiveCutoff = startedMs - cfg.archiveAfterDays * DAY_MS
    const staleCutoff = startedMs - cfg.staleAfterDays * DAY_MS
    for (const skill of skillsNow) {
      const record = usage[skill.id]
      if (!record || record.created_by !== "curador") continue
      if (skill.dir !== join(SKILLS_DIR, skill.id)) continue
      if (record.pinned) continue
      const anchor = [record.last_used_at, record.last_patched_at, record.created_at]
        .filter((v): v is string => Boolean(v))
        .sort()
        .pop()
      if (!anchor) continue
      const anchorMs = Date.parse(anchor)
      if (!Number.isFinite(anchorMs)) continue
      if (anchorMs <= archiveCutoff) {
        const from = record.state || "active"
        ensureBackup()
        const before = fileHashes(skill.dir)
        const archivedRel = archiveSkillDir(skill.id, dryRun)
        transitions.push({ skill: skill.id, from, to: "archived", anchor })
        if (!dryRun) {
          record.state = "archived"
          record.archived_at = startedAt
          const entry: LedgerEntry = {
            id: `${runId}-ledger-${ledgerEntries.length + 1}`,
            ts: startedAt,
            actor: "curator",
            action: "archive",
            skill: skill.id,
            trigger,
            model,
            reason: `sem uso/edição desde ${anchor} (archiveAfterDays=${cfg.archiveAfterDays})`,
            before,
            after: [],
          }
          appendLedger(entry)
          ledgerEntries.push(entry)
          mutated = true
          actionsLog.push({ op: "archive", skill: skill.id, status: "aplicada", detail: `→ ${archivedRel}` })
        } else {
          actionsLog.push({ op: "archive", skill: skill.id, status: "simulada", detail: `→ ${archivedRel}` })
        }
      } else if (anchorMs <= staleCutoff && (record.state || "active") !== "stale") {
        transitions.push({ skill: skill.id, from: record.state || "active", to: "stale", anchor })
        if (!dryRun) {
          record.state = "stale"
          mutated = true
          actionsLog.push({ op: "stale", skill: skill.id, status: "aplicada", detail: `âncora ${anchor}` })
        }
      } else if (anchorMs > staleCutoff && record.state === "stale") {
        transitions.push({ skill: skill.id, from: "stale", to: "active", anchor })
        if (!dryRun) {
          record.state = "active"
          mutated = true
          actionsLog.push({ op: "reactivate", skill: skill.id, status: "aplicada", detail: `âncora ${anchor}` })
        }
      }
    }

    // 2) pass LLM com as lições ainda não promovidas
    const skillsAfter = scanSkills()
    const managed = skillsAfter
      .filter((s) => {
        const r = usage[s.id]
        return r && r.created_by === "curador" && r.state !== "archived" && s.dir === join(SKILLS_DIR, s.id)
      })
      .sort((a, b) => {
        const ua = usage[a.id] || {}
        const ub = usage[b.id] || {}
        return (ub.last_used_at || ub.created_at || "").localeCompare(ua.last_used_at || ub.created_at || "")
      })
      .slice(0, MAX_MANAGED_IN_PROMPT)
    const promptLessons = unpromoted.slice(-MAX_LESSONS_IN_PROMPT)
    let planned = 0
    if (promptLessons.length > 0 && cfg.maxActions > 0) {
      const prompt = buildPrompt({ lessons: promptLessons, managed, catalog: skillsAfter, usage, maxActions: cfg.maxActions })
      const reply = await callEngineText(model, prompt)
      const parsedLlm = parseLlmJson(reply)
      summary = parsedLlm.summary
      const managedById = new Map<string, SkillEntry>()
      for (const s of scanSkills()) {
        const r = usage[s.id]
        if (r && r.created_by === "curador" && r.state !== "archived" && s.dir === join(SKILLS_DIR, s.id)) {
          managedById.set(s.id, s)
        }
      }
      const existingIds = new Set(scanSkills().map((s) => s.id))
      for (const action of parsedLlm.actions.slice(0, cfg.maxActions)) {
        const op = asString(action.op).trim()
        const reason = asString(action.reason, 400).trim() || undefined
        const cited = asStringList(action.lessons)
          .map((v) => Number(v))
          .filter((n): n is number => Number.isInteger(n) && n >= 1 && n <= promptLessons.length)
        const citedLessons = cited.map((n) => promptLessons[n - 1])

        if (op === "create") {
          const name = asString(action.name).trim()
          const description = normalize(asString(action.description))
          const body = stripFrontmatter(asString(action.content, MAX_SKILL_CHARS + 500))
          if (!SKILL_NAME_RE.test(name)) {
            actionsLog.push({ op, skill: name || "?", status: "ignorada", detail: "nome inválido", reason })
            continue
          }
          if (existingIds.has(name) || existsSync(join(SKILLS_DIR, name))) {
            actionsLog.push({ op, skill: name, status: "ignorada", detail: "já existe", reason })
            continue
          }
          if (description.length < 8 || description.length > 200) {
            actionsLog.push({ op, skill: name, status: "ignorada", detail: "descrição inválida (8–200)", reason })
            continue
          }
          if (body.length < 120 || body.length > MAX_SKILL_CHARS) {
            actionsLog.push({ op, skill: name, status: "ignorada", detail: "conteúdo inválido (120–12000 chars)", reason })
            continue
          }
          const dir = join(SKILLS_DIR, name)
          if (!dryRun) {
            ensureBackup()
            mkdirSync(dir, { recursive: true })
            writeFileSync(join(dir, "SKILL.md"), renderSkillMd(name, description, body))
            usage[name] = {
              created_by: "curador",
              created_at: startedAt,
              last_patched_at: startedAt,
              patch_count: 0,
              use_count: 0,
              state: "active",
              description,
            }
            existingIds.add(name)
            planned++
            const entry: LedgerEntry = {
              id: `${runId}-ledger-${ledgerEntries.length + 1}`,
              ts: startedAt,
              actor: "curator",
              action: "create",
              skill: name,
              trigger,
              model,
              reason,
              before: [],
              after: fileHashes(dir),
              lessons: citedLessons.map((l) => l.hash),
            }
            appendLedger(entry)
            ledgerEntries.push(entry)
            mutated = true
            for (const l of citedLessons) state.promoted_lessons[l.hash] = name
            actionsLog.push({ op, skill: name, status: "aplicada", reason })
          } else {
            actionsLog.push({ op, skill: name, status: "simulada", reason, detail: "criaria skills/" + name + "/SKILL.md" })
            for (const l of citedLessons) state.promoted_lessons[l.hash] = name
          }
          continue
        }

        if (op === "patch") {
          const skillId = asString(action.skill).trim()
          const current = managedById.get(skillId)
          if (!current) {
            actionsLog.push({ op, skill: skillId || "?", status: "ignorada", detail: "skill não gerenciada pelo curador", reason })
            continue
          }
          const body = stripFrontmatter(asString(action.content, MAX_SKILL_CHARS + 500))
          if (body.length < 120 || body.length > MAX_SKILL_CHARS) {
            actionsLog.push({ op, skill: skillId, status: "ignorada", detail: "conteúdo inválido (120–12000 chars)", reason })
            continue
          }
          const descriptionRaw = normalize(asString(action.description))
          const description =
            descriptionRaw.length >= 8 && descriptionRaw.length <= 200
              ? descriptionRaw
              : current.description
          if (!dryRun) {
            ensureBackup()
            const before = fileHashes(current.dir)
            writeFileSync(join(current.dir, "SKILL.md"), renderSkillMd(current.name, description, body))
            const record = usage[skillId] || { created_by: "curador", created_at: startedAt }
            record.description = description
            record.patch_count = (record.patch_count ?? 0) + 1
            record.last_patched_at = startedAt
            record.state = "active"
            usage[skillId] = record
            planned++
            const entry: LedgerEntry = {
              id: `${runId}-ledger-${ledgerEntries.length + 1}`,
              ts: startedAt,
              actor: "curator",
              action: "patch",
              skill: skillId,
              trigger,
              model,
              reason,
              before,
              after: fileHashes(current.dir),
              lessons: citedLessons.map((l) => l.hash),
            }
            appendLedger(entry)
            ledgerEntries.push(entry)
            mutated = true
            for (const l of citedLessons) state.promoted_lessons[l.hash] = skillId
            actionsLog.push({ op, skill: skillId, status: "aplicada", reason })
          } else {
            actionsLog.push({ op, skill: skillId, status: "simulada", reason })
            for (const l of citedLessons) state.promoted_lessons[l.hash] = skillId
          }
          continue
        }

        if (op === "add-file") {
          const skillId = asString(action.skill).trim()
          const current = managedById.get(skillId)
          const relPath = asString(action.path).trim().replace(/^\/+/, "")
          if (!current) {
            actionsLog.push({ op, skill: skillId || "?", status: "ignorada", detail: "skill não gerenciada pelo curador", reason })
            continue
          }
          if (!SUPPORT_PATH_RE.test(relPath) || relPath.split("/").some((p) => p === ".." || p === ".")) {
            actionsLog.push({ op, skill: skillId, status: "ignorada", detail: "caminho inválido", reason })
            continue
          }
          const content = asString(action.content, MAX_FILE_CHARS + 500)
          if (content.trim().length < 1 || content.length > MAX_FILE_CHARS) {
            actionsLog.push({ op, skill: skillId, status: "ignorada", detail: "conteúdo inválido", reason })
            continue
          }
          const target = join(current.dir, relPath)
          if (!resolve(target).startsWith(`${resolve(current.dir)}/`)) {
            actionsLog.push({ op, skill: skillId, status: "ignorada", detail: "fora da skill", reason })
            continue
          }
          if (!dryRun) {
            ensureBackup()
            const before = fileHashes(current.dir)
            mkdirSync(dirname(target), { recursive: true })
            writeFileSync(target, content)
            const record = usage[skillId] || { created_by: "curador", created_at: startedAt }
            record.patch_count = (record.patch_count ?? 0) + 1
            record.last_patched_at = startedAt
            record.state = "active"
            usage[skillId] = record
            planned++
            const entry: LedgerEntry = {
              id: `${runId}-ledger-${ledgerEntries.length + 1}`,
              ts: startedAt,
              actor: "curator",
              action: "write-file",
              skill: `${skillId}/${relPath}`,
              trigger,
              model,
              reason,
              before,
              after: fileHashes(current.dir),
              lessons: cited.map((n) => promptLessons[n - 1].hash),
            }
            appendLedger(entry)
            ledgerEntries.push(entry)
            mutated = true
            actionsLog.push({ op, skill: `${skillId}/${relPath}`, status: "aplicada", reason })
          } else {
            actionsLog.push({ op, skill: `${skillId}/${relPath}`, status: "simulada", reason })
          }
          continue
        }

        if (op === "archive") {
          const skillId = asString(action.skill).trim()
          const current = managedById.get(skillId)
          const absorbed = asString(action.absorbed_into).trim() || undefined
          if (!current) {
            actionsLog.push({ op, skill: skillId || "?", status: "ignorada", detail: "skill não gerenciada pelo curador", reason })
            continue
          }
          if (absorbed && (absorbed === skillId || !existingIds.has(absorbed))) {
            actionsLog.push({ op, skill: skillId, status: "ignorada", detail: "absorbed_into inválido", reason })
            continue
          }
          if (!dryRun) {
            ensureBackup()
            const before = fileHashes(current.dir)
            const archivedRel = archiveSkillDir(skillId, dryRun)
            const record = usage[skillId] || { created_by: "curador", created_at: startedAt }
            record.state = "archived"
            record.archived_at = startedAt
            if (absorbed) record.absorbed_into = absorbed
            usage[skillId] = record
            managedById.delete(skillId)
            planned++
            const entry: LedgerEntry = {
              id: `${runId}-ledger-${ledgerEntries.length + 1}`,
              ts: startedAt,
              actor: "curator",
              action: "archive",
              skill: skillId,
              trigger,
              model,
              reason,
              absorbed_into: absorbed,
              before,
              after: [],
            }
            appendLedger(entry)
            ledgerEntries.push(entry)
            mutated = true
            actionsLog.push({ op, skill: skillId, status: "aplicada", reason, detail: `→ ${archivedRel}` })
          } else {
            actionsLog.push({ op, skill: skillId, status: "simulada", reason })
          }
          continue
        }

        actionsLog.push({ op: op || "?", skill: "?", status: "ignorada", detail: "operação desconhecida" })
      }
      if (!summary) summary = planned > 0 ? `${planned} ação(ões) aplicada(s).` : "Nenhuma ação necessária."
      if (!dryRun) {
        for (const lesson of promptLessons) state.reviewed_lessons[lesson.hash] = startedAt
      }
    } else if (promptLessons.length === 0) {
      summary = "Nenhuma lição nova para promover."
    } else {
      summary = "Curador com maxActions=0: sem ações."
    }
  } catch (e) {
    error = e instanceof Error ? e.message : String(e)
    summary = `Falhou: ${error}`
    if (!dryRun) {
      state.last_error = error
    }
  } finally {
    running = false
    releaseLock()
  }

  const duration = Date.now() - startedMs
  if (!dryRun) {
    state.last_run_at = startedAt
    state.last_trigger = trigger
    state.last_model = model
    state.last_summary = summary
    state.last_error = error
    state.last_duration_ms = duration
    state.run_count += 1
    try {
      writeJson(STATE_FILE, state)
      writeJson(USAGE_FILE, usage)
    } catch (e) {
      console.warn("[curador] falha ao salvar estado/uso:", String(e))
    }
  }

  const report = buildReport({
    startedAt,
    trigger,
    dryRun,
    model,
    summary,
    error,
    cfg,
    unpromotedCount: unpromoted.length,
    totalSkills: scanSkills().length,
    actions: actionsLog,
    transitions,
    backupDir,
    durationMs: duration,
  })
  try {
    mkdirSync(MEMORY_DIR, { recursive: true })
    writeFileSync(REPORT_FILE, report)
  } catch (e) {
    console.warn("[curador] falha ao gravar relatório:", String(e))
  }
  void mutated
  return { ok: !error, dryRun, summary, report, actions: actionsLog.filter((a) => a.status === "aplicada").length, error: error ?? undefined }
}

type ReportInput = {
  startedAt: string
  trigger: string
  dryRun: boolean
  model: string
  summary: string
  error: string | null
  cfg: CuratorConfig
  unpromotedCount: number
  totalSkills: number
  actions: ActionLog[]
  transitions: { skill: string; from: string; to: string; anchor: string }[]
  backupDir: string | null
  durationMs: number
}

function buildReport(input: ReportInput): string {
  const lines: string[] = []
  lines.push(`# Curador de skills — ${input.startedAt}`)
  lines.push("")
  lines.push(`- modo: ${input.dryRun ? "simulação (nada foi gravado)" : "execução"} · gatilho: ${input.trigger}`)
  lines.push(`- modelo: ${input.model}`)
  lines.push(`- duração: ${(input.durationMs / 1000).toFixed(1)}s · skills no disco: ${input.totalSkills} · lições novas: ${input.unpromotedCount}`)
  lines.push(`- backup: ${input.backupDir ? relative(HARNESS_DIR, input.backupDir) : "não necessário"}`)
  lines.push(`- resumo: ${input.summary}`)
  if (input.error) lines.push(`- erro: ${input.error}`)
  lines.push("")
  lines.push("## Ações")
  if (input.actions.length === 0) lines.push("- (nada a fazer)")
  for (const a of input.actions) {
    const detail = [a.detail, a.reason ? `motivo: ${a.reason}` : ""].filter(Boolean).join(" · ")
    lines.push(`- [${a.status}] ${a.op} ${a.skill}${detail ? ` — ${detail}` : ""}`)
  }
  lines.push("")
  lines.push("## Transições de ciclo de vida")
  if (input.transitions.length === 0) lines.push("- (nenhuma)")
  for (const t of input.transitions) lines.push(`- ${t.skill}: ${t.from} → ${t.to} (âncora ${t.anchor})`)
  lines.push("")
  lines.push("## Configuração")
  lines.push(
    `- enabled=${input.cfg.enabled} · intervalo=${input.cfg.intervalHours}h · stale=${input.cfg.staleAfterDays}d · archive=${input.cfg.archiveAfterDays}d · maxActions=${input.cfg.maxActions}`,
  )
  lines.push("")
  return lines.join("\n")
}

// ---------- status ----------

export type CuratorStatus = {
  config: CuratorConfig
  state: CuratorState
  running: boolean
  report: string
  managed: {
    id: string
    description: string
    useCount: number
    patchCount: number
    state: string
    createdAt?: string
    lastUsedAt?: string
    lastPatchedAt?: string
  }[]
  totalSkills: number
  pendingLessons: number
  promotedLessons: number
  schedulerActive: boolean
}

export function curatorStatus(): CuratorStatus {
  const cfg = loadConfig()
  const state = readState()
  const usage = readUsage()
  const skills = scanSkills()
  const lessons = readLessons()
  const managed = skills
    .filter((s) => usage[s.id]?.created_by === "curador" && s.dir === join(SKILLS_DIR, s.id))
    .map((s) => {
      const u = usage[s.id] || {}
      return {
        id: s.id,
        description: s.description,
        useCount: u.use_count ?? 0,
        patchCount: u.patch_count ?? 0,
        state: u.state || "active",
        createdAt: u.created_at,
        lastUsedAt: u.last_used_at,
        lastPatchedAt: u.last_patched_at,
      }
    })
  return {
    config: cfg,
    state,
    running,
    report: existsSync(REPORT_FILE) ? readFileSync(REPORT_FILE, "utf8") : "",
    managed,
    totalSkills: skills.length,
    pendingLessons: lessons.filter((l) => !state.reviewed_lessons[l.hash] && !state.promoted_lessons[l.hash]).length,
    promotedLessons: Object.keys(state.promoted_lessons).length,
    schedulerActive: schedulerTimers.length > 0,
  }
}

// ---------- agendador ----------

function autoDue(): boolean {
  const cfg = loadConfig()
  if (!cfg.enabled || cfg.maxActions <= 0) return false
  const state = readState()
  const lessons = readLessons()
  const unpromoted = lessons.filter((l) => !state.reviewed_lessons[l.hash] && !state.promoted_lessons[l.hash])
  if (unpromoted.length === 0) return false
  const last = state.last_run_at ? Date.parse(state.last_run_at) : 0
  if (!Number.isFinite(last) || last <= 0) return true
  // Um ciclo que falhou (ex.: engine ainda subindo) tenta de novo em 10 min, sem esperar o intervalo normal.
  if (state.last_error) return Date.now() - last >= 10 * 60 * 1000
  return Date.now() - last >= cfg.intervalHours * 60 * 60 * 1000
}

export function startCuratorScheduler() {
  if (schedulerTimers.length > 0) return
  const tick = () => {
    if (running || !autoDue()) return
    void runCurator({ trigger: "automatico" }).catch((e) => console.warn("[curador] auto falhou:", String(e)))
  }
  // Dá tempo de o engine carregar plugins/modelos antes do primeiro ciclo automático.
  const first = setTimeout(tick, 180_000)
  const every = setInterval(tick, 5 * 60_000)
  first.unref?.()
  every.unref?.()
  schedulerTimers = [first, every]
}

if (import.meta.main) {
  const cmd = process.argv[2] || "status"
  if (cmd === "status") {
    console.log(JSON.stringify(curatorStatus(), null, 2))
  } else if (cmd === "run") {
    const dryRun = process.argv.includes("--dry-run")
    const result = await runCurator({ trigger: dryRun ? "simulacao" : "manual", dryRun })
    console.log(result.report || result.summary)
    process.exit(result.ok ? 0 : 1)
  } else {
    console.error("uso: bun curator/server.ts [status|run [--dry-run]]")
    process.exit(2)
  }
}
