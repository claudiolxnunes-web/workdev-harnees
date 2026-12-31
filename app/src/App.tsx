import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  agentConfig,
  api,
  cline,
  curator,
  local,
  files,
  git,
  preview,
  projects,
  routing,
  setDirectory,
  WORKSPACE,
  type AgentConfigFile,
  type AgentInfo,
  type AgentPermission,
  type ClineChatInfo,
  type CommandInfo,
  type CuratorConfig,
  type CuratorStatus,
  type LocalChatInfo,
  type LocalModelInfo,
  type FsEntry,
  type FsFile,
  type FsListing,
  type GitCommit,
  type GitStatus,
  type IntegrationInfo,
  type LocalQueueStatus,
  type McpServer,
  type ModelInfo,
  type ModelRef,
  type PermissionRequest,
  type PluginInfo,
  type PreviewStatus,
  type PromptFile,
  type RestoreFile,
  type RollbackPreview,
  type SelectedElement,
  type SessionInfo,
  type SkillInfo,
} from "./api"
import DOMPurify from "dompurify"
import { marked } from "marked"
import { UsagePane } from "./UsagePane"

const MODEL_STORAGE = "workdev.model"
const SESSION_STORAGE = "workdev.session"
const PROJECT_STORAGE = "workdev.project"
const AGENT_STORAGE = "workdev.agent"
const MAX_RIGHT_STORAGE = "workdev.rightMax"
// Funções do fluxo e o agente que as executa (o modelo de cada um fica no .md do agente).
const ROLE_AGENTS: { id: string; label: string }[] = [
  { id: "orquestrador", label: "Orquestrador" },
  { id: "planejador", label: "Planejador" },
  { id: "executor", label: "Executor" },
  { id: "revisor", label: "Revisor" },
]
// O preview é servido numa origem própria (porta 8790), separada do app (5273).
const PREVIEW_ORIGIN = "http://127.0.0.1:8790"
const MAX_ATTACH_BYTES = 20 * 1024 * 1024
// Conversas do Cline vivem num id próprio ("cline:<id>") e são servidas pelo preview.
const CLINE_PREFIX = "cline:"
const isClineSession = (id?: string | null): boolean => !!id && id.startsWith(CLINE_PREFIX)
// Conversa direta com modelo local (botão "Local"): id próprio ("local:<id>"),
// separada dos agentes do motor — fala direto com a fila local (8791).
const LOCAL_PREFIX = "local:"
const isLocalSession = (id?: string | null): boolean => !!id && id.startsWith(LOCAL_PREFIX)

type Capabilities = {
  skills: SkillInfo[]
  commands: CommandInfo[]
  plugins: PluginInfo[]
  mcp: McpServer[]
}

type LiveBlock = {
  messageID: string
  agent?: string
  model?: ModelRef
  reasoning: Record<number, string>
  text: Record<number, string>
}

type AttachmentKind = "image" | "video" | "audio" | "file"

type PendingAttachment = {
  id: string
  file: File
  kind: AttachmentKind
  previewUrl?: string
}

const modelKey = (m: { providerID: string; id: string }) => `${m.providerID}/${m.id}`

/** Converte a chave "provider/modelo" (como fica nos agents/*.md) num ModelRef do catálogo. */
function findModelByKey(models: ModelInfo[], key: string | null | undefined): ModelRef | null {
  if (!key) return null
  const found = models.find((m) => modelKey(m) === key)
  return found ? { providerID: found.providerID, id: found.id } : null
}

function pickDefaultModel(models: ModelInfo[]): ModelRef | null {
  if (models.length === 0) return null
  const saved = localStorage.getItem(MODEL_STORAGE)
  if (saved) {
    const found = models.find((m) => modelKey(m) === saved)
    if (found) return { providerID: found.providerID, id: found.id }
  }
  const preferred =
    models.find((m) => m.providerID === "deepseek" && m.id === "deepseek-flash") ??
    models.find((m) => m.providerID === "deepseek") ??
    models.find((m) => m.providerID === "ollama" && m.id === "qwen3:1.7b") ??
    models.find((m) => m.providerID === "ollama") ??
    models.find((m) => m.capabilities?.tools) ??
    models[0]
  return preferred ? { providerID: preferred.providerID, id: preferred.id } : null
}

function groupModels(models: ModelInfo[]): Map<string, ModelInfo[]> {
  const groups = new Map<string, ModelInfo[]>()
  for (const m of models) {
    const list = groups.get(m.providerID) ?? []
    list.push(m)
    groups.set(m.providerID, list)
  }
  return groups
}

function modelCostOf(m: ModelInfo | undefined): { input: number; output: number } {
  const c = m?.cost?.[0]
  return { input: c?.input ?? 0, output: c?.output ?? 0 }
}

function isFreeModel(m: ModelInfo): boolean {
  const c = modelCostOf(m)
  return c.input === 0 && c.output === 0
}

type CheckStatus = "ok" | "fail" | "testing"
type ModelCheck = { status: CheckStatus; error?: string; at?: number }
type ProviderCheck = ModelCheck & { model?: string }
type HealthState = { models: Record<string, ModelCheck>; providers: Record<string, ProviderCheck> }

const HEALTH_STORAGE = "workdev.modelHealth"
const HEALTH_TTL = 10 * 60 * 1000

function loadHealth(): HealthState {
  try {
    const raw = localStorage.getItem(HEALTH_STORAGE)
    if (!raw) return { models: {}, providers: {} }
    const parsed = JSON.parse(raw) as Partial<HealthState>
    const models: Record<string, ModelCheck> = {}
    for (const [k, v] of Object.entries(parsed.models ?? {})) {
      if (v && (v.status === "ok" || v.status === "fail")) models[k] = { status: v.status, error: v.error, at: v.at }
    }
    const providers: Record<string, ProviderCheck> = {}
    for (const [k, v] of Object.entries(parsed.providers ?? {})) {
      if (v && (v.status === "ok" || v.status === "fail")) {
        providers[k] = { status: v.status, error: v.error, at: v.at, model: v.model }
      }
    }
    return { models, providers }
  } catch {
    return { models: {}, providers: {} }
  }
}

function saveHealth(h: HealthState) {
  try {
    const strip = <T extends ModelCheck>(map: Record<string, T>) => {
      const out: Record<string, T> = {}
      for (const [k, v] of Object.entries(map)) if (v.status !== "testing") out[k] = v
      return out
    }
    localStorage.setItem(
      HEALTH_STORAGE,
      JSON.stringify({ models: strip(h.models), providers: strip(h.providers) }),
    )
  } catch {}
}

function checkSymbol(c?: ModelCheck): string {
  if (!c) return ""
  return c.status === "ok" ? "✓" : c.status === "fail" ? "✗" : "…"
}

function checkFresh(c?: ModelCheck, ttl = HEALTH_TTL): boolean {
  return !!c && c.status !== "testing" && Date.now() - (c.at ?? 0) < ttl
}

function modelOptionLabel(m: ModelInfo, health: HealthState): string {
  const sym = checkSymbol(health.models[modelKey(m)])
  return `${sym ? `${sym} ` : ""}${m.name || m.id}`
}

function providerOptionLabel(provider: string, health: HealthState): string {
  const sym = checkSymbol(health.providers[provider])
  return sym ? `${provider} ${sym}` : provider
}

function fmtPrice(n: number): string {
  if (n === 0) return "0"
  return n < 0.01 ? n.toFixed(4) : String(Number(n.toFixed(4)))
}

function fmtContext(n: number | undefined): string {
  if (!n) return "—"
  if (n >= 1_000_000) return `${(n / 1_000_000).toLocaleString("pt-BR", { maximumFractionDigits: 1 })}M`
  if (n >= 1000) return `${Math.round(n / 1000)}K`
  return String(n)
}

function fmtMoney(n: number): string {
  if (!n) return "US$ 0"
  return `US$ ${n < 1 ? n.toFixed(4) : n.toFixed(2)}`
}

function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  return `${Math.floor(s / 60)}min ${s % 60}s`
}

function attachmentKind(mime: string): AttachmentKind {
  if (mime.startsWith("image/")) return "image"
  if (mime.startsWith("video/")) return "video"
  if (mime.startsWith("audio/")) return "audio"
  return "file"
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error ?? new Error("falha ao ler o arquivo"))
    reader.readAsDataURL(file)
  })
}

function isZipAttachment(p: PendingAttachment) {
  const name = p.file.name.toLowerCase()
  const type = (p.file.type || "").toLowerCase()
  return name.endsWith(".zip") || type === "application/zip" || type === "application/x-zip-compressed"
}

function utf8Base64(text: string) {
  const bytes = new TextEncoder().encode(text)
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function filesFromMessage(message: any): PromptFile[] | undefined {
  const list = Array.isArray(message?.files) ? message.files : []
  const out: PromptFile[] = []
  for (const f of list) {
    if (!f) continue
    const extra = {
      ...(f.name ? { name: f.name } : {}),
      ...(typeof f.description === "string" ? { description: f.description } : {}),
    }
    // Anexos com source.uri (ex.: pasta extraída de um zip) têm prioridade: o data é uma cópia derivada.
    if (f.source?.type === "uri" && typeof f.source.uri === "string" && f.source.uri.trim() !== "") {
      out.push({ uri: f.source.uri, ...extra })
    } else if (typeof f.uri === "string" && f.uri.trim() !== "") {
      out.push({ uri: f.uri, ...extra })
    } else if (typeof f.data === "string" && f.data) {
      out.push({ uri: `data:${f.mime ?? "application/octet-stream"};base64,${f.data}`, ...extra })
    }
  }
  return out.length > 0 ? out : undefined
}

function agentRoleLabel(id: string | undefined): string {
  if (!id) return "—"
  return ROLE_AGENTS.find((r) => r.id === id)?.label ?? id
}

function shortValue(value: any, max = 90): string {
  const text = String(value ?? "").replace(/\s+/g, " ").trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function toolSummary(part: any): string {
  const input = part.state?.input ?? {}
  for (const key of ["command", "filePath", "path", "description", "url", "pattern", "query"]) {
    if (typeof input[key] === "string" && input[key]) return shortValue(input[key])
  }
  return ""
}

function FileTree({
  path,
  tree,
  expanded,
  openPath,
  depth,
  onToggleDir,
  onOpenFile,
}: {
  path: string
  tree: Record<string, FsEntry[]>
  expanded: Record<string, boolean>
  openPath?: string
  depth: number
  onToggleDir: (entry: FsEntry) => void
  onOpenFile: (entry: FsEntry) => void
}) {
  const entries = tree[path] ?? []
  return (
    <div className="tree-children">
      {entries.map((entry) =>
        entry.type === "dir" ? (
          <div key={entry.path}>
            <button
              className="tree-row"
              style={{ paddingLeft: 8 + depth * 12 }}
              onClick={() => onToggleDir(entry)}
            >
              <span className="tree-caret">{expanded[entry.path] ? "▾" : "▸"}</span>
              <span className="tree-name">{entry.name}/</span>
            </button>
            {expanded[entry.path] && (
              <FileTree
                path={entry.path}
                tree={tree}
                expanded={expanded}
                openPath={openPath}
                depth={depth + 1}
                onToggleDir={onToggleDir}
                onOpenFile={onOpenFile}
              />
            )}
          </div>
        ) : (
          <button
            key={entry.path}
            className={`tree-row file ${openPath === entry.path ? "active" : ""}`}
            style={{ paddingLeft: 8 + depth * 12 }}
            onClick={() => onOpenFile(entry)}
          >
            <span className="tree-caret">·</span>
            <span className="tree-name">{entry.name}</span>
          </button>
        ),
      )}
    </div>
  )
}

function resultText(state: any): string {
  if (!Array.isArray(state?.content)) return ""
  return state.content.map((c: any) => c.text ?? "").join("\n")
}

function ToolCard({ part }: { part: any }) {
  const state = part.state ?? {}
  const status = state.status ?? "pending"
  const result = resultText(state)
  const summary = toolSummary(part)
  return (
    <div className={`tool ${status === "error" ? "error" : ""} ${status === "running" ? "running" : ""}`}>
      <div className="tool-head">
        <span className="tool-name">⚙ {part.name}</span>
        {summary && <span className="tool-sum">{summary}</span>}
        <span className={`tool-status ${status}`}>{status}</span>
      </div>
      <details>
        <summary>detalhes</summary>
        <pre>{JSON.stringify(state.input ?? {}, null, 2)}</pre>
        {result && <pre className="tool-result">{result}</pre>}
        {state.error && <pre className="tool-err">{state.error.message ?? JSON.stringify(state.error)}</pre>}
      </details>
    </div>
  )
}

function Part({ part }: { part: any }) {
  if (part.type === "reasoning") {
    return (
      <details className="reasoning">
        <summary>raciocínio</summary>
        <pre>{part.text}</pre>
      </details>
    )
  }
  if (part.type === "text") {
    const html = DOMPurify.sanitize(marked.parse(part.text, { async: false }) as string)
    return <div className="text md" dangerouslySetInnerHTML={{ __html: html }} />
  }
  if (part.type === "tool") return <ToolCard part={part} />
  return (
    <details className="raw">
      <summary>{part.type}</summary>
      <pre>{JSON.stringify(part, null, 2)}</pre>
    </details>
  )
}

function elementContext(el: SelectedElement): string {
  const lines = [`[Elemento selecionado no preview: ${el.selector}]`]
  if (el.text) lines.push(`Texto: "${el.text}"`)
  if (el.attrs && Object.keys(el.attrs).length > 0) {
    lines.push(`Atributos: ${Object.entries(el.attrs).map(([k, v]) => `${k}="${v}"`).join(" ")}`)
  }
  if (el.html) lines.push(`HTML: ${el.html}`)
  if (el.styles && Object.keys(el.styles).length > 0) {
    lines.push(`Estilos: ${Object.entries(el.styles).map(([k, v]) => `${k}: ${v}`).join("; ")}`)
  }
  return lines.join("\n")
}

const NATIVE_TOOLS = [
  "read", "write", "edit", "patch", "shell", "glob", "grep", "skill", "subagent", "todo", "question", "webfetch",
  "websearch", "execute",
]

function mcpStatusLabel(status: unknown): string {
  const raw =
    typeof status === "string"
      ? status
      : status && typeof status === "object"
        ? String(
            (status as { status?: unknown; type?: unknown }).status ??
              (status as { status?: unknown; type?: unknown }).type ??
              "",
          )
        : ""
  if (!raw) return "desconhecido"
  const labels: Record<string, string> = {
    connected: "conectado",
    ready: "conectado",
    pending: "conectando",
    disabled: "desativado",
    failed: "falhou",
    "needs-auth": "precisa de login",
  }
  return labels[raw.toLowerCase()] ?? raw
}

function CapabilitiesPane({
  agents,
  models,
  caps,
  loading,
}: {
  agents: AgentInfo[]
  models: ModelInfo[]
  caps: Capabilities | null
  loading: boolean
}) {
  const localPlugins = useMemo(
    () => (caps?.plugins ?? []).filter((p) => p.source?.type !== "builtin"),
    [caps],
  )
  const builtinCount = (caps?.plugins.length ?? 0) - localPlugins.length
  const providerCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const m of models) counts.set(m.providerID, (counts.get(m.providerID) ?? 0) + 1)
    return [...counts.entries()]
  }, [models])

  return (
    <div className="caps-pane">
      {loading && <div className="hint">Carregando capacidades…</div>}
      <div className="caps-section">
        <h3>Agentes</h3>
        <div className="caps-list">
          {agents.map((a) => (
            <div key={a.id} className="caps-item">
              <span className="caps-name">{a.id}</span>
              <span className="caps-badge">{a.mode ?? "?"}</span>
              {a.description && <span className="caps-meta">{a.description}</span>}
            </div>
          ))}
        </div>
      </div>
      <div className="caps-section">
        <h3>Ferramentas (tools)</h3>
        <div className="caps-chips">
          {NATIVE_TOOLS.map((t) => (
            <span key={t} className="caps-chip">
              {t}
            </span>
          ))}
        </div>
        <p className="caps-hint">Tools nativas do motor + tools de plugins e servidores MCP conectados.</p>
      </div>
      <div className="caps-section">
        <h3>Skills</h3>
        {caps && caps.skills.length > 0 ? (
          <div className="caps-list">
            {caps.skills.map((s) => (
              <div key={s.id} className="caps-item">
                <span className="caps-name">{s.name || s.id}</span>
                {s.description && <span className="caps-meta">{s.description.slice(0, 140)}</span>}
              </div>
            ))}
          </div>
        ) : (
          <p className="caps-hint">
            {"Nenhuma skill encontrada. Coloque em harness/.home/config/opencode/skills/<id>/SKILL.md ou .opencode/skills/."}
          </p>
        )}
      </div>
      <div className="caps-section">
        <h3>Prompts / comandos</h3>
        {caps && caps.commands.length > 0 ? (
          <div className="caps-list">
            {caps.commands.map((c) => (
              <div key={c.name} className="caps-item">
                <span className="caps-name">/{c.name}</span>
                {c.description && <span className="caps-meta">{c.description}</span>}
              </div>
            ))}
          </div>
        ) : (
          <p className="caps-hint">
            {"Crie arquivos .md em harness/.home/config/opencode/commands/ ou .opencode/commands/."}
          </p>
        )}
      </div>
      <div className="caps-section">
        <h3>MCP</h3>
        {caps && caps.mcp.length > 0 ? (
          <div className="caps-list">
            {caps.mcp.map((m) => (
              <div key={m.name} className="caps-item">
                <span className="caps-name">{m.title || m.name}</span>
                <span className="caps-badge">{mcpStatusLabel(m.status)}</span>
              </div>
            ))}
          </div>
        ) : (
          <p className="caps-hint">
            {"Nenhum servidor MCP conectado. Configure em opencode.json na chave mcp.servers (type: local, command: [...])."}
          </p>
        )}
      </div>
      <div className="caps-section">
        <h3>Plugins</h3>
        {localPlugins.length > 0 ? (
          <div className="caps-list">
            {localPlugins.map((p) => (
              <div key={p.id ?? p.source?.path ?? "?"} className="caps-item">
                <span className="caps-name">{p.id || "(sem id)"}</span>
                <span className="caps-badge">{p.state?.status || "?"}</span>
                {p.source?.path && <span className="caps-meta">{p.source.path}</span>}
              </div>
            ))}
          </div>
        ) : (
          <p className="caps-hint">
            {"Coloque plugins .ts em harness/.home/config/opencode/plugins/ ou .opencode/plugins/."}
          </p>
        )}
        <p className="caps-hint">{builtinCount} plugin(s) embutido(s) do motor.</p>
      </div>
      <div className="caps-section">
        <h3>Modelos / provedores</h3>
        <div className="caps-chips">
          {providerCounts.map(([p, n]) => (
            <span key={p} className="caps-chip">
              {p} ({n})
            </span>
          ))}
        </div>
      </div>
      <p className="caps-hint">
        {"Config global: harness/.home/config/opencode (agents/, commands/, skills/, plugins/, opencode.json)."}
      </p>
    </div>
  )
}

const POPULAR_PROVIDERS = [
  "deepseek",
  "openai",
  "anthropic",
  "google",
  "openrouter",
  "groq",
  "mistral",
  "xai",
  "togetherai",
  "fireworks-ai",
  "cerebras",
  "cohere",
  "perplexity",
  "cloudflare-workers-ai",
  "cloudflare-ai-gateway",
  "azure",
  "amazon-bedrock",
  "google-vertex",
  "deepinfra",
  "siliconflow",
  "alibaba",
  "moonshotai",
  "zai",
  "minimax",
  "nvidia",
  "huggingface",
  "lmstudio",
  "opencode",
  "freellmapi",
  "9router",
]

function ProviderRow({
  provider,
  modelCount,
  onRefresh,
}: {
  provider: IntegrationInfo
  modelCount: number
  onRefresh: () => void
}) {
  const [open, setOpen] = useState(false)
  const [key, setKey] = useState("")
  const [answers, setAnswers] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState("")
  const [done, setDone] = useState("")
  const cred = provider.connections.find((c) => c.type === "credential" && c.method === "key")
  const env = provider.connections.find((c) => c.type === "env")
  const connected = provider.connections.length > 0
  const keyMethod = provider.methods.find((m) => m.type === "key")
  const fields = useMemo(() => (keyMethod?.form ?? []).filter((f) => !f.hidden), [keyMethod])
  const canKey = !!keyMethod
  const missingFields = fields.some((f) => f.required && !(answers[f.key] ?? "").trim())

  async function connect(e: React.FormEvent) {
    e.preventDefault()
    const value = key.trim()
    const answer: Record<string, string> = {}
    for (const f of fields) {
      const v = (answers[f.key] ?? "").trim()
      if (f.required && !v) {
        setErr(`Preencha: ${f.title || f.key}`)
        return
      }
      if (v) answer[f.key] = v
    }
    if (!value) return
    setBusy(true)
    setErr("")
    setDone("")
    try {
      await api.connectIntegrationKey(provider.id, value, answer)
      setKey("")
      setAnswers({})
      setOpen(false)
      setDone("Chave salva ✓")
      onRefresh()
    } catch (e) {
      setErr(String(e))
    } finally {
      setBusy(false)
    }
  }

  async function disconnect() {
    if (!cred?.id) return
    setBusy(true)
    setErr("")
    setDone("")
    try {
      await api.disconnectCredential(cred.id)
      setDone("Desconectado ✓")
      onRefresh()
    } catch (e) {
      setErr(String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="provider-item">
      <div className="provider-line">
        <span className="caps-name">{provider.name}</span>
        <span className="provider-id">{provider.id}</span>
        {connected && (
          <span className="caps-badge ok">
            {cred ? "conectado" : `via ambiente${env ? ` (${env.name})` : ""}`}
          </span>
        )}
        {modelCount > 0 && <span className="provider-count">{modelCount} modelo(s)</span>}
        <span className="provider-spacer" />
        {cred && (
          <button className="btn small" disabled={busy} onClick={disconnect}>
            {busy ? "…" : "Desconectar"}
          </button>
        )}
        {canKey && (
          <button
            className="btn small"
            onClick={() => {
              setOpen((v) => !v)
              setErr("")
              setDone("")
            }}
          >
            {open ? "Fechar" : cred ? "Trocar chave" : "Colocar chave"}
          </button>
        )}
      </div>
      {env && !cred && (
        <div className="provider-sub">
          Chave vinda da variável de ambiente {env.name} (definida no start.sh).
        </div>
      )}
      {open && canKey && (
        <form className="provider-key-form" onSubmit={connect} autoComplete="off">
          {fields.map((f) => (
            <label key={f.key} className="provider-field">
              <span>
                {f.title || f.key}
                {f.required ? " *" : ""}
              </span>
              {f.options && f.options.length > 0 ? (
                <select
                  className="provider-key-input"
                  value={answers[f.key] ?? ""}
                  onChange={(e) => setAnswers((a) => ({ ...a, [f.key]: e.target.value }))}
                  aria-label={f.title || f.key}
                >
                  <option value="">(escolher)</option>
                  {f.options.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  type="text"
                  className="provider-key-input"
                  placeholder={f.placeholder || f.key}
                  value={answers[f.key] ?? ""}
                  onChange={(e) => setAnswers((a) => ({ ...a, [f.key]: e.target.value }))}
                  aria-label={f.title || f.key}
                  spellCheck={false}
                />
              )}
              {f.description && <span className="provider-sub">{f.description}</span>}
            </label>
          ))}
          <input
            type="password"
            className="provider-key-input"
            placeholder={`Chave de API — ${provider.name}`}
            value={key}
            onChange={(e) => setKey(e.target.value)}
            autoComplete="new-password"
            spellCheck={false}
            aria-label={`Chave de API de ${provider.name}`}
          />
          <button className="btn primary small" type="submit" disabled={!key.trim() || missingFields || busy}>
            {busy ? "Salvando…" : "Salvar chave"}
          </button>
        </form>
      )}
      {done && <div className="provider-ok">{done}</div>}
      {err && <div className="preview-error">{err}</div>}
    </div>
  )
}

function ProvidersPane({
  integrations,
  models,
  loading,
  onRefresh,
  health,
  onTestProviders,
}: {
  integrations: IntegrationInfo[]
  models: ModelInfo[]
  loading: boolean
  onRefresh: () => void
  health: HealthState
  onTestProviders: () => void
}) {
  const [search, setSearch] = useState("")
  const [showAll, setShowAll] = useState(false)
  const modelCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const m of models) counts.set(m.providerID, (counts.get(m.providerID) ?? 0) + 1)
    return counts
  }, [models])
  const byId = useMemo(() => new Map(integrations.map((p) => [p.id, p])), [integrations])
  const connected = useMemo(() => integrations.filter((p) => p.connections.length > 0), [integrations])
  const query = search.trim().toLowerCase()
  const keyable = useMemo(
    () => integrations.filter((p) => p.methods.some((m) => m.type === "key")),
    [integrations],
  )
  const candidates = useMemo(() => {
    const open = keyable.filter((p) => p.connections.length === 0)
    if (query) {
      return open
        .filter((p) => p.id.toLowerCase().includes(query) || p.name.toLowerCase().includes(query))
        .sort((a, b) => a.name.localeCompare(b.name))
    }
    const popular = POPULAR_PROVIDERS.map((id) => byId.get(id)).filter(
      (p): p is IntegrationInfo => !!p && p.connections.length === 0,
    )
    if (!showAll) return popular
    const rest = open
      .filter((p) => !POPULAR_PROVIDERS.includes(p.id))
      .sort((a, b) => a.name.localeCompare(b.name))
    return [...popular, ...rest]
  }, [keyable, byId, query, showAll])
  const anyTesting = Object.values(health.providers).some((c) => c.status === "testing")
  const testedProviders = [...modelCounts.keys()].filter((p) => health.providers[p])

  return (
    <div className="caps-pane">
      {loading && <div className="hint">Carregando provedores…</div>}
      <div className="caps-section">
        <h3>Modelos liberados agora</h3>
        <div className="caps-chips">
          {[...modelCounts.entries()].map(([p, n]) => (
            <span key={p} className="caps-chip" title={health.providers[p]?.error ?? undefined}>
              {providerOptionLabel(p, health)} ({n})
            </span>
          ))}
        </div>
        <p className="caps-hint">
          Ao salvar a chave de um provedor, os modelos dele entram nesta lista na hora e ficam disponíveis no
          seletor de modelo e para os agentes.
        </p>
      </div>
      <div className="caps-section">
        <h3>Disponibilidade real dos provedores</h3>
        <p className="caps-hint">
          Testa um modelo representativo de cada provedor com um "ping" mínimo — custa poucos tokens e pode
          consumir cota grátis. Depois, os seletores mostram ✓ (respondeu) ou ✗ (falhou), com o erro no título da
          opção; o resultado fica guardado por 10 minutos.
        </p>
        <button
          className="btn primary small"
          onClick={onTestProviders}
          disabled={anyTesting || models.length === 0}
          title="Escolhe o modelo mais barato com tools de cada provedor e faz uma chamada mínima"
        >
          {anyTesting ? "Testando provedores…" : "Testar provedores"}
        </button>
        {testedProviders.length > 0 && (
          <div className="health-list">
            {testedProviders.map((p) => {
              const c = health.providers[p]
              return (
                <div key={p} className="health-row" title={c.error ?? undefined}>
                  <span className={c.status === "ok" ? "health-ok" : c.status === "testing" ? "health-testing" : "health-fail"}>
                    {checkSymbol(c)}
                  </span>
                  <strong>{byId.get(p)?.name ?? p}</strong>
                  <span className="provider-id">{p}</span>
                  {c.model && <span className="health-model">testado: {c.model}</span>}
                  {c.status === "fail" && c.error && (
                    <span className="health-error">{shortValue(c.error, 180)}</span>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>
      <div className="caps-section">
        <h3>Provedores conectados</h3>
        {connected.length > 0 ? (
          <div className="caps-list">
            {connected.map((p) => (
              <ProviderRow key={p.id} provider={p} modelCount={modelCounts.get(p.id) ?? 0} onRefresh={onRefresh} />
            ))}
          </div>
        ) : (
          <p className="caps-hint">Nenhum provedor conectado ainda — coloque uma chave abaixo.</p>
        )}
      </div>
      <div className="caps-section">
        <h3>Colocar chave de API</h3>
        <input
          className="provider-search"
          placeholder="Buscar provedor (openai, anthropic, google, openrouter…)"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <p className="caps-hint">
          A chave fica guardada no banco de credenciais do próprio motor (harness/.home/share), com permissão do
          seu usuário, e não é exibida de volta nem mostrada no chat.
        </p>
        <div className="caps-list">
          {candidates.map((p) => (
            <ProviderRow key={p.id} provider={p} modelCount={modelCounts.get(p.id) ?? 0} onRefresh={onRefresh} />
          ))}
        </div>
        {!query && (
          <button className="btn small provider-more" onClick={() => setShowAll((v) => !v)}>
            {showAll ? "Mostrar só os populares" : `Mostrar todos (${keyable.length})`}
          </button>
        )}
        {query && candidates.length === 0 && (
          <p className="caps-hint">Nenhum provedor com entrada por chave encontrado com esse nome.</p>
        )}
      </div>
    </div>
  )
}

const AGENT_MODES = [
  { value: "primary", label: "primary — agente da sessão" },
  { value: "subagent", label: "subagent — chamado por outro agente" },
  { value: "all", label: "all — sessão ou subagente" },
]
const AGENT_ACTIONS = ["edit", "shell", "subagent", "read", "glob", "grep", "webfetch", "arquivos_*"]

type AgentPermissionDraft = {
  action: string
  resource: string
  effect: AgentPermission["effect"]
  comment: string
}

function AgentEditor({
  agent,
  models,
  health,
  onCheckModel,
  creating,
  onSaved,
  onCancel,
}: {
  agent: AgentConfigFile
  models: ModelInfo[]
  health: HealthState
  onCheckModel: (key: string, force?: boolean) => void
  creating?: boolean
  onSaved: (agent: AgentConfigFile) => void
  onCancel?: () => void
}) {
  const [draft, setDraft] = useState(() => ({
    name: agent.name,
    description: agent.description,
    mode: agent.mode || "subagent",
    model: agent.model ?? "",
    permissions: agent.permissions.map(
      (p): AgentPermissionDraft => ({
        action: p.action,
        resource: p.resource,
        effect: p.effect,
        comment: p.comment ?? "",
      }),
    ),
    prompt: agent.prompt,
  }))
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null)
  const groups = useMemo(() => groupModels(models), [models])
  const check = draft.model ? health.models[draft.model] : undefined
  const set = (patch: Partial<typeof draft>) => setDraft((d) => ({ ...d, ...patch }))
  const setRule = (index: number, patch: Partial<AgentPermissionDraft>) =>
    setDraft((d) => ({
      ...d,
      permissions: d.permissions.map((rule, i) => (i === index ? { ...rule, ...patch } : rule)),
    }))

  async function save() {
    setBusy(true)
    setNote(null)
    try {
      const name = draft.name.trim()
      if (!/^[a-z0-9_-]{1,40}$/.test(name)) throw new Error("Nome inválido (use a-z, 0-9, _ ou -, até 40).")
      const permissions: AgentPermission[] = draft.permissions
        .filter((r) => r.action.trim() || r.resource.trim() || r.comment.trim())
        .map((r) => ({
          action: r.action.trim(),
          resource: r.resource.trim(),
          effect: r.effect,
          ...(r.comment.trim() ? { comment: r.comment.trim() } : {}),
        }))
      if (permissions.some((r) => !r.action || !r.resource)) {
        throw new Error("Cada permissão precisa de action e resource.")
      }
      const saved = await agentConfig.save({
        name,
        description: draft.description.trim(),
        mode: draft.mode,
        model: draft.model,
        permissions,
        prompt: draft.prompt,
        ...(creating ? { create: true } : {}),
      })
      setNote({ ok: true, text: "Salvo ✓ — o motor recarrega o agente na hora." })
      onSaved(saved.agent)
    } catch (e) {
      setNote({ ok: false, text: String(e) })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="agent-editor">
      <div className="agent-editor-head">
        <strong>{creating ? "Novo agente" : draft.name}</strong>
        {!creating && <span className="agent-path">agents/{draft.name}.md</span>}
        <span className="provider-spacer" />
        {onCancel && (
          <button type="button" className="btn small" onClick={onCancel} disabled={busy}>
            Cancelar
          </button>
        )}
        <button type="button" className="btn primary small" onClick={save} disabled={busy}>
          {busy ? "Salvando…" : "Salvar agente"}
        </button>
      </div>
      {creating && (
        <label className="agent-field">
          <span>Nome (vira o arquivo agents/nome.md)</span>
          <input
            className="agent-input"
            value={draft.name}
            onChange={(e) => set({ name: e.target.value })}
            placeholder="ex.: pesquisador"
            spellCheck={false}
          />
        </label>
      )}
      <label className="agent-field">
        <span>Descrição</span>
        <input
          className="agent-input"
          value={draft.description}
          onChange={(e) => set({ description: e.target.value })}
          placeholder="O que este agente faz (uma linha, aparece em Capacidades)"
        />
      </label>
      <div className="agent-row">
        <label className="agent-field">
          <span>Modo</span>
          <select className="agent-input" value={draft.mode} onChange={(e) => set({ mode: e.target.value })}>
            {AGENT_MODES.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
        <label className="agent-field">
          <span>Modelo</span>
          <div className="model-with-test">
            <select
              className="agent-input"
              value={draft.model}
              onChange={(e) => {
                const next = e.target.value
                set({ model: next })
                if (next) onCheckModel(next)
              }}
            >
              <option value="">(padrão do motor)</option>
              {[...groups.entries()].map(([provider, list]) => (
                <optgroup key={provider} label={providerOptionLabel(provider, health)}>
                  {list.map((m) => (
                    <option key={modelKey(m)} value={modelKey(m)} title={health.models[modelKey(m)]?.error}>
                      {modelOptionLabel(m, health)}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
            <button
              type="button"
              className="btn small"
              disabled={!draft.model || check?.status === "testing"}
              onClick={() => draft.model && onCheckModel(draft.model, true)}
              title="Faz uma chamada mínima ao modelo pelo motor para ver se ele responde"
            >
              {check?.status === "testing" ? "Testando…" : "Testar"}
            </button>
          </div>
          {draft.model && (
            <span
              className={
                check?.status === "ok"
                  ? "health-ok"
                  : check?.status === "fail"
                    ? "health-fail"
                    : "health-testing"
              }
              title={check?.error}
            >
              {!check
                ? "ainda não testado"
                : check.status === "testing"
                  ? "testando…"
                  : check.status === "ok"
                    ? "✓ disponível"
                    : `✗ indisponível — ${shortValue(check.error ?? "erro", 140)}`}
            </span>
          )}
        </label>
      </div>
      <label className="agent-field">
        <span>Prompt (instruções do agente)</span>
        <textarea
          className="agent-prompt"
          value={draft.prompt}
          onChange={(e) => set({ prompt: e.target.value })}
          rows={16}
          spellCheck={false}
        />
      </label>
      <div className="agent-field">
        <div className="agent-perms-head">
          <span>Permissões — a última regra que combina com a ação vale</span>
          <button
            type="button"
            className="btn small"
            onClick={() =>
              setDraft((d) => ({
                ...d,
                permissions: [...d.permissions, { action: "", resource: "*", effect: "ask", comment: "" }],
              }))
            }
          >
            + Regra
          </button>
        </div>
        {draft.permissions.length === 0 && (
          <span className="caps-hint">Sem regras próprias — herda as permissões padrão do motor.</span>
        )}
        {draft.permissions.map((rule, i) => (
          <div className="agent-perm-row" key={i}>
            <input
              className="agent-input"
              list="agent-permission-actions"
              placeholder="action (ex.: shell)"
              value={rule.action}
              onChange={(e) => setRule(i, { action: e.target.value })}
              spellCheck={false}
            />
            <input
              className="agent-input"
              placeholder='resource (ex.: "*" ou "*secret*")'
              value={rule.resource}
              onChange={(e) => setRule(i, { resource: e.target.value })}
              spellCheck={false}
            />
            <select
              className="agent-input agent-perm-effect"
              value={rule.effect}
              onChange={(e) => setRule(i, { effect: e.target.value as AgentPermission["effect"] })}
            >
              <option value="allow">allow</option>
              <option value="ask">ask</option>
              <option value="deny">deny</option>
            </select>
            <input
              className="agent-input"
              placeholder="comentário (opcional)"
              value={rule.comment}
              onChange={(e) => setRule(i, { comment: e.target.value })}
            />
            <button
              type="button"
              className="btn small"
              title="Remover regra"
              onClick={() =>
                setDraft((d) => ({ ...d, permissions: d.permissions.filter((_, j) => j !== i) }))
              }
            >
              ✕
            </button>
          </div>
        ))}
        <datalist id="agent-permission-actions">
          {AGENT_ACTIONS.map((action) => (
            <option key={action} value={action} />
          ))}
        </datalist>
      </div>
      {note && <div className={note.ok ? "memory-note" : "preview-error"}>{note.text}</div>}
    </div>
  )
}

function AgentsPane({
  models,
  onChanged,
  health,
  onCheckModel,
  refreshSignal,
}: {
  models: ModelInfo[]
  onChanged: (name: string, model: string | null) => void
  health: HealthState
  onCheckModel: (key: string, force?: boolean) => void
  refreshSignal?: number
}) {
  const [list, setList] = useState<AgentConfigFile[] | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState("")
  const [reloadToken, setReloadToken] = useState(0)
  const [flash, setFlash] = useState("")

  useEffect(() => {
    let cancelled = false
    setError("")
    agentConfig
      .list()
      .then((agents) => {
        if (cancelled) return
        setList(agents)
        setSelected((cur) => {
          if (cur && agents.some((a) => a.name === cur)) return cur
          return agents.find((a) => a.name === "orquestrador")?.name ?? agents[0]?.name ?? null
        })
      })
      .catch((e) => {
        if (!cancelled) setError(String(e))
      })
    return () => {
      cancelled = true
    }
  }, [reloadToken, refreshSignal])

  const current = list?.find((a) => a.name === selected) ?? null

  return (
    <div className="agents-pane">
      {error && <div className="preview-error">{error}</div>}
      {flash && <div className="memory-note">{flash}</div>}
      <div className="agent-rail">
        {(list ?? []).map((a) => (
          <button
            key={a.name}
            type="button"
            className={`agent-tab ${!creating && selected === a.name ? "active" : ""}`}
            onClick={() => {
              setCreating(false)
              setSelected(a.name)
            }}
          >
            {a.name}
          </button>
        ))}
        <button
          type="button"
          className={`agent-tab agent-new ${creating ? "active" : ""}`}
          onClick={() => setCreating(true)}
        >
          + Novo
        </button>
        <span className="provider-spacer" />
        <button type="button" className="btn small" onClick={() => setReloadToken((n) => n + 1)}>
          Recarregar
        </button>
      </div>
      {list === null && !error ? (
        <span className="caps-hint">Carregando agentes…</span>
      ) : creating ? (
        <AgentEditor
          key="novo-agente"
          agent={{ name: "", description: "", mode: "subagent", model: null, permissions: [], prompt: "" }}
          models={models}
          health={health}
          onCheckModel={onCheckModel}
          creating
          onSaved={(saved) => {
            setCreating(false)
            setSelected(saved.name)
            setFlash(`Agente "${saved.name}" salvo ✓ — o motor recarrega na hora.`)
            setList((prev) =>
              [...(prev ?? []).filter((a) => a.name !== saved.name), saved].sort((a, b) =>
                a.name.localeCompare(b.name),
              ),
            )
            onChanged(saved.name, saved.model)
            setReloadToken((n) => n + 1)
          }}
          onCancel={() => setCreating(false)}
        />
      ) : current ? (
        <AgentEditor
          key={`${current.name}:${current.model ?? ""}`}
          agent={current}
          models={models}
          health={health}
          onCheckModel={onCheckModel}
          onSaved={(saved) => {
            setList((prev) => (prev ?? []).map((a) => (a.name === saved.name ? saved : a)))
            setFlash(`Agente "${saved.name}" salvo ✓ — o motor recarrega na hora.`)
            onChanged(saved.name, saved.model)
          }}
        />
      ) : (
        <div className="caps-hint">Nenhum agente em .home/config/opencode/agents.</div>
      )}
      <div className="role-hint">
        As mudanças gravam em .home/config/opencode/agents/&lt;nome&gt;.md e o motor recarrega o agente na hora.
        Campos do arquivo que não aparecem aqui (ex.: request) são preservados.
      </div>
    </div>
  )
}

function RoutingPane({
  models,
  sessions,
  roleModels,
  onChangeRoleModel,
  fallbacks,
  onChangeFallbacks,
  health,
  onCheckModel,
}: {
  models: ModelInfo[]
  sessions: SessionInfo[]
  roleModels: Record<string, string>
  onChangeRoleModel: (agent: string, model: string) => void
  fallbacks: Record<string, string[]>
  onChangeFallbacks: (next: Record<string, string[]>) => void
  health: HealthState
  onCheckModel: (key: string, force?: boolean) => void
}) {
  const draftFrom = (source: Record<string, string[]>) =>
    Object.fromEntries(
      ROLE_AGENTS.map(({ id }) => [
        id,
        [source[id]?.[0] ?? "", source[id]?.[1] ?? "", source[id]?.[2] ?? ""],
      ]),
    ) as Record<string, string[]>
  const [draft, setDraft] = useState<Record<string, string[]>>(() => draftFrom(fallbacks))
  useEffect(() => {
    setDraft(draftFrom(fallbacks))
  }, [fallbacks])
  const [savingFallback, setSavingFallback] = useState(false)
  const [fallbackNote, setFallbackNote] = useState("")
  const [search, setSearch] = useState("")
  const [onlyTools, setOnlyTools] = useState(true)
  const [freeOnly, setFreeOnly] = useState(false)
  const [limit, setLimit] = useState(40)

  const groups = useMemo(() => groupModels(models), [models])
  const byKey = useMemo(() => new Map(models.map((m) => [modelKey(m), m])), [models])

  const spend = useMemo(() => {
    const byAgent = new Map<string, number>()
    let total = 0
    for (const s of sessions) {
      const c = typeof s.cost === "number" ? s.cost : 0
      total += c
      const a = s.agent || "outros"
      byAgent.set(a, (byAgent.get(a) ?? 0) + c)
    }
    const children = new Map<string, SessionInfo[]>()
    for (const s of sessions) {
      if (!s.parentID) continue
      const arr = children.get(s.parentID) ?? []
      arr.push(s)
      children.set(s.parentID, arr)
    }
    const subtree = (s: SessionInfo, seen: Set<string>): { cost: number; runs: number } => {
      if (seen.has(s.id)) return { cost: 0, runs: 0 }
      seen.add(s.id)
      let cost = typeof s.cost === "number" ? s.cost : 0
      let runs = 1
      for (const c of children.get(s.id) ?? []) {
        const r = subtree(c, seen)
        cost += r.cost
        runs += r.runs
      }
      return { cost, runs }
    }
    const roots = sessions
      .filter((s) => !s.parentID)
      .map((s) => ({ session: s, ...subtree(s, new Set()) }))
      .filter((r) => r.cost > 0 || r.runs > 1)
      .sort((a, b) => b.cost - a.cost)
    return { total, byAgent, roots }
  }, [sessions])

  const catalog = useMemo(() => {
    const q = search.trim().toLowerCase()
    return models
      .filter((m) => m.enabled !== false)
      .filter((m) => (onlyTools ? m.capabilities?.tools === true : true))
      .filter((m) => (freeOnly ? isFreeModel(m) : true))
      .filter(
        (m) => !q || `${m.providerID}/${m.id} ${m.name ?? ""} ${m.family ?? ""}`.toLowerCase().includes(q),
      )
      .sort((a, b) => {
        const ca = modelCostOf(a)
        const cb = modelCostOf(b)
        const pa = ca.input + ca.output
        const pb = cb.input + cb.output
        if (pa !== pb) return pa - pb
        return `${a.providerID}/${a.id}`.localeCompare(`${b.providerID}/${b.id}`)
      })
  }, [models, search, onlyTools, freeOnly])

  const setSlot = (role: string, index: number, value: string) => {
    setFallbackNote("")
    setDraft((prev) => {
      const arr = [prev[role]?.[0] ?? "", prev[role]?.[1] ?? "", prev[role]?.[2] ?? ""]
      arr[index] = value
      return { ...prev, [role]: arr }
    })
  }

  async function saveFallbacks() {
    setSavingFallback(true)
    setFallbackNote("")
    try {
      const clean: Record<string, string[]> = {}
      for (const { id } of ROLE_AGENTS) {
        const primary = roleModels[id] ?? ""
        const seen = new Set<string>()
        const chain: string[] = []
        for (const item of draft[id] ?? []) {
          const key = item.trim()
          if (!key || key === primary || seen.has(key)) continue
          seen.add(key)
          chain.push(key)
        }
        if (chain.length) clean[id] = chain
      }
      const r = await routing.save(clean)
      onChangeFallbacks(r.fallbacks ?? clean)
      setFallbackNote("salvo ✓")
    } catch (e) {
      setFallbackNote(String(e))
    } finally {
      setSavingFallback(false)
    }
  }

  const modelOptions = (
    value: string,
    onChange: (key: string) => void,
    placeholder: string,
    label: string,
    key?: string,
  ) => (
    <select
      key={key}
      className="model-select"
      value={value}
      onChange={(e) => {
        const next = e.target.value
        onChange(next)
        if (next) onCheckModel(next)
      }}
      aria-label={label}
    >
      <option value="">{placeholder}</option>
      {[...groups.entries()].map(([provider, list]) => (
        <optgroup key={provider} label={providerOptionLabel(provider, health)}>
          {list.map((m) => (
            <option key={modelKey(m)} value={modelKey(m)} title={health.models[modelKey(m)]?.error}>
              {modelOptionLabel(m, health)}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  )

  const roleCards = ROLE_AGENTS.map(({ id, label }) => ({
    id,
    label,
    cost: spend.byAgent.get(id) ?? 0,
  })).filter((r) => r.cost > 0)
  const outrosCost = [...spend.byAgent.entries()]
    .filter(([id]) => !ROLE_AGENTS.some((r) => r.id === id))
    .reduce((sum, [, cost]) => sum + cost, 0)

  return (
    <div className="caps-pane">
      <div className="caps-section">
        <h3>Gasto por tarefa</h3>
        <div className="route-metrics">
          <div className="route-metric">
            <strong>{fmtMoney(spend.total)}</strong>
            <span>total registrado</span>
          </div>
          {roleCards.map(({ id, label, cost }) => (
            <div key={id} className="route-metric">
              <strong>{fmtMoney(cost)}</strong>
              <span>{label}</span>
            </div>
          ))}
          {outrosCost > 0 && (
            <div className="route-metric">
              <strong>{fmtMoney(outrosCost)}</strong>
              <span>outros agentes</span>
            </div>
          )}
        </div>
        {spend.roots.length === 0 ? (
          <p className="caps-hint">Nenhuma tarefa com custo registrado ainda.</p>
        ) : (
          <div className="route-list">
            {spend.roots.slice(0, 12).map(({ session, cost, runs }) => (
              <div key={session.id} className="route-task">
                <span className="route-task-title">{shortValue(session.title || "(sem título)", 72)}</span>
                <span className="route-task-meta">
                  {agentRoleLabel(session.agent)} · {runs} execução(ões)
                </span>
                <strong className="route-task-cost">{fmtMoney(cost)}</strong>
              </div>
            ))}
          </div>
        )}
        <p className="caps-hint">
          Custo vem do próprio motor (US$ por sessão); a tarefa soma a sessão principal e os subagentes dela.
        </p>
      </div>

      <div className="caps-section">
        <h3>Modelo por função (custo × capacidade)</h3>
        <div className="route-list">
          {ROLE_AGENTS.map(({ id, label }) => {
            const current = roleModels[id] ?? ""
            const info = current ? byKey.get(current) : undefined
            return (
              <div key={id} className="route-role-row">
                <div className="route-role-head">
                  <strong>{label}</strong>
                  <span className="route-role-agent">agents/{id}.md</span>
                  <span className="route-role-cost">
                    {current
                      ? info
                        ? `${isFreeModel(info) ? "grátis" : `US$ ${fmtPrice(modelCostOf(info).input)} / ${fmtPrice(modelCostOf(info).output)} por 1M`} · contexto ${fmtContext(info.limit?.context)} · ${info.capabilities?.tools ? "tools" : "sem tools"}`
                        : `${current} (não está no catálogo agora)`
                      : "usa o padrão do motor"}
                  </span>
                </div>
                {modelOptions(current, (key) => onChangeRoleModel(id, key), "(padrão do motor)", `Modelo de ${label}`)}
              </div>
            )
          })}
        </div>
        <p className="caps-hint">
          A escolha é gravada no frontmatter de cada agente e o motor recarrega na hora; vale para as próximas
          execuções e subagentes.
        </p>
      </div>

      <div className="caps-section">
        <h3>Fallback automático</h3>
        <p className="caps-hint">
          Se uma execução no chat falhar com erro de modelo/provedor, o app troca para o próximo da lista e reenvia a
          última mensagem. Vale para a execução principal da função; em subagentes, o orquestrador recebe o erro e
          pode chamar de novo. O modelo atual é pulado.
        </p>
        <div className="route-list">
          {ROLE_AGENTS.map(({ id, label }) => (
            <div key={id} className="route-role-row">
              <div className="route-role-head">
                <strong>{label}</strong>
                <span className="route-role-agent">atual: {roleModels[id] || "padrão do motor"}</span>
              </div>
              <div className="route-chain">
                {[0, 1, 2].map((i) =>
                  modelOptions(
                    draft[id]?.[i] ?? "",
                    (key) => setSlot(id, i, key),
                    i === 0 ? "1º fallback (nenhum)" : `${i + 1}º fallback (nenhum)`,
                    `Fallback ${i + 1} de ${label}`,
                    String(i),
                  ),
                )}
              </div>
            </div>
          ))}
        </div>
        <div className="route-actions">
          <button className="btn primary small" onClick={saveFallbacks} disabled={savingFallback}>
            {savingFallback ? "Salvando…" : "Salvar fallback"}
          </button>
          {fallbackNote && (
            <span className={fallbackNote === "salvo ✓" ? "route-ok" : "preview-error"}>{fallbackNote}</span>
          )}
        </div>
      </div>

      <div className="caps-section">
        <h3>Catálogo de modelos por custo e capacidade</h3>
        <div className="route-controls">
          <input
            className="provider-search"
            placeholder="Buscar modelo (ex.: deepseek, qwen, free…)"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value)
              setLimit(40)
            }}
          />
          <label className="route-check">
            <input type="checkbox" checked={onlyTools} onChange={(e) => setOnlyTools(e.target.checked)} /> só com
            ferramentas
          </label>
          <label className="route-check">
            <input type="checkbox" checked={freeOnly} onChange={(e) => setFreeOnly(e.target.checked)} /> só grátis
          </label>
          <span className="caps-hint">{catalog.length} modelo(s)</span>
        </div>
        <div className="route-table-wrap">
          <table className="route-table">
            <thead>
              <tr>
                <th>Modelo</th>
                <th title="US$ por 1 milhão de tokens de entrada">Entrada /1M</th>
                <th title="US$ por 1 milhão de tokens de saída">Saída /1M</th>
                <th>Contexto</th>
                <th>Recursos</th>
              </tr>
            </thead>
            <tbody>
              {catalog.slice(0, limit).map((m) => {
                const c = modelCostOf(m)
                const free = isFreeModel(m)
                return (
                  <tr key={modelKey(m)} className={free ? "free" : ""}>
                    <td>
                      <span className="route-provider">{m.providerID}</span>/{m.name || m.id}
                    </td>
                    <td>{free ? "grátis" : fmtPrice(c.input)}</td>
                    <td>{free ? "grátis" : fmtPrice(c.output)}</td>
                    <td>{fmtContext(m.limit?.context)}</td>
                    <td>
                      {m.capabilities?.tools && <span className="route-tag good">tools</span>}
                      {m.capabilities?.input?.includes("image") && <span className="route-tag">imagem</span>}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
        {catalog.length > limit && (
          <button className="btn small provider-more" onClick={() => setLimit((n) => n + 60)}>
            Mostrar mais ({catalog.length - limit} restantes)
          </button>
        )}
        <p className="caps-hint">
          Preços em US$ por 1 milhão de tokens, como reportados pelo motor; modelos sem preço aparecem como grátis.
        </p>
      </div>
    </div>
  )
}

const LOCAL_JOB_LABEL: Record<string, string> = {
  done: "concluído",
  error: "erro",
  cancelled: "cancelado",
}

function LocalPane({
  models,
  health,
  onCheckModel,
}: {
  models: ModelInfo[]
  health: HealthState
  onCheckModel: (key: string, force?: boolean) => void
}) {
  const [status, setStatus] = useState<LocalQueueStatus | null>(null)
  const [queueError, setQueueError] = useState<string | null>(null)
  const [note, setNote] = useState("")
  const [clearing, setClearing] = useState(false)

  const load = useCallback(async () => {
    try {
      setStatus(await preview.queue())
      setQueueError(null)
    } catch (e) {
      setQueueError(e instanceof Error ? e.message : String(e))
    }
  }, [])

  useEffect(() => {
    let alive = true
    const tick = () => {
      if (alive) void load()
    }
    tick()
    const timer = setInterval(tick, 2000)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [load])

  const localModels = useMemo(
    () =>
      models
        .filter((m) => m.providerID === "ollama")
        .sort((a, b) => (a.name || a.id).localeCompare(b.name || b.id)),
    [models],
  )

  const clearQueue = async () => {
    setClearing(true)
    setNote("")
    try {
      const r = await preview.clearQueue()
      setNote(r.cleared ? `fila limpa (${r.cleared})` : "fila já estava vazia")
      await load()
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e))
    } finally {
      setClearing(false)
    }
  }

  const active = status?.active ?? null
  const llamaHasGpu = !!status?.llamaDevices && /CUDA|ROCm|Vulkan|Metal/i.test(status.llamaDevices)

  return (
    <div className="caps-pane">
      {queueError && <div className="preview-error">Fila local fora do ar: {queueError}</div>}
      {!status && !queueError && <p className="caps-hint">Carregando a fila local (127.0.0.1:8791)…</p>}
      {status && (
        <div className="caps-section">
          <h3>Fila da GPU</h3>
          <div className="route-metrics">
            <div className="route-metric">
              <strong>{active ? active.model : "ociosa"}</strong>
              <span>{active ? `em execução · ${fmtDuration(active.elapsedMs)}` : "em execução"}</span>
            </div>
            <div className="route-metric">
              <strong>{status.pending.length}</strong>
              <span>na fila</span>
            </div>
            <div className="route-metric">
              <strong>{status.history.length}</strong>
              <span>no histórico</span>
            </div>
            <div className="route-metric">
              <strong>{status.loadedOllama.length}</strong>
              <span>carregados no Ollama</span>
            </div>
          </div>
          {status.gpu?.map((g) => (
            <div key={g.index} className="local-gpu-row">
              <span className="local-gpu-name">GPU {g.index} · {g.name}</span>
              <span className="local-gpu-nums">
                {(g.usedMiB / 1024).toFixed(1)} / {(g.totalMiB / 1024).toFixed(1)} GB
              </span>
              <div className="local-gpu-bar">
                <span style={{ width: `${Math.min(100, Math.round((g.usedMiB / Math.max(1, g.totalMiB)) * 100))}%` }} />
              </div>
            </div>
          ))}
          {status.gpu === null && (
            <p className="caps-hint">
              GPU não visível para a fila — se os serviços subiram dentro do sandbox, o Ollama roda em CPU.
            </p>
          )}
          {!llamaHasGpu && (
            <p className="caps-hint">
              llama-server sem backend GPU detectado (roda em CPU) — compile o llama.cpp com CUDA para usar a
              placa.
            </p>
          )}
          <div className="route-list local-jobs">
            {active && (
              <div className="local-job running">
                <span className="route-tag good">rodando</span>
                <strong>{active.model}</strong>
                <span className="route-role-cost">{active.kind} · {fmtDuration(active.elapsedMs)}</span>
                <span className="route-role-agent">{shortValue(active.path, 60)}</span>
              </div>
            )}
            {status.pending.map((j, i) => (
              <div key={j.id} className="local-job">
                <span className="route-tag">fila #{i + 1}</span>
                <strong>{j.model}</strong>
                <span className="route-role-cost">{j.kind}</span>
                <span className="route-role-agent">{shortValue(j.path, 60)}</span>
              </div>
            ))}
            {status.history.slice(0, 10).map((j) => (
              <div key={j.id} className={`local-job ${j.status === "error" ? "error" : ""}`}>
                <span className="route-tag">{LOCAL_JOB_LABEL[j.status] ?? j.status}</span>
                <strong>{j.model}</strong>
                <span className="route-role-cost">{fmtDuration(j.elapsedMs)}</span>
                {j.error && <span className="preview-error">{shortValue(j.error, 90)}</span>}
              </div>
            ))}
          </div>
          {!active && status.pending.length === 0 && status.history.length === 0 && (
            <p className="caps-hint">
              Nenhum job ainda. Toda chamada a modelo local pelo Harness passa por esta fila.
            </p>
          )}
          {status.loadedOllama.length > 0 && (
            <p className="caps-hint">
              Carregados no Ollama: {status.loadedOllama.map((m) => m.name).join(", ")}
            </p>
          )}
          {status.llama && (
            <p className="caps-hint">
              llama-server: {status.llama.alias} em {status.llama.baseUrl}
              {status.llama.external ? " (externo)" : ""}
            </p>
          )}
          <div className="route-actions">
            <button
              className="btn small"
              onClick={clearQueue}
              disabled={clearing || status.pending.length === 0}
            >
              {clearing ? "Limpando…" : `Limpar fila (${status.pending.length})`}
            </button>
            {note && <span className="caps-hint">{note}</span>}
          </div>
        </div>
      )}
      <div className="caps-section">
        <h3>Modelos locais</h3>
        <p className="caps-hint">
          Do Ollama e dos perfis do llama-server, todos passando pela fila. "Testar" faz uma chamada mínima de
          verdade.
        </p>
        {localModels.length === 0 ? (
          <p className="caps-hint">
            Nenhum modelo local no catálogo agora — confirme se a fila e o Ollama estão de pé.
          </p>
        ) : (
          <div className="route-list">
            {localModels.map((m) => {
              const key = modelKey(m)
              const c = health.models[key]
              const isImage = !!m.capabilities?.input?.includes("image")
              return (
                <div key={key} className="local-model">
                  <div className="route-role-head">
                    <strong>{checkSymbol(c)} {m.name || m.id}</strong>
                    <span className="route-role-agent">ollama/{m.id}</span>
                    <span className="route-role-cost">
                      {fmtContext(m.limit?.context)} · {m.capabilities?.tools ? "tools" : "sem tools"}
                      {isImage ? " · imagem" : ""}
                    </span>
                    <button
                      className="btn small"
                      disabled={c?.status === "testing"}
                      onClick={() => onCheckModel(key, true)}
                    >
                      {c?.status === "testing" ? "Testando…" : "Testar"}
                    </button>
                  </div>
                  {c?.status === "fail" && c.error && (
                    <span className="preview-error">{shortValue(c.error, 160)}</span>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>
      {status && (
        <div className="caps-section">
          <h3>llama-server</h3>
          <p className="caps-hint">
            Perfis em <code>{status.configPath}</code> (fora do git). Sem <code>gguf</code>, use <code>url</code>{" "}
            para um llama-server já rodando. Exemplo: <code>local-queue/local-models.example.json</code>.
          </p>
          {status.profiles.length === 0 ? (
            <p className="caps-hint">Nenhum perfil configurado ainda.</p>
          ) : (
            <div className="route-list">
              {status.profiles.map((p) => (
                <div key={p.alias} className="local-profile">
                  <div className="route-role-head">
                    <strong>{p.name}</strong>
                    <span className="route-role-agent">ollama/{p.alias}</span>
                    <span className="route-role-cost">
                      {fmtContext(p.ctx)}
                      {p.vision ? " · visão" : ""}
                      {p.tools ? " · tools" : ""}
                    </span>
                    <span className={`route-tag ${p.running ? "good" : ""}`}>
                      {p.running
                        ? "rodando"
                        : p.kind === "url"
                          ? "externo"
                          : p.hasGguf
                            ? "pronto"
                            : "sem GGUF"}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

type Verdict = "APROVADO" | "REPROVADO"

function outcomeOf(s: SessionInfo, running: boolean, verdict?: Verdict) {
  if (running) return { label: "Executando", tone: "running" }
  if (verdict) {
    return verdict === "APROVADO"
      ? { label: "Revisão: APROVADO", tone: "approved" }
      : { label: "Revisão: REPROVADO", tone: "rejected" }
  }
  if (s.outcome === "succeeded") return { label: "Concluído", tone: "done" }
  if (s.outcome === "failed") return { label: "Falhou", tone: "failed" }
  if (s.outcome === "interrupted") return { label: "Interrompido", tone: "interrupted" }
  return { label: "Ocioso", tone: "idle" }
}

function TaskNode({
  session,
  active,
  childrenOf,
  depth,
  currentId,
  onSelect,
  verdicts,
}: {
  session: SessionInfo
  active: Record<string, { type: string }>
  childrenOf: Map<string, SessionInfo[]>
  depth: number
  currentId: string | null
  onSelect: (id: string) => void
  verdicts: Record<string, Verdict>
}) {
  const running = !!active[session.id]
  const children = childrenOf.get(session.id) ?? []
  const waiting = !running && anyRunningInTree(childrenOf, active, session.id)
  const status = waiting
    ? { label: "Aguardando subagente", tone: "waiting" }
    : outcomeOf(session, running, verdicts[session.id])
  const agentLabel = depth === 0 ? "Agente principal" : session.agent ?? "Subagente"
  return (
    <div className="task-node">
      <button
        className={`task-card ${running ? "running" : ""} ${session.id === currentId ? "current" : ""}`}
        onClick={() => onSelect(session.id)}
      >
        <div className="task-card-top">
          <span className={`task-agent ${depth === 0 ? "root" : ""}`}>{agentLabel}</span>
          <span className={`task-status ${status.tone}`}>{status.label}</span>
        </div>
        <div className="task-title">{session.title || "(sem título)"}</div>
        <div className="task-meta">
          {session.model && (
            <span>
              {session.model.providerID}/{session.model.id}
            </span>
          )}
          {typeof session.cost === "number" && session.cost > 0 && <span>US$ {session.cost.toFixed(4)}</span>}
        </div>
      </button>
      {children.length > 0 && (
        <div className="task-children">
          {children.map((c) => (
            <TaskNode
              key={c.id}
              session={c}
              active={active}
              childrenOf={childrenOf}
              depth={depth + 1}
              currentId={currentId}
              onSelect={onSelect}
              verdicts={verdicts}
            />
          ))}
        </div>
      )}
    </div>
  )
}

function anyRunningInTree(
  childrenOf: Map<string, SessionInfo[]>,
  active: Record<string, { type: string }>,
  id: string,
): boolean {
  const kids = childrenOf.get(id) ?? []
  return kids.some((k) => !!active[k.id] || anyRunningInTree(childrenOf, active, k.id))
}

function TaskGraph({
  root,
  active,
  childrenOf,
  currentId,
  onSelect,
  verdicts,
}: {
  root: SessionInfo
  active: Record<string, { type: string }>
  childrenOf: Map<string, SessionInfo[]>
  currentId: string | null
  onSelect: (id: string) => void
  verdicts: Record<string, Verdict>
}) {
  const nodes: { s: SessionInfo; depth: number; x: number; y: number }[] = []
  let leaf = 0
  const rowH = 96
  const colW = 220
  const walk = (s: SessionInfo, depth: number): number => {
    const kids = childrenOf.get(s.id) ?? []
    if (kids.length === 0) {
      const x = leaf++ * colW + colW / 2
      nodes.push({ s, depth, x, y: depth * rowH + 30 })
      return x
    }
    const xs = kids.map((k) => walk(k, depth + 1))
    const x = (xs[0] + xs[xs.length - 1]) / 2
    nodes.push({ s, depth, x, y: depth * rowH + 30 })
    return x
  }
  walk(root, 0)
  const width = Math.max(leaf, 1) * colW
  const height = (Math.max(0, ...nodes.map((n) => n.depth)) + 1) * rowH + 10
  const edges: { a: (typeof nodes)[number]; b: (typeof nodes)[number] }[] = []
  for (const n of nodes) {
    for (const k of childrenOf.get(n.s.id) ?? []) {
      const kn = nodes.find((m) => m.s.id === k.id)
      if (kn) edges.push({ a: n, b: kn })
    }
  }
  return (
    <div className="task-graph">
      <svg viewBox={`0 0 ${width} ${height}`} width={width} height={height} role="img" aria-label="Grafo de tarefas">
        <defs>
          <marker id="tg-arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
            <path d="M0,0 L8,4 L0,8 z" fill="#3a4a63" />
          </marker>
        </defs>
        {edges.map(({ a, b }) => (
          <path
            key={a.s.id + b.s.id}
            className="tg-edge"
            markerEnd="url(#tg-arrow)"
            d={`M ${a.x} ${a.y + 30} C ${a.x} ${(a.y + b.y) / 2}, ${b.x} ${(a.y + b.y) / 2}, ${b.x} ${b.y - 30}`}
          />
        ))}
        {nodes.map((n) => {
          const running = !!active[n.s.id]
          const waiting = !running && anyRunningInTree(childrenOf, active, n.s.id)
          const verdict = verdicts[n.s.id]
          const status = waiting
            ? { label: "Aguardando", tone: "waiting" }
            : outcomeOf(n.s, running, verdict)
          const label = n.depth === 0 ? "Agente principal" : n.s.agent ?? "Subagente"
          const title = n.s.title || "(sem título)"
          return (
            <g
              key={n.s.id}
              className={`tg-node ${status.tone} ${n.s.id === currentId ? "current" : ""}`}
              transform={`translate(${n.x - 100}, ${n.y - 30})`}
              onClick={() => onSelect(n.s.id)}
            >
              <rect width="200" height="60" rx="8" />
              <text x="10" y="19" className="tg-agent">
                {label}
              </text>
              <text x="10" y="36" className="tg-title">
                {title.length > 27 ? `${title.slice(0, 27)}…` : title}
              </text>
              {!running && verdict && (
                <text x="10" y="51" className={`tg-verdict ${status.tone}`}>
                  {verdict}
                </text>
              )}
              <circle cx="188" cy="14" r="4" className={`tg-dot ${status.tone}`} />
            </g>
          )
        })}
      </svg>
    </div>
  )
}

export default function App() {
  const [models, setModels] = useState<ModelInfo[]>([])
  const [model, setModel] = useState<ModelRef | null>(null)
  const [sessions, setSessions] = useState<SessionInfo[]>([])
  const [clineChats, setClineChats] = useState<ClineChatInfo[]>([])
  const [localChats, setLocalChats] = useState<LocalChatInfo[]>([])
  const [localModels, setLocalModels] = useState<LocalModelInfo[]>([])
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [messages, setMessages] = useState<any[]>([])
  const [permissions, setPermissions] = useState<PermissionRequest[]>([])
  const [childPerms, setChildPerms] = useState<PermissionRequest[]>([])
  const [running, setRunning] = useState(false)
  const [input, setInput] = useState("")
  const [pendingFiles, setPendingFiles] = useState<PendingAttachment[]>([])
  const [draggingFiles, setDraggingFiles] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [previewState, setPreviewState] = useState<PreviewStatus | null>(null)
  const [previewBusy, setPreviewBusy] = useState(false)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  const [showLogs, setShowLogs] = useState(false)
  const [active, setActive] = useState<Record<string, { type: string }>>({})
  const [rightTab, setRightTab] = useState<
    "preview" | "tasks" | "code" | "caps" | "agents" | "providers" | "usage" | "routing" | "local" | "git" | "memory"
  >("preview")

  const [projectDir, setProjectDir] = useState<string>(() => localStorage.getItem(PROJECT_STORAGE) || WORKSPACE)
  const [tree, setTree] = useState<Record<string, FsEntry[]>>({})
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [file, setFile] = useState<FsFile | null>(null)
  const [editValue, setEditValue] = useState("")
  const [saving, setSaving] = useState(false)
  const [savedNote, setSavedNote] = useState("")
  const [fileError, setFileError] = useState<string | null>(null)
  const [fileLoading, setFileLoading] = useState(false)
  const [picker, setPicker] = useState<FsListing | null>(null)

  const [agents, setAgents] = useState<AgentInfo[]>([])
  const [agent, setAgent] = useState<string>(() => localStorage.getItem(AGENT_STORAGE) || "orquestrador")
  const [roleModels, setRoleModels] = useState<Record<string, string>>({})
  const [agentsPaneReload, setAgentsPaneReload] = useState(0)
  const [roleNote, setRoleNote] = useState("")
  const [fallbacks, setFallbacks] = useState<Record<string, string[]>>({})
  const [fallbackNote, setFallbackNote] = useState<string | null>(null)
  const [queueNote, setQueueNote] = useState<string | null>(null)
  const [live, setLive] = useState<LiveBlock | null>(null)
  const [activity, setActivity] = useState("")
  const [inspectOn, setInspectOn] = useState(false)
  const [selectedEl, setSelectedEl] = useState<SelectedElement | null>(null)
  const [caps, setCaps] = useState<Capabilities | null>(null)
  const [integrations, setIntegrations] = useState<IntegrationInfo[]>([])
  const [providersLoading, setProvidersLoading] = useState(false)
  const [capsLoading, setCapsLoading] = useState(false)
  const [taskView, setTaskView] = useState<"tree" | "graph">("tree")
  const [gitState, setGitState] = useState<{ status: GitStatus; log: GitCommit[]; diff: string } | null>(null)
  const [gitLoading, setGitLoading] = useState(false)
  const [gitError, setGitError] = useState<string | null>(null)
  const [gitNote, setGitNote] = useState("")
  const [memValue, setMemValue] = useState("")
  const [memSaving, setMemSaving] = useState(false)
  const [memNote, setMemNote] = useState("")
  const [lessonsValue, setLessonsValue] = useState("")
  const [lessonsSaving, setLessonsSaving] = useState(false)
  const [lessonsNote, setLessonsNote] = useState("")
  const [curatorState, setCuratorState] = useState<CuratorStatus | null>(null)
  const [curatorBusy, setCuratorBusy] = useState(false)
  const [curatorDry, setCuratorDry] = useState(false)
  const [curatorNote, setCuratorNote] = useState("")
  const [curatorModel, setCuratorModel] = useState("")
  const [curatorInterval, setCuratorInterval] = useState("")
  const [curatorMaxActions, setCuratorMaxActions] = useState("")

  useEffect(() => {
    if (!curatorBusy) return
    const timer = setInterval(() => {
      void (async () => {
        try {
          const c = await curator.status()
          setCuratorState(c)
          if (!c.running) {
            setCuratorBusy(false)
            setCuratorNote(
              curatorDry
                ? "Simulação concluída — veja o relatório abaixo (nada foi gravado) ✓"
                : c.state.last_error
                  ? `Falhou: ${c.state.last_error}`
                  : "Curador rodou ✓",
            )
          }
        } catch {
          // próxima tentativa
        }
      })()
    }, 1500)
    return () => clearInterval(timer)
  }, [curatorBusy, curatorDry])
  const [maxRight, setMaxRight] = useState<boolean>(() => localStorage.getItem(MAX_RIGHT_STORAGE) === "1")
  const [verdicts, setVerdicts] = useState<Record<string, Verdict>>({})
  const verdictTried = useRef<Set<string>>(new Set())
  const [rollbackPlan, setRollbackPlan] = useState<RollbackPreview | null>(null)
  const [rollbackBusy, setRollbackBusy] = useState(false)
  const [restoreNote, setRestoreNote] = useState("")
  const [health, setHealth] = useState<HealthState>(() => loadHealth())

  const sessionRef = useRef<string | null>(null)
  sessionRef.current = sessionId
  const agentRef = useRef(agent)
  agentRef.current = agent
  const modelRef = useRef<ModelRef | null>(model)
  modelRef.current = model
  const modelsRef = useRef<ModelInfo[]>(models)
  modelsRef.current = models
  const messagesRef = useRef<any[]>(messages)
  messagesRef.current = messages
  const fallbacksRef = useRef<Record<string, string[]>>(fallbacks)
  fallbacksRef.current = fallbacks
  const sentTextRef = useRef<Record<string, string>>({})
  const sentFilesRef = useRef<Record<string, PromptFile[] | undefined>>({})
  const fallbackAttemptRef = useRef<Record<string, number>>({})
  const fallbackBusyRef = useRef<Set<string>>(new Set())
  const bottomRef = useRef<HTMLDivElement | null>(null)
  const refreshTimer = useRef<number | null>(null)
  const previewRef = useRef<HTMLIFrameElement | null>(null)
  const composerRef = useRef<HTMLTextAreaElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const healthRef = useRef(health)
  healthRef.current = health
  const testingModelsRef = useRef<Set<string>>(new Set())
  const clinePollRef = useRef<{ timer: number | null; gen: number; chat: string | null }>({
    timer: null,
    gen: 0,
    chat: null,
  })
  const localPollRef = useRef<{ timer: number | null; gen: number; chat: string | null }>({
    timer: null,
    gen: 0,
    chat: null,
  })

  const refreshSessions = useCallback(() => {
    api.sessions().then(setSessions).catch(() => {})
    cline.chats().then(setClineChats).catch(() => {})
    local.chats().then(setLocalChats).catch(() => {})
  }, [])
  const stopClinePoll = useCallback(() => {
    if (clinePollRef.current.timer) window.clearTimeout(clinePollRef.current.timer)
    clinePollRef.current.timer = null
    clinePollRef.current.gen++
    clinePollRef.current.chat = null
  }, [])
  const pollCline = useCallback(
    (chatId: string) => {
      stopClinePoll()
      const gen = ++clinePollRef.current.gen
      clinePollRef.current.chat = chatId
      const tick = async () => {
        if (clinePollRef.current.gen !== gen) return
        const sid = CLINE_PREFIX + chatId
        try {
          const res = await cline.messages(chatId)
          if (clinePollRef.current.gen !== gen) return
          if (sessionRef.current === sid) {
            setMessages(res.messages)
            setRunning(res.running)
          }
          if (res.running) {
            clinePollRef.current.timer = window.setTimeout(tick, 450)
          } else if (sessionRef.current === sid) {
            setRunning(false)
            refreshSessions()
          }
        } catch {
          if (clinePollRef.current.gen !== gen) return
          clinePollRef.current.timer = window.setTimeout(tick, 1200)
        }
      }
      void tick()
    },
    [stopClinePoll, refreshSessions],
  )
  const stopLocalPoll = useCallback(() => {
    if (localPollRef.current.timer) window.clearTimeout(localPollRef.current.timer)
    localPollRef.current.timer = null
    localPollRef.current.gen++
    localPollRef.current.chat = null
  }, [])
  const pollLocal = useCallback(
    (chatId: string) => {
      stopLocalPoll()
      const gen = ++localPollRef.current.gen
      localPollRef.current.chat = chatId
      const tick = async () => {
        if (localPollRef.current.gen !== gen) return
        const sid = LOCAL_PREFIX + chatId
        try {
          const res = await local.messages(chatId)
          if (localPollRef.current.gen !== gen) return
          if (sessionRef.current === sid) {
            setMessages(res.messages)
            setRunning(res.running)
          }
          if (res.running) {
            localPollRef.current.timer = window.setTimeout(tick, 450)
          } else if (sessionRef.current === sid) {
            setRunning(false)
            refreshSessions()
          }
        } catch {
          if (localPollRef.current.gen !== gen) return
          localPollRef.current.timer = window.setTimeout(tick, 1200)
        }
      }
      void tick()
    },
    [stopLocalPoll, refreshSessions],
  )
  const refreshActive = useCallback(async () => {
    try {
      const act = await api.active()
      setActive(act)
      const ids = Object.keys(act).filter((id) => id !== sessionRef.current)
      if (ids.length === 0) return
      const lists = await Promise.all(ids.map((id) => api.permissions(id).catch(() => [] as PermissionRequest[])))
      setChildPerms((prev) => {
        const kept = prev.filter((p) => !act[p.sessionID])
        const seen = new Set(kept.map((p) => p.id))
        return [...kept, ...lists.flat().filter((p) => !seen.has(p.id))]
      })
    } catch {}
  }, [])
  const loadDir = useCallback(async (path: string) => {
    try {
      const listing = await files.list(path)
      setTree((prev) => ({ ...prev, [listing.path]: listing.entries }))
    } catch (e) {
      setError(String(e))
    }
  }, [])
  const loadCaps = useCallback(async () => {
    setCapsLoading(true)
    try {
      const [skills, commands, plugins, mcp] = await Promise.all([
        api.skills(),
        api.commands(),
        api.plugins(),
        api.mcp().catch(() => [] as McpServer[]),
      ])
      setCaps({ skills, commands, plugins, mcp })
    } catch (e) {
      setError(String(e))
    } finally {
      setCapsLoading(false)
    }
  }, [])
  const loadProviders = useCallback(async () => {
    setProvidersLoading(true)
    try {
      const [list, nextModels] = await Promise.all([api.integrations(), api.models()])
      setIntegrations(list)
      setModels(nextModels)
    } catch (e) {
      setError(String(e))
    } finally {
      setProvidersLoading(false)
    }
  }, [])
  const loadRouting = useCallback(async () => {
    try {
      const r = await routing.get()
      setFallbacks(r.fallbacks ?? {})
    } catch {}
  }, [])

  const updateHealth = useCallback((patch: (h: HealthState) => HealthState) => {
    setHealth((prev) => {
      const next = patch(prev)
      saveHealth(next)
      return next
    })
  }, [])

  // Testa um modelo de verdade pelo motor e guarda o resultado no localStorage (por 10 min).
  const checkModel = useCallback(
    async (key: string, force = false) => {
      const slash = key.indexOf("/")
      if (slash <= 0) return
      const providerID = key.slice(0, slash)
      const id = key.slice(slash + 1)
      if (!providerID || !id) return
      const current = healthRef.current.models[key]
      if (!force && checkFresh(current)) return
      if (testingModelsRef.current.has(key)) return
      testingModelsRef.current.add(key)
      updateHealth((h) => ({ ...h, models: { ...h.models, [key]: { status: "testing" } } }))
      try {
        const timeoutMs = providerID === "ollama" ? 300000 : undefined
        let tested = false
        for (let attempt = 0; attempt < 2 && !tested; attempt++) {
          try {
            await api.testModel({ providerID, id }, timeoutMs)
            tested = true
          } catch (e) {
            // Primeira chamada logo depois de subir o motor pode não enxergar um modelo recém-descoberto
            // (ex.: Ollama); tenta mais uma vez antes de marcar como indisponível.
            if (attempt === 0 && /Model not found/i.test(String(e))) {
              await new Promise((resolve) => setTimeout(resolve, 1500))
              continue
            }
            throw e
          }
        }
        updateHealth((h) => ({
          ...h,
          models: { ...h.models, [key]: { status: "ok", at: Date.now() } },
        }))
      } catch (e) {
        updateHealth((h) => ({
          ...h,
          models: { ...h.models, [key]: { status: "fail", error: String(e), at: Date.now() } },
        }))
      } finally {
        testingModelsRef.current.delete(key)
      }
    },
    [updateHealth],
  )

  // Testa um modelo representativo (o mais barato com tools) de cada provedor com modelos no catálogo.
  const checkProviders = useCallback(
    async (allModels: ModelInfo[]) => {
      const byProvider = groupModels(allModels)
      const jobs: { provider: string; model: ModelInfo }[] = []
      for (const [provider, list] of byProvider) {
        const enabled = list.filter((m) => m.enabled !== false)
        const withTools = enabled.filter((m) => m.capabilities?.tools)
        const pool = withTools.length > 0 ? withTools : enabled.length > 0 ? enabled : list
        const rep = [...pool].sort((a, b) => {
          const ca = modelCostOf(a)
          const cb = modelCostOf(b)
          return ca.input + ca.output - (cb.input + cb.output)
        })[0]
        if (rep) jobs.push({ provider, model: rep })
      }
      if (jobs.length === 0) return
      updateHealth((h) => {
        const providers = { ...h.providers }
        for (const job of jobs) {
          providers[job.provider] = { status: "testing", model: modelKey(job.model) }
        }
        return { ...h, providers }
      })
      let index = 0
      const worker = async () => {
        while (index < jobs.length) {
          const job = jobs[index++]
          const key = modelKey(job.model)
          let check: ModelCheck
          try {
            await api.testModel({ providerID: job.model.providerID, id: job.model.id })
            check = { status: "ok", at: Date.now() }
          } catch (e) {
            check = { status: "fail", error: String(e), at: Date.now() }
          }
          updateHealth((h) => ({
            ...h,
            models: { ...h.models, [key]: check },
            providers: { ...h.providers, [job.provider]: { ...check, model: key } },
          }))
        }
      }
      await Promise.all(Array.from({ length: Math.min(3, jobs.length) }, () => worker()))
    },
    [updateHealth],
  )

  // Modelo configurado no arquivo agents/<agente>.md (null se o agente não tem .md ou não define modelo).
  const configuredAgentModel = async (agentId: string): Promise<ModelRef | null> => {
    try {
      const r = await agentConfig.getModel(agentId)
      return findModelByKey(modelsRef.current, r.model)
    } catch {
      return null
    }
  }

  // Alinha o seletor do topo e a sessão aberta ao modelo configurado para o agente.
  const syncCurrentSessionToAgent = async (agentId: string, key?: string | null) => {
    const ref = key ? findModelByKey(modelsRef.current, key) : await configuredAgentModel(agentId)
    if (!ref) return
    setModel(ref)
    localStorage.setItem(MODEL_STORAGE, modelKey(ref))
    void checkModel(modelKey(ref))
    const sid = sessionRef.current
    if (sid && !isClineSession(sid) && !isLocalSession(sid)) {
      fallbackAttemptRef.current[sid] = 0
      try {
        await api.setModel(sid, ref)
      } catch (e) {
        setError(String(e))
      }
    }
  }

  async function loadGit() {
    setGitLoading(true)
    setGitError(null)
    try {
      const [status, log, diff] = await Promise.all([git.status(projectDir), git.log(projectDir), git.diff(projectDir)])
      setGitState({ status, log: log.commits ?? [], diff: diff.diff ?? "" })
    } catch (e) {
      setGitError(String(e))
    } finally {
      setGitLoading(false)
    }
  }

  async function saveCheckpoint() {
    try {
      const message = gitNote.trim() || `checkpoint ${new Date().toLocaleString("pt-BR")}`
      await git.checkpoint(projectDir, message)
      setGitNote("")
      await loadGit()
    } catch (e) {
      setGitError(String(e))
    }
  }

  async function rollbackTo(hash: string) {
    try {
      const plan = await git.rollbackPreview(projectDir, hash)
      setRestoreNote("")
      setRollbackPlan(plan)
    } catch (e) {
      setGitError(String(e))
    }
  }

  async function confirmRollback() {
    if (!rollbackPlan || rollbackBusy) return
    setRollbackBusy(true)
    try {
      const result = await git.rollback(projectDir, rollbackPlan.hash, true)
      setRollbackPlan(null)
      setRestoreNote(
        result.backup
          ? `Restaurado para ${result.short}. Backup do estado anterior salvo em ${result.backup.short}.`
          : `Restaurado para ${result.short}.`,
      )
      setTree({})
      setFile(null)
      setEditValue("")
      setSavedNote("")
      await loadDir(projectDir)
      await loadGit()
      setReloadKey((k) => k + 1)
    } catch (e) {
      setGitError(String(e))
      setRollbackPlan(null)
    } finally {
      setRollbackBusy(false)
    }
  }

  async function loadMemory() {
    setMemNote("")
    setLessonsNote("")
    try {
      const f = await files.read(`${projectDir}/.workdev-memory.md`)
      setMemValue(f.content)
    } catch {
      setMemValue("")
    }
    try {
      const l = await preview.lessons()
      setLessonsValue(l.content)
    } catch {
      setLessonsValue("")
    }
    await loadCurator(true)
  }

  async function loadCurator(initFields = false) {
    try {
      const c = await curator.status()
      setCuratorState(c)
      if (initFields) {
        setCuratorModel(c.config.model)
        setCuratorInterval(String(c.config.intervalHours))
        setCuratorMaxActions(String(c.config.maxActions))
      }
    } catch (e) {
      setCuratorNote(String(e))
    }
  }

  async function saveCuratorSettings(patch: Partial<CuratorConfig>) {
    setCuratorNote("")
    try {
      const r = await curator.save(patch)
      setCuratorState(r.status)
      setCuratorModel(r.config.model)
      setCuratorInterval(String(r.config.intervalHours))
      setCuratorMaxActions(String(r.config.maxActions))
      setCuratorNote("Configuração salva ✓")
    } catch (e) {
      setCuratorNote(String(e))
    }
  }

  async function saveCuratorFields() {
    const intervalHours = Number(curatorInterval)
    const maxActions = Number(curatorMaxActions)
    if (!Number.isFinite(intervalHours) || intervalHours < 1 || intervalHours > 720) {
      setCuratorNote("Intervalo inválido (1–720 h).")
      return
    }
    if (!Number.isFinite(maxActions) || maxActions < 0 || maxActions > 20) {
      setCuratorNote("Máx. de ações inválido (0–20).")
      return
    }
    await saveCuratorSettings({ model: curatorModel.trim(), intervalHours, maxActions })
  }

  async function runCuratorNow(dryRun: boolean) {
    setCuratorNote(dryRun ? "Simulando… (não grava nada)" : "Rodando o curador…")
    try {
      await curator.run(dryRun)
      setCuratorDry(dryRun)
      setCuratorBusy(true)
    } catch (e) {
      setCuratorNote(String(e))
    }
  }

  async function saveMemory() {
    setMemSaving(true)
    setMemNote("")
    try {
      await files.write(`${projectDir}/.workdev-memory.md`, memValue)
      setMemNote("Salvo ✓")
    } catch (e) {
      setMemNote(String(e))
    } finally {
      setMemSaving(false)
    }
  }

  async function saveLessons() {
    setLessonsSaving(true)
    setLessonsNote("")
    try {
      await preview.saveLessons(lessonsValue)
      setLessonsNote("Salvo ✓")
    } catch (e) {
      setLessonsNote(String(e))
    } finally {
      setLessonsSaving(false)
    }
  }

  async function runAudit() {
    if (!model) return
    try {
      await git.checkpoint(projectDir, "antes da auditoria").catch(() => null)
      const created = await api.createSession(model, "orquestrador")
      const text =
        "Faça uma auditoria completa deste projeto: verifique qualidade do código, segurança, boas práticas, rode testes/build/lint quando existirem e liste os problemas por severidade com arquivo/linha e sugestão de correção. Não edite arquivos sem antes me avisar. Use o fluxo completo de orquestração (planejador, executores e revisor)."
      await api.prompt(created.id, text)
      setSessionId(created.id)
      setMessages([])
      setPermissions([])
      setRunning(true)
      setLive(null)
      setActivity("")
      setRightTab("tasks")
      setTaskView("graph")
      refreshSessions()
    } catch (e) {
      setError(String(e))
    }
  }

  async function newSessionWith(next: ModelRef, nextAgent = agent) {
    const created = await api.createSession(next, nextAgent || undefined)
    setSessionId(created.id)
    setMessages([])
    setPermissions([])
    setRunning(false)
    setLive(null)
    setActivity("")
    setFallbackNote(null)
    fallbackAttemptRef.current[created.id] = 0
    refreshSessions()
    return created
  }

  // Carga inicial: modelos (com retry no warm-up do servidor) + sessão salva/nova.
  useEffect(() => {
    let cancelled = false
    setDirectory(projectDir)
    preview.setProject(projectDir).catch(() => {})
    ;(async () => {
      try {
        let list = await api.models()
        for (let i = 0; i < 3 && list.length === 0; i++) {
          await new Promise((r) => setTimeout(r, 1200))
          list = await api.models()
        }
        if (cancelled) return
        setModels(list)
        const agentList = await api.agents().catch(() => [] as AgentInfo[])
        if (cancelled) return
        setAgents(agentList)
        const clineList = await cline.chats().catch(() => [] as ClineChatInfo[])
        if (cancelled) return
        setClineChats(clineList)
        const localList = await local.chats().catch(() => [] as LocalChatInfo[])
        if (cancelled) return
        setLocalChats(localList)
        local.models().then((m) => !cancelled && setLocalModels(m)).catch(() => {})
        const chosenAgent = agentList.some((a) => a.id === "orquestrador") ? "orquestrador" : "build"
        const resolveConfigured = async (agentId: string): Promise<ModelRef | null> => {
          try {
            const r = await agentConfig.getModel(agentId)
            return findModelByKey(list, r.model)
          } catch {
            return null
          }
        }
        const agentDefault = await resolveConfigured(chosenAgent)
        const initial = agentDefault ?? pickDefaultModel(list)
        setModel(initial)
        api.sessions().then((s) => !cancelled && setSessions(s)).catch(() => {})
        setAgent(chosenAgent)
        localStorage.setItem(AGENT_STORAGE, chosenAgent)
        loadDir(projectDir)

        const saved = localStorage.getItem(SESSION_STORAGE)
        if (saved && isClineSession(saved)) {
          const chatId = saved.slice(CLINE_PREFIX.length)
          if (clineList.some((c) => c.id === chatId && c.cwd === projectDir)) {
            if (cancelled) return
            setSessionId(saved)
            setAgent("cline")
            localStorage.setItem(AGENT_STORAGE, "cline")
            return
          }
          localStorage.removeItem(SESSION_STORAGE)
        } else if (saved && isLocalSession(saved)) {
          const chatId = saved.slice(LOCAL_PREFIX.length)
          if (localList.some((c) => c.id === chatId && c.cwd === projectDir)) {
            if (cancelled) return
            setSessionId(saved)
            setAgent("local")
            localStorage.setItem(AGENT_STORAGE, "local")
            return
          }
          localStorage.removeItem(SESSION_STORAGE)
        } else if (saved) {
          try {
            const found = await api.session(saved)
            if (found?.id && (!found.location?.directory || found.location.directory === projectDir)) {
              if (cancelled) return
              setSessionId(found.id)
              const foundAgent = found.agent || chosenAgent
              setAgent(foundAgent)
              localStorage.setItem(AGENT_STORAGE, foundAgent)
              const configured = await resolveConfigured(foundAgent)
              const effective =
                configured ?? findModelByKey(list, found.model ? modelKey(found.model) : null) ?? initial
              if (effective) {
                setModel(effective)
                localStorage.setItem(MODEL_STORAGE, modelKey(effective))
                if (configured && (!found.model || modelKey(found.model) !== modelKey(configured))) {
                  api.setModel(found.id, configured).catch(() => {})
                }
              }
              return
            }
          } catch {
            localStorage.removeItem(SESSION_STORAGE)
          }
        }
        if (initial) await newSessionWith(initial, chosenAgent)
      } catch (e) {
        setError(String(e))
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  // Ao trocar de sessão: carrega mensagens e permissões.
  useEffect(() => {
    if (!sessionId) return
    localStorage.setItem(SESSION_STORAGE, sessionId)
    setLive(null)
    setActivity("")
    let cancelled = false
    if (isClineSession(sessionId)) {
      stopClinePoll()
      setPermissions([])
      setChildPerms([])
      setAgent("cline")
      localStorage.setItem(AGENT_STORAGE, "cline")
      const chatId = sessionId.slice(CLINE_PREFIX.length)
      cline
        .messages(chatId)
        .then((res) => {
          if (cancelled) return
          setMessages(res.messages)
          setRunning(res.running)
          if (res.running) pollCline(chatId)
        })
        .catch((e) => !cancelled && setError(String(e)))
      return () => {
        cancelled = true
        stopClinePoll()
      }
    }
    if (isLocalSession(sessionId)) {
      stopLocalPoll()
      setPermissions([])
      setChildPerms([])
      setAgent("local")
      localStorage.setItem(AGENT_STORAGE, "local")
      const chatId = sessionId.slice(LOCAL_PREFIX.length)
      local
        .messages(chatId)
        .then((res) => {
          if (cancelled) return
          setMessages(res.messages)
          setRunning(res.running)
          if (res.running) pollLocal(chatId)
        })
        .catch((e) => !cancelled && setError(String(e)))
      return () => {
        cancelled = true
        stopLocalPoll()
      }
    }
    ;(async () => {
      try {
        const [msgs, perms] = await Promise.all([api.messages(sessionId), api.permissions(sessionId)])
        if (cancelled) return
        setMessages(msgs)
        setPermissions(perms)
        const lastUser = [...msgs].reverse().find((m) => m.type === "user")
        const lastIdle = [...msgs].reverse().find((m) => m.type === "idle")
        setRunning(!!lastUser && !lastIdle)
      } catch (e) {
        setError(String(e))
      }
    })()
    return () => {
      cancelled = true
    }
  }, [sessionId, pollCline, stopClinePoll, pollLocal, stopLocalPoll])

  const scheduleRefresh = useCallback(() => {
    if (refreshTimer.current) return
    refreshTimer.current = window.setTimeout(async () => {
      refreshTimer.current = null
      const sid = sessionRef.current
      if (!sid) return
      try {
        const msgs = await api.messages(sid)
        if (sessionRef.current === sid) setMessages(msgs)
      } catch {}
    }, 250)
  }, [])

  // Fallback automático: se a execução falhar (erro de modelo/provedor), troca o modelo da sessão e reenvia a última mensagem.
  async function tryFallback(sid: string, err?: { type?: string; message?: string }) {
    if (fallbackBusyRef.current.has(sid)) return
    const chain = (fallbacksRef.current[agentRef.current] ?? []).filter(Boolean)
    if (chain.length === 0) return
    const currentKey = modelRef.current ? modelKey(modelRef.current) : ""
    const curIdx = chain.indexOf(currentKey)
    const start = curIdx >= 0 ? curIdx + 1 : fallbackAttemptRef.current[sid] ?? 0
    const nextKey = chain.slice(start).find((k) => k !== currentKey)
    if (!nextKey) return
    const lastUser = [...messagesRef.current].reverse().find((m: any) => m.type === "user")
    const text =
      sentTextRef.current[sid] ?? (typeof lastUser?.text === "string" ? lastUser.text.trim() : "")
    const attached = sentFilesRef.current[sid] ?? filesFromMessage(lastUser)
    if (!text && (!attached || attached.length === 0)) return
    const slash = nextKey.indexOf("/")
    const next: ModelRef = { providerID: nextKey.slice(0, slash), id: nextKey.slice(slash + 1) }
    fallbackBusyRef.current.add(sid)
    fallbackAttemptRef.current[sid] = chain.indexOf(nextKey) + 1
    try {
      await api.setModel(sid, next)
      if (sessionRef.current === sid) setModel(next)
      const reason = shortValue(err?.message || err?.type || "erro", 100)
      setFallbackNote(`⚠ ${currentKey || "modelo atual"} falhou (${reason}) — tentando com ${nextKey}.`)
      for (let attempt = 0; ; attempt++) {
        try {
          await api.prompt(sid, text, attached)
          break
        } catch (e) {
          if (attempt >= 2) throw e
          await new Promise((r) => setTimeout(r, 400))
        }
      }
      if (sessionRef.current === sid) {
        setRunning(true)
        scheduleRefresh()
      }
    } catch (e) {
      setFallbackNote(`Fallback para ${nextKey} não iniciou: ${String(e).slice(0, 200)}`)
    } finally {
      fallbackBusyRef.current.delete(sid)
    }
  }

  // SSE global do opencode.
  useEffect(() => {
    const es = new EventSource("/api/event")
    const upsertLive = (messageID: string, patch: (l: LiveBlock) => LiveBlock) => {
      setLive((prev) => {
        const base: LiveBlock =
          prev && prev.messageID === messageID ? prev : { messageID, reasoning: {}, text: {} }
        return patch(base)
      })
    }
    es.onmessage = (e) => {
      let ev: any
      try {
        ev = JSON.parse(e.data)
      } catch {
        return
      }
      const sid: string | undefined = ev?.data?.sessionID
      const current = sessionRef.current

      if (ev.type === "permission.asked" || ev.type === "permission.replied") {
        if (sid === current && current) {
          api.permissions(current).then(setPermissions).catch(() => {})
        } else if (sid) {
          if (ev.type === "permission.asked") {
            api
              .permissions(sid)
              .then((list) =>
                setChildPerms((prev) => {
                  const seen = new Set(prev.map((p) => p.id))
                  return [...prev, ...list.filter((p) => !seen.has(p.id))]
                }),
              )
              .catch(() => {})
          } else {
            const requestID: string | undefined = ev.data?.requestID
            setChildPerms((prev) =>
              requestID ? prev.filter((p) => p.id !== requestID) : prev.filter((p) => p.sessionID !== sid),
            )
          }
        }
        return
      }
      if (ev.type === "session.tool.success") {
        const tool = ev?.data?.name
        if (tool === "edit" || tool === "write" || tool === "patch") {
          window.setTimeout(() => setReloadKey((k) => k + 1), 1000)
        }
      }
      if (ev.type === "session.created" || ev.type === "session.deleted") {
        refreshSessions()
        refreshActive()
      }
      if (
        ev.type === "session.execution.started" ||
        ev.type === "session.execution.succeeded" ||
        ev.type === "session.execution.failed" ||
        ev.type === "session.execution.interrupted"
      ) {
        refreshActive()
        refreshSessions()
        if (sid !== current) return
        const started = ev.type === "session.execution.started"
        setRunning(started)
        if (!started) {
          setLive(null)
          setActivity("")
        } else {
          setActivity("trabalhando…")
        }
        scheduleRefresh()
        if (ev.type === "session.execution.failed") {
          void tryFallback(sid, ev.data?.error)
        }
        return
      }
      if (ev.type === "session.retry.scheduled") {
        const reason = shortValue(ev?.data?.error?.message || ev?.data?.error?.type || "erro do provedor", 140)
        const attempt = ev?.data?.attempt ?? "?"
        if (sid === current && current) {
          setActivity(`erro: ${reason} — nova tentativa ${attempt}…`)
        } else if (sid) {
          setFallbackNote(`⚠ Subagente com erro: ${reason} (tentativa ${attempt}).`)
        }
        return
      }
      if (ev.type === "session.inbox.delivered" || ev.type === "session.inbox.cancelled") {
        if (sid === current) setQueueNote(null)
        return
      }
      if (!sid || sid !== current) return
      const d = ev.data
      if (ev.type === "session.step.started") {
        upsertLive(d.assistantMessageID, (l) => ({
          ...l,
          agent: d.agent ?? l.agent,
          model: d.model ?? l.model,
          reasoning: {},
          text: {},
        }))
        setActivity("pensando…")
        scheduleRefresh()
        return
      }
      if (ev.type === "session.text.started") {
        upsertLive(d.assistantMessageID, (l) => ({
          ...l,
          text: { ...l.text, [d.ordinal]: l.text[d.ordinal] ?? "" },
        }))
        setActivity("escrevendo…")
        return
      }
      if (ev.type === "session.text.delta") {
        upsertLive(d.assistantMessageID, (l) => ({
          ...l,
          text: { ...l.text, [d.ordinal]: (l.text[d.ordinal] ?? "") + (d.delta ?? "") },
        }))
        setActivity("escrevendo…")
        return
      }
      if (ev.type === "session.text.ended") {
        upsertLive(d.assistantMessageID, (l) => ({
          ...l,
          text: { ...l.text, [d.ordinal]: d.text ?? l.text[d.ordinal] ?? "" },
        }))
        return
      }
      if (ev.type === "session.reasoning.started") {
        upsertLive(d.assistantMessageID, (l) => ({
          ...l,
          reasoning: { ...l.reasoning, [d.ordinal]: l.reasoning[d.ordinal] ?? "" },
        }))
        setActivity("raciocinando…")
        return
      }
      if (ev.type === "session.reasoning.delta") {
        upsertLive(d.assistantMessageID, (l) => ({
          ...l,
          reasoning: { ...l.reasoning, [d.ordinal]: (l.reasoning[d.ordinal] ?? "") + (d.delta ?? "") },
        }))
        setActivity("raciocinando…")
        return
      }
      if (ev.type === "session.reasoning.ended") {
        upsertLive(d.assistantMessageID, (l) => ({
          ...l,
          reasoning: { ...l.reasoning, [d.ordinal]: d.text ?? l.reasoning[d.ordinal] ?? "" },
        }))
        return
      }
      if (ev.type === "session.tool.called" || ev.type === "session.tool.input.started") {
        setActivity(`usando ${d.name ?? "ferramenta"}…`)
        scheduleRefresh()
        return
      }
      if (ev.type === "session.tool.success" || ev.type === "session.tool.failed") {
        setActivity("processando…")
        scheduleRefresh()
        return
      }
      if (typeof ev.type === "string" && ev.type.startsWith("session.")) scheduleRefresh()
    }
    return () => es.close()
  }, [scheduleRefresh, refreshSessions, refreshActive])

  // Seleção de elemento no preview (inspector injetado).
  useEffect(() => {
    function onMessage(e: MessageEvent) {
      if (e.origin !== PREVIEW_ORIGIN) return
      if (e.source !== previewRef.current?.contentWindow) return
      const d = e.data
      if (!d || d.source !== "workdev-preview") return
      if (d.type === "selected" && d.element) {
        setSelectedEl(d.element as SelectedElement)
        setInspectOn(false)
        setRightTab("preview")
        window.setTimeout(() => composerRef.current?.focus(), 0)
      }
    }
    window.addEventListener("message", onMessage)
    return () => window.removeEventListener("message", onMessage)
  }, [])

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: "end" })
  }, [messages.length, live])

  // Status do preview (polling simples para logs/estado).
  useEffect(() => {
    let alive = true
    preview
      .status()
      .then((s) => alive && setPreviewState(s))
      .catch(() => {})
    const timer = window.setInterval(async () => {
      try {
        const s = await preview.status()
        if (alive) setPreviewState(s)
      } catch {}
    }, 2000)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [])

  // Polling dos status das sessões (painel Tarefas) e dos ativos.
  useEffect(() => {
    refreshActive()
    refreshSessions()
    const timer = window.setInterval(() => {
      refreshActive()
      refreshSessions()
    }, 1500)
    return () => clearInterval(timer)
  }, [refreshActive, refreshSessions])

  // Modelo de cada função (frontmatter do agente) — listado e trocável pelo usuário.
  useEffect(() => {
    Promise.all(
      ROLE_AGENTS.map(async ({ id }) => {
        try {
          const r = await agentConfig.getModel(id)
          return [id, r.model ?? ""] as const
        } catch {
          return [id, ""] as const
        }
      }),
    ).then((entries) => setRoleModels(Object.fromEntries(entries)))
  }, [])

  // Cadeia de fallback por função (config local do harness).
  useEffect(() => {
    loadRouting()
  }, [loadRouting])

  async function changeRoleModel(id: string, key: string) {
    setRoleNote("salvando…")
    if (key) void checkModel(key)
    try {
      const r = await agentConfig.setModel(id, key)
      setRoleModels((prev) => ({ ...prev, [id]: r.model ?? "" }))
      setRoleNote("salvo ✓")
      setAgentsPaneReload((n) => n + 1)
      if (key && agentRef.current === id) await syncCurrentSessionToAgent(id, key)
    } catch (e) {
      setRoleNote(String(e))
    }
  }

  async function refreshAgentsAfterEdit(name: string, model: string | null) {
    try {
      setAgents(await api.agents())
    } catch {}
    if (ROLE_AGENTS.some((r) => r.id === name)) {
      setRoleModels((prev) => ({ ...prev, [name]: model ?? "" }))
    }
    setAgentsPaneReload((n) => n + 1)
    if (model && agentRef.current === name) await syncCurrentSessionToAgent(name, model)
  }

  // Veredito do revisor (APROVADO/REPROVADO) lido da última resposta da sessão do revisor.
  useEffect(() => {
    for (const s of sessions) {
      if (s.agent !== "revisor" || active[s.id] || verdicts[s.id] || verdictTried.current.has(s.id)) continue
      verdictTried.current.add(s.id)
      api
        .messages(s.id)
        .then((msgs) => {
          let found: Verdict | null = null
          for (const m of [...msgs].reverse()) {
            if (m.type !== "assistant") continue
            const text = (m.content ?? [])
              .filter((p: any) => p.type === "text")
              .map((p: any) => p.text ?? "")
              .join("\n")
            const match =
              text.match(/RESULTADO\s*:\s*(APROVADO|REPROVADO)\b/i) ??
              text.match(/\b(APROVADO|REPROVADO)\b/)
            if (match) {
              found = match[1].toUpperCase() as Verdict
              break
            }
          }
          if (found) setVerdicts((prev) => ({ ...prev, [s.id]: found }))
        })
        .catch(() => {
          verdictTried.current.delete(s.id)
        })
    }
  }, [sessions, active, verdicts])

  const childrenOf = useMemo(() => {
    const map = new Map<string, SessionInfo[]>()
    for (const s of sessions) {
      if (!s.parentID) continue
      const arr = map.get(s.parentID) ?? []
      arr.push(s)
      map.set(s.parentID, arr)
    }
    for (const arr of map.values()) arr.sort((a, b) => (a.time?.created ?? 0) - (b.time?.created ?? 0))
    return map
  }, [sessions])
  const rootSession = useMemo(() => sessions.find((s) => s.id === sessionId) ?? null, [sessions, sessionId])
  const subagents = useMemo(() => (sessionId ? childrenOf.get(sessionId) ?? [] : []), [childrenOf, sessionId])
  const runningSubagents = useMemo(() => subagents.filter((s) => active[s.id]).length, [subagents, active])
  const subtreeRuns = useMemo(
    () => (sessionId ? !!active[sessionId] || anyRunningInTree(childrenOf, active, sessionId) : false),
    [sessionId, active, childrenOf],
  )

  const groups = useMemo(() => groupModels(models), [models])
  const visibleMessages = useMemo(
    () => messages.filter((m) => m.type === "user" || m.type === "assistant"),
    [messages],
  )
  const onCline = isClineSession(sessionId)
  const onLocal = isLocalSession(sessionId)
  const localChat = useMemo(
    () =>
      sessionId && isLocalSession(sessionId)
        ? localChats.find((c) => c.id === sessionId.slice(LOCAL_PREFIX.length)) ?? null
        : null,
    [localChats, sessionId],
  )
  const clineChat = useMemo(
    () =>
      sessionId && isClineSession(sessionId)
        ? clineChats.find((c) => c.id === sessionId.slice(CLINE_PREFIX.length)) ?? null
        : null,
    [clineChats, sessionId],
  )

  // Fallback de sincronização: se um evento SSE se perder (ou um subagente ficar órfão no
  // /api/session/active), reconcilia o estado "executando" com o motor a cada 2s.
  useEffect(() => {
    if (!sessionId || onLocal || onCline) return
    if (!running && !subtreeRuns) return
    let cancelled = false
    let ticks = 0
    let sawActive = false
    const tick = async () => {
      try {
        const act = await api.active()
        if (cancelled) return
        setActive(act)
        const tree = new Set<string>([sessionId])
        const collect = (id: string) => {
          for (const c of childrenOf.get(id) ?? []) {
            tree.add(c.id)
            collect(c.id)
          }
        }
        collect(sessionId)
        const any = [...tree].some((id) => act[id]?.type === "running")
        ticks++
        if (any) {
          sawActive = true
          return
        }
        if (sawActive || ticks >= 2) {
          setRunning(false)
          setLive(null)
          setActivity("")
          setQueueNote(null)
          scheduleRefresh()
          refreshSessions()
        }
      } catch {}
    }
    const timer = window.setInterval(() => void tick(), 2000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [running, subtreeRuns, sessionId, onLocal, onCline, childrenOf, scheduleRefresh, refreshSessions])

  const sidebarSessions = useMemo(() => {
    const clineRows: SessionInfo[] = clineChats
      .filter((c) => c.cwd === projectDir)
      .map((c) => ({
        id: CLINE_PREFIX + c.id,
        agent: "cline",
        title: c.title || "(sem título)",
        model: { providerID: c.provider || "cline", id: c.model || "" },
        time: { created: c.createdAt, updated: c.updatedAt },
        location: { directory: c.cwd },
      }))
    const localRows: SessionInfo[] = localChats
      .filter((c) => c.cwd === projectDir)
      .map((c) => ({
        id: LOCAL_PREFIX + c.id,
        agent: "local",
        title: c.title || "(sem título)",
        model: { providerID: "local", id: c.model || "" },
        time: { created: c.createdAt, updated: c.updatedAt },
        location: { directory: c.cwd },
      }))
    return [...sessions, ...clineRows, ...localRows].sort(
      (a, b) =>
        (b.time?.updated ?? b.time?.created ?? 0) - (a.time?.updated ?? a.time?.created ?? 0),
    )
  }, [sessions, clineChats, localChats, projectDir])
  const agentOptions = useMemo(() => {
    const list = agents.filter(
      (a) =>
        ((a.mode === "primary" || a.mode === "all") && !["compaction", "title", "summary"].includes(a.id)) ||
        a.id === "revisor",
    )
    if (agent && !list.some((a) => a.id === agent)) list.push({ id: agent, mode: "primary" })
    if (!list.some((a) => a.id === "cline")) {
      list.push({
        id: "cline",
        mode: "primary",
        description: "Cline — agente de programação autônomo (CLI do Cline) rodando no projeto",
      } as AgentInfo)
    }
    if (!list.some((a) => a.id === "local")) {
      list.push({
        id: "local",
        mode: "primary",
        description: "Local — conversa direta com um modelo da fila local, fora dos agentes do Harness",
      } as AgentInfo)
    }
    const order = ["orquestrador", "local", "cline", "build", "revisor", "plan"]
    return [...list].sort((a, b) => {
      const ia = order.indexOf(a.id)
      const ib = order.indexOf(b.id)
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib)
    })
  }, [agents, agent])

  function toggleInspect() {
    const next = !inspectOn
    setInspectOn(next)
    previewRef.current?.contentWindow?.postMessage(
      { source: "workdev-harness", type: "inspect", active: next },
      PREVIEW_ORIGIN,
    )
  }

  async function send() {
    const typed = input.trim()
    const selected = selectedEl
    const sid = sessionId
    const pending = pendingFiles
    if ((!typed && !selected && pending.length === 0) || !sid) return
    const localOrCline = isLocalSession(sid) || isClineSession(sid)
    // Local/Cline só aceitam uma mensagem por vez; nos agentes do motor dá para mandar durante a execução (steer).
    if (localOrCline && running) return
    const steer = !localOrCline && running
    const text = selected ? `${elementContext(selected)}\n\n${typed || "Altere este elemento."}` : typed
    let attached: PromptFile[] | undefined
    if (pending.length > 0) {
      try {
        const out: PromptFile[] = []
        for (const p of pending) {
          const dataUrl = await readFileAsDataUrl(p.file)
          if (!localOrCline && isZipAttachment(p)) {
            // O motor não lê zip como mídia: extraímos dentro do projeto aberto e passamos a pasta + lista de arquivos.
            const res = await preview.unzip(p.file.name, dataUrl.slice(dataUrl.indexOf(",") + 1))
            out.push({
              uri: res.uri,
              name: `${p.file.name} (extraído)`,
              description: `Conteúdo do zip extraído em ${res.dir} (${res.fileCount} arquivo(s)). Leia os arquivos com as ferramentas de arquivo.`,
            })
            out.push({
              uri: `data:text/plain;base64,${utf8Base64(res.manifest)}`,
              name: `conteudo-${p.file.name}.txt`,
              description: "Lista dos arquivos extraídos do zip.",
            })
          } else {
            out.push({ uri: dataUrl, name: p.file.name })
          }
        }
        attached = out
      } catch (e) {
        setError(`Não foi possível ler o anexo: ${e instanceof Error ? e.message : String(e)}`)
        return
      }
    }
    setInput("")
    setSelectedEl(null)
    setPendingFiles([])
    for (const p of pending) if (p.previewUrl) URL.revokeObjectURL(p.previewUrl)
    setInspectOn(false)
    setError(null)
    setFallbackNote(null)
    fallbackAttemptRef.current[sid] = 0
    sentTextRef.current[sid] = text
    sentFilesRef.current[sid] = attached
    try {
      if (isLocalSession(sid)) {
        const chatId = sid.slice(LOCAL_PREFIX.length)
        await local.prompt(chatId, text, attached)
        setRunning(true)
        pollLocal(chatId)
        return
      }
      const label = text || pending.map((p) => p.file.name).join(", ")
      await git.checkpoint(projectDir, `antes: ${shortValue(label, 70)}`).catch(() => null)
      if (isClineSession(sid)) {
        const chatId = sid.slice(CLINE_PREFIX.length)
        await cline.prompt(chatId, text, attached)
        setRunning(true)
        pollCline(chatId)
        return
      }
      await api.prompt(sid, text, attached, steer ? "steer" : undefined)
      setRunning(true)
      if (steer) setQueueNote("Mensagem enviada — será incorporada na próxima etapa do agente.")
      scheduleRefresh()
    } catch (e) {
      setError(String(e))
      setInput(typed)
      setSelectedEl(selected)
      setPendingFiles(
        pending.map((p) => ({
          ...p,
          previewUrl: p.kind === "image" || p.kind === "video" ? URL.createObjectURL(p.file) : undefined,
        })),
      )
    }
  }

  function addFiles(list: File[]) {
    if (list.length === 0) return
    const rejected: string[] = []
    const next: PendingAttachment[] = []
    for (const file of list) {
      if (file.size > MAX_ATTACH_BYTES) {
        rejected.push(`${file.name} (${fmtBytes(file.size)})`)
        continue
      }
      const kind = attachmentKind(file.type ?? "")
      next.push({
        id: `${Date.now()}-${next.length}-${Math.random().toString(36).slice(2, 8)}`,
        file,
        kind,
        previewUrl: kind === "image" || kind === "video" ? URL.createObjectURL(file) : undefined,
      })
    }
    if (rejected.length > 0) setError(`Acima de 20 MB, não anexado: ${rejected.join(", ")}`)
    if (next.length > 0) {
      setPendingFiles((prev) => [...prev, ...next])
    }
  }

  function removePendingFile(id: string) {
    setPendingFiles((prev) => {
      const target = prev.find((p) => p.id === id)
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl)
      return prev.filter((p) => p.id !== id)
    })
  }

  function preferredLocalModel(): string {
    const fromEngineLocal = model && model.providerID === "ollama" ? model.id : ""
    return fromEngineLocal || localModels.find((m) => m.id)?.id || ""
  }

  async function newLocalSession() {
    try {
      const list = await local.models().catch(() => [] as LocalModelInfo[])
      if (list.length > 0) setLocalModels(list)
      const preferred = preferredLocalModel()
      const { chat } = await local.create(projectDir, preferred)
      setLocalChats((prev) => [chat, ...prev.filter((c) => c.id !== chat.id)])
      setAgent("local")
      localStorage.setItem(AGENT_STORAGE, "local")
      await selectSession(LOCAL_PREFIX + chat.id)
    } catch (e) {
      setError(String(e))
    }
  }

  async function openLocalChat() {
    setFallbackNote(null)
    try {
      const list = await local.chats().catch(() => localChats)
      setLocalChats(list)
      const existing = list.find((c) => c.cwd === projectDir)
      if (existing) {
        setAgent("local")
        localStorage.setItem(AGENT_STORAGE, "local")
        await selectSession(LOCAL_PREFIX + existing.id)
        return
      }
      await newLocalSession()
    } catch (e) {
      setError(String(e))
    }
  }

  async function changeLocalModel(next: string) {
    if (!localChat) return
    const prevModel = localChat.model
    setLocalChats((prev) => prev.map((c) => (c.id === localChat.id ? { ...c, model: next } : c)))
    try {
      await local.setModel(localChat.id, next)
    } catch (e) {
      setLocalChats((prev) => prev.map((c) => (c.id === localChat.id ? { ...c, model: prevModel } : c)))
      setError(String(e))
    }
  }

  async function newSession() {
    if (agent === "local" || isLocalSession(sessionId)) {
      await newLocalSession()
      return
    }
    if (agent === "cline" || isClineSession(sessionId)) {
      try {
        const { chat } = await cline.create(projectDir)
        setClineChats((prev) => [chat, ...prev.filter((c) => c.id !== chat.id)])
        setAgent("cline")
        localStorage.setItem(AGENT_STORAGE, "cline")
        await selectSession(CLINE_PREFIX + chat.id)
      } catch (e) {
        setError(String(e))
      }
      return
    }
    const nextAgent = agents.some((a) => a.id === "orquestrador") ? "orquestrador" : agent
    const configured = await configuredAgentModel(nextAgent)
    const nextModel = configured ?? model ?? pickDefaultModel(models)
    if (!nextModel) return
    setAgent(nextAgent)
    localStorage.setItem(AGENT_STORAGE, nextAgent)
    setModel(nextModel)
    localStorage.setItem(MODEL_STORAGE, modelKey(nextModel))
    try {
      await newSessionWith(nextModel, nextAgent)
    } catch (e) {
      setError(String(e))
    }
  }

  // Abre uma sessão existente e alinha topo (agente/modelo) ao modelo configurado do agente.
  async function selectSession(id: string) {
    setSessionId(id)
    setFallbackNote(null)
    if (isClineSession(id)) {
      setAgent("cline")
      localStorage.setItem(AGENT_STORAGE, "cline")
      return
    }
    if (isLocalSession(id)) {
      setAgent("local")
      localStorage.setItem(AGENT_STORAGE, "local")
      return
    }
    try {
      const info = await api.session(id)
      if (!info) return
      const nextAgent = info.agent || agentRef.current
      if (info.agent) {
        setAgent(info.agent)
        localStorage.setItem(AGENT_STORAGE, info.agent)
      }
      const configured = await configuredAgentModel(nextAgent)
      if (configured) {
        setModel(configured)
        localStorage.setItem(MODEL_STORAGE, modelKey(configured))
        void checkModel(modelKey(configured))
        if (!info.model || modelKey(info.model) !== modelKey(configured)) {
          await api.setModel(id, configured).catch((e) => setError(String(e)))
        }
      } else if (info.model) {
        const found = findModelByKey(modelsRef.current, modelKey(info.model))
        if (found) {
          setModel(found)
          localStorage.setItem(MODEL_STORAGE, modelKey(found))
        }
      }
    } catch {
      // Se a sessão sumiu, o effect de mensagens já trata o erro.
    }
  }

  async function stopRun() {
    if (!sessionId) return
    if (isLocalSession(sessionId)) {
      stopLocalPoll()
      try {
        await local.interrupt(sessionId.slice(LOCAL_PREFIX.length))
      } catch (e) {
        setError(String(e))
      }
      setRunning(false)
      return
    }
    if (isClineSession(sessionId)) {
      stopClinePoll()
      try {
        await cline.interrupt(sessionId.slice(CLINE_PREFIX.length))
      } catch (e) {
        setError(String(e))
      }
      setRunning(false)
      return
    }
    try {
      const act = await api.active()
      const ids = new Set<string>([sessionId])
      const collect = (id: string) => {
        for (const c of childrenOf.get(id) ?? []) {
          ids.add(c.id)
          collect(c.id)
        }
      }
      collect(sessionId)
      const wasActive = act[sessionId]?.type === "running"
      setRunning(false)
      setLive(null)
      setActivity("")
      setQueueNote(null)
      // Interrompe a sessão e todos os descendentes ativos. Na sessão principal, resume=true
      // retoma o que o usuário digitou durante a execução (steer pendente), se houver.
      await Promise.all(
        [...ids].map((id) =>
          api.interrupt(id, id === sessionId && wasActive ? { resume: true } : undefined).catch(() => null),
        ),
      )
      // O motor encerra a execução de forma assíncrona: espera e interrompe de novo subagentes
      // que ainda estejam ativos (órfãos que travavam o botão "Parar" e o envio).
      for (let attempt = 0; attempt < 6; attempt++) {
        await new Promise((r) => setTimeout(r, 300))
        const next = await api.active().catch(() => null)
        if (!next) break
        setActive(next)
        const stubborn = [...ids].filter((id) => id !== sessionId && next[id]?.type === "running")
        if (stubborn.length === 0) break
        await Promise.all(stubborn.map((id) => api.interrupt(id).catch(() => null)))
      }
      void refreshActive()
      refreshSessions()
    } catch (e) {
      setError(String(e))
    }
  }

  async function changeModel(key: string) {
    if (isClineSession(sessionId) || isLocalSession(sessionId)) return
    const found = models.find((m) => modelKey(m) === key)
    if (!found) return
    const next: ModelRef = { providerID: found.providerID, id: found.id }
    setModel(next)
    void checkModel(key)
    setFallbackNote(null)
    localStorage.setItem(MODEL_STORAGE, key)
    if (sessionId) {
      fallbackAttemptRef.current[sessionId] = 0
      try {
        await api.setModel(sessionId, next)
      } catch (e) {
        setError(String(e))
      }
    }
    // O mesmo modelo vale para a função: agentes com arquivo .md gravam lá também.
    try {
      await agentConfig.getModel(agent)
      await agentConfig.setModel(agent, key)
      if (ROLE_AGENTS.some((r) => r.id === agent)) {
        setRoleModels((prev) => ({ ...prev, [agent]: key }))
      }
      setAgentsPaneReload((n) => n + 1)
      api.agents().then(setAgents).catch(() => {})
    } catch {
      // Agente embutido (ex.: build/plan) não tem .md: a escolha vale só para a sessão.
    }
  }

  async function replyPermission(targetSession: string, id: string, decision: "once" | "always" | "reject") {
    try {
      await api.replyPermission(targetSession, id, decision)
      if (targetSession === sessionRef.current) setPermissions((prev) => prev.filter((p) => p.id !== id))
      setChildPerms((prev) => prev.filter((p) => p.id !== id))
    } catch (e) {
      setError(String(e))
    }
  }

  async function changeAgent(next: string) {
    if (next === "local") {
      await openLocalChat()
      return
    }
    if (next === "cline") {
      await openClineChat()
      return
    }
    if (isClineSession(sessionId) || isLocalSession(sessionId)) {
      setAgent(next)
      setFallbackNote(null)
      localStorage.setItem(AGENT_STORAGE, next)
      const configured = await configuredAgentModel(next)
      const nextModel = configured ?? model ?? pickDefaultModel(models)
      if (nextModel) {
        setModel(nextModel)
        localStorage.setItem(MODEL_STORAGE, modelKey(nextModel))
        try {
          await newSessionWith(nextModel, next)
        } catch (e) {
          setError(String(e))
        }
      }
      return
    }
    setAgent(next)
    setFallbackNote(null)
    localStorage.setItem(AGENT_STORAGE, next)
    const configured = await configuredAgentModel(next)
    if (sessionId) {
      fallbackAttemptRef.current[sessionId] = 0
      try {
        await api.switchAgent(sessionId, next)
        if (configured) await api.setModel(sessionId, configured)
      } catch (e) {
        setError(String(e))
      }
    }
    if (configured) {
      setModel(configured)
      localStorage.setItem(MODEL_STORAGE, modelKey(configured))
      void checkModel(modelKey(configured))
    }
  }

  // Abre a conversa do Cline no projeto atual (reaproveita a mais recente) ou cria uma nova.
  async function openClineChat() {
    setFallbackNote(null)
    try {
      const list = await cline.chats().catch(() => clineChats)
      setClineChats(list)
      const existing = list.find((c) => c.cwd === projectDir)
      if (existing) {
        setAgent("cline")
        localStorage.setItem(AGENT_STORAGE, "cline")
        await selectSession(CLINE_PREFIX + existing.id)
        return
      }
      const { chat } = await cline.create(projectDir)
      setClineChats((prev) => [chat, ...prev.filter((c) => c.id !== chat.id)])
      setAgent("cline")
      localStorage.setItem(AGENT_STORAGE, "cline")
      await selectSession(CLINE_PREFIX + chat.id)
    } catch (e) {
      setError(String(e))
    }
  }

  async function toggleDir(entry: FsEntry) {
    const open = !expanded[entry.path]
    setExpanded((prev) => ({ ...prev, [entry.path]: open }))
    if (open && !tree[entry.path]) await loadDir(entry.path)
  }

  async function openFile(entry: FsEntry) {
    setFileError(null)
    setFileLoading(true)
    try {
      const f = await files.read(entry.path)
      setFile(f)
      setEditValue(f.content)
      setSavedNote("")
      setRightTab("code")
    } catch (e) {
      setFileError(String(e))
    } finally {
      setFileLoading(false)
    }
  }

  async function saveFile() {
    if (!file) return
    setSaving(true)
    setFileError(null)
    try {
      const saved = await files.write(file.path, editValue)
      setFile(saved)
      setEditValue(saved.content)
      setSavedNote("Salvo ✓")
      window.setTimeout(() => setReloadKey((k) => k + 1), 250)
    } catch (e) {
      setFileError(String(e))
    } finally {
      setSaving(false)
    }
  }

  async function openPicker(start?: string) {
    try {
      setPicker(await projects.list(start || projectDir))
    } catch (e) {
      setError(String(e))
    }
  }

  async function chooseProject() {
    if (!picker) return
    const dir = picker.path
    setProjectDir(dir)
    localStorage.setItem(PROJECT_STORAGE, dir)
    setDirectory(dir)
    setTree({})
    setExpanded({})
    setFile(null)
    setEditValue("")
    setSavedNote("")
    setGitState(null)
    setRestoreNote("")
    setRollbackPlan(null)
    setRightTab("preview")
    setPicker(null)
    try {
      if (previewState?.running) {
        setPreviewState(await preview.stop())
      }
    } catch {}
    try {
      await preview.setProject(dir)
    } catch (e) {
      setError(String(e))
      return
    }
    try {
      const [list] = await Promise.all([api.models(), api.agents().then(setAgents)])
      setModels(list)
      const nextAgent = agents.some((a) => a.id === "orquestrador") ? "orquestrador" : agent
      let configured: ModelRef | null = null
      try {
        configured = findModelByKey(list, (await agentConfig.getModel(nextAgent)).model)
      } catch {}
      const nextModel = configured ?? pickDefaultModel(list)
      if (nextModel) {
        setAgent(nextAgent)
        localStorage.setItem(AGENT_STORAGE, nextAgent)
        setModel(nextModel)
        localStorage.setItem(MODEL_STORAGE, modelKey(nextModel))
        await newSessionWith(nextModel, nextAgent)
      } else {
        setError("O workspace selecionado não tem modelos disponíveis.")
      }
      loadDir(dir)
      refreshSessions()
    } catch (e) {
      setError(String(e))
    }
  }

  async function startPreview() {
    setPreviewBusy(true)
    setPreviewError(null)
    try {
      const s = await preview.start(projectDir === WORKSPACE ? `${WORKSPACE}/demo-site` : projectDir)
      setPreviewState(s)
    } catch (e) {
      setPreviewError(String(e))
      preview
        .status()
        .then(setPreviewState)
        .catch(() => {})
    } finally {
      setPreviewBusy(false)
    }
  }

  async function stopPreview() {
    setPreviewBusy(true)
    setInspectOn(false)
    try {
      setPreviewState(await preview.stop())
    } catch (e) {
      setPreviewError(String(e))
    } finally {
      setPreviewBusy(false)
    }
  }

  return (
    <div className={`app ${maxRight ? "right-max" : ""}`}>
      <aside className="sidebar">
        <div className="brand">
          <img className="brand-logo" src="/logo.svg" alt="" />
          WorkDev <span>Harness</span>
        </div>
        <button className="btn primary new-session" onClick={newSession}>
          + Nova sessão
        </button>
        <div className="session-list">
          {sidebarSessions.map((s) => (
            <button
              key={s.id}
              className={`session ${s.id === sessionId ? "active" : ""}`}
              onClick={() => void selectSession(s.id)}
            >
              <span className="session-title">
                {s.parentID ? "↳ " : ""}
                {s.title || "(sem título)"}
              </span>
              <span className="session-model">
                {s.agent ? `${s.agent} · ` : ""}
                {s.model ? `${s.model.providerID}/${s.model.id}` : ""}
              </span>
            </button>
          ))}
        </div>

        <div className="revisor-model" aria-label="Modelo por função">
          <div className="revisor-model-head">
            <strong>Modelo por função</strong>
            {roleNote && <span>{roleNote}</span>}
          </div>
          {ROLE_AGENTS.map(({ id, label }) => (
            <label key={id} className="role-model-row" title={`Agente ${id} (agents/${id}.md)`}>
              <span>{label}</span>
              <select
                className="model-select"
                value={roleModels[id] ?? ""}
                onChange={(e) => changeRoleModel(id, e.target.value)}
              >
                <option value="">(padrão do motor)</option>
                {[...groups.entries()].map(([provider, list]) => (
                  <optgroup key={provider} label={providerOptionLabel(provider, health)}>
                    {list.map((m) => (
                      <option key={modelKey(m)} value={modelKey(m)} title={health.models[modelKey(m)]?.error}>
                        {modelOptionLabel(m, health)}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
            </label>
          ))}
          <span className="role-hint">
            Salvo no arquivo de cada agente em agents/; vale para as próximas sessões e subagentes.
          </span>
        </div>

        <div className="workspace" title={projectDir}>
          {projectDir.split("/").slice(-2).join("/")}
        </div>
        {picker && (
          <div className="picker-overlay" onClick={() => setPicker(null)}>
            <div className="picker" onClick={(e) => e.stopPropagation()}>
              <div className="picker-head">
                <strong>Escolher pasta do projeto</strong>
                <button className="btn small" onClick={() => setPicker(null)}>
                  ×
                </button>
              </div>
              <div className="picker-path" title={picker.path}>
                {picker.path}
              </div>
              <div className="picker-list">
                {picker.parent && (
                  <button className="tree-row dir" onClick={() => openPicker(picker.parent!)}>
                    <span className="tree-caret">↩</span> ..
                  </button>
                )}
                {picker.entries
                  .filter((e) => e.type === "dir")
                  .map((e) => (
                    <button key={e.path} className="tree-row dir" onClick={() => openPicker(e.path)}>
                      <span className="tree-caret">▸</span>
                      <span className="tree-name">{e.name}/</span>
                    </button>
                  ))}
              </div>
              <div className="picker-actions">
                <button className="btn primary" onClick={chooseProject}>
                  Usar esta pasta
                </button>
              </div>
            </div>
          </div>
        )}
      </aside>

      <section className="chat-pane">
        <header className="topbar">
          <div className="topbar-title">Chat</div>
          <div className="topbar-right">
            {onCline ? (
              <span
                className="cline-badge"
                title="O provedor e o modelo do Cline vêm do CLI (cline auth) — veja em Capacidades ou em .home/cline/data/settings"
              >
                Cline{clineChat ? ` · ${clineChat.provider}/${clineChat.model}` : ""}
              </span>
            ) : onLocal ? (
              <select
                className="model-select"
                value={localChat?.model ?? ""}
                onChange={(e) => void changeLocalModel(e.target.value)}
                title="Modelo local desta conversa (fila local 127.0.0.1:8791)"
              >
                {localChat?.model && !localModels.some((m) => m.id === localChat.model) && (
                  <option value={localChat.model}>{localChat.model}</option>
                )}
                {localModels.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name || m.id}
                  </option>
                ))}
              </select>
            ) : (
              <select
                className="model-select"
                value={model ? modelKey(model) : ""}
                onChange={(e) => changeModel(e.target.value)}
                title={
                  (model ? health.models[modelKey(model)]?.error : undefined) ??
                  (model && health.models[modelKey(model)]?.status === "ok"
                    ? "Modelo respondeu no teste"
                    : undefined) ??
                  `Modelo do agente ${agent} — alterar aqui também atualiza o "Modelo por função" e a aba Agentes`
                }
              >
                {[...groups.entries()].map(([provider, list]) => (
                  <optgroup key={provider} label={providerOptionLabel(provider, health)}>
                    {list.map((m) => (
                      <option key={modelKey(m)} value={modelKey(m)} title={health.models[modelKey(m)]?.error}>
                        {modelOptionLabel(m, health)}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
            )}
            <div
              className="agent-switch"
              role="group"
              aria-label="Agente da sessão"
              title="Agente desta sessão — o modelo dele vem de 'Modelo por função' (agents/<agente>.md) e aparece no seletor ao lado"
            >
              {agentOptions.map((a) => {
                const label =
                  a.id === "orquestrador"
                    ? "Orquestrador"
                    : a.id === "cline"
                      ? "Cline"
                    : a.id === "local"
                      ? "Local"
                    : a.id === "build"
                      ? "Build"
                      : a.id === "revisor"
                        ? "Revisor"
                        : a.id === "plan"
                          ? "Plan"
                          : a.id
                return (
                  <button
                    key={a.id}
                    type="button"
                    className={`agent-option ${agent === a.id ? "active" : ""}`}
                    onClick={() => changeAgent(a.id)}
                    title={a.description || a.id}
                    aria-pressed={agent === a.id}
                  >
                    {label}
                  </button>
                )
              })}
            </div>
            <span className={`dot ${subtreeRuns ? "running" : "idle"}`} title={subtreeRuns ? "executando" : "ocioso"} />
          </div>
        </header>

        {error && (
          <div className="error-bar">
            <span>{error}</span>
            <button onClick={() => setError(null)}>×</button>
          </div>
        )}
        {fallbackNote && (
          <div className="fallback-bar">
            <span>{fallbackNote}</span>
            <button onClick={() => setFallbackNote(null)}>×</button>
          </div>
        )}
        {queueNote && (
          <div className="fallback-bar">
            <span>⏳ {queueNote}</span>
            <button onClick={() => setQueueNote(null)}>×</button>
          </div>
        )}

        <div className="messages">
          {visibleMessages.length === 0 && (
            <div className="empty-chat">
              {onLocal ? (
                <>
                  <h2>Local</h2>
                  <p>
                    Conversa direta com um modelo da fila local (porta 8791), fora dos agentes do Harness: só
                    chat, sem ferramentas nem edição de arquivos. Escolha o modelo no seletor do topo.
                  </p>
                </>
              ) : onCline ? (
                <>
                  <h2>Cline</h2>
                  <p>
                    Agente autônomo do Cline CLI, isolado no projeto. As mensagens rodam uma por vez; o provedor
                    e a chave vêm da configuração do Cline (<code>cline auth</code>).
                  </p>
                </>
              ) : (
                <>
                  <h2>Bora construir</h2>
                  <p>
                    Peça uma mudança no projeto <code>{projectDir.split("/").slice(-2).join("/")}</code>. O preview à
                    direita atualiza sozinho.
                  </p>
                </>
              )}
            </div>
          )}
          {visibleMessages.map((m) =>
            m.type === "user" ? (
              <div key={m.id} className="msg user">
                <div className="bubble">
                  {(m.files ?? []).length > 0 && (
                    <div className="bubble-files">
                      {(m.files as any[]).map((f, i) => {
                        const src =
                          typeof f?.data === "string" && f.data
                            ? `data:${f.mime ?? "application/octet-stream"};base64,${f.data}`
                            : typeof f?.uri === "string" && !f.uri.startsWith("media:")
                              ? f.uri
                              : undefined
                        const name = f?.name ?? "anexo"
                        const mime = String(f?.mime ?? "")
                        if (src && mime.startsWith("image/")) {
                          return (
                            <a key={i} href={src} target="_blank" rel="noreferrer" title={name}>
                              <img className="bubble-image" src={src} alt={name} />
                            </a>
                          )
                        }
                        if (src && mime.startsWith("video/")) {
                          return (
                            <video key={i} className="bubble-video" src={src} controls preload="metadata" title={name} />
                          )
                        }
                        if (src && mime.startsWith("audio/")) {
                          return <audio key={i} className="bubble-audio" src={src} controls />
                        }
                        return src ? (
                          <a key={i} className="bubble-file" href={src} download={name} title={name}>
                            <span>📎</span>
                            <span>{name}</span>
                          </a>
                        ) : (
                          <span key={i} className="bubble-file">
                            <span>📎</span>
                            <span>{name}</span>
                          </span>
                        )
                      })}
                    </div>
                  )}
                  {m.text && <div className="bubble-text">{m.text}</div>}
                </div>
              </div>
            ) : (
              <div key={m.id} className={`msg assistant ${m.finish === "error" ? "failed" : ""}`}>
                <div className="role">
                  {m.agent ?? "assistant"} · {m.model?.providerID}/{m.model?.id}
                </div>
                {(m.content ?? []).map((part: any, i: number) => (
                  <Part key={i} part={part} />
                ))}
                {m.error && <div className="msg-error">{m.error.message ?? m.error.type}</div>}
              </div>
            ),
          )}
          {live && !visibleMessages.some((m) => m.id === live.messageID) && (
            <div className="msg assistant live">
              <div className="role">
                {live.agent ?? "assistant"}
                {live.model ? ` · ${live.model.providerID}/${live.model.id}` : ""} ·{" "}
                <span className="live-flag">ao vivo</span>
              </div>
              {Object.entries(live.reasoning)
                .sort((a, b) => Number(a[0]) - Number(b[0]))
                .map(([ordinal, text]) => (
                  <details key={`r${ordinal}`} className="reasoning">
                    <summary>raciocinando…</summary>
                    <pre>{text}</pre>
                  </details>
                ))}
              {Object.entries(live.text)
                .sort((a, b) => Number(a[0]) - Number(b[0]))
                .map(([ordinal, text]) => (
                  <div key={`t${ordinal}`} className="text live-text">
                    {text}
                    <span className="live-cursor">▌</span>
                  </div>
                ))}
              {Object.keys(live.text).length === 0 && <div className="live-wait">…</div>}
            </div>
          )}
          {running && (
            <div className="activity">
              <span className="spinner" />
              <span>{activity || "trabalhando…"}</span>
            </div>
          )}
          <div ref={bottomRef} />
        </div>

        {permissions.map((p) => (
          <div key={p.id} className="permission">
            <div className="permission-head">
              ⚠ {p.action} <span className="perm-res">{p.resources?.join(", ")}</span>
            </div>
            {p.message && <div className="permission-msg">{p.message}</div>}
            <div className="permission-actions">
              <button className="btn allow" onClick={() => replyPermission(p.sessionID, p.id, "once")}>
                Permitir
              </button>
              <button className="btn allow" onClick={() => replyPermission(p.sessionID, p.id, "always")}>
                Sempre
              </button>
              <button className="btn deny" onClick={() => replyPermission(p.sessionID, p.id, "reject")}>
                Negar
              </button>
            </div>
          </div>
        ))}

        {childPerms.map((p) => {
          const owner = sessions.find((s) => s.id === p.sessionID)
          return (
            <div key={p.id} className="permission child">
              <div className="permission-head">
                ⚠ {p.action} <span className="perm-res">{p.resources?.join(", ")}</span>
                <span className="perm-owner">
                  {owner?.agent ?? "subagente"} · {owner?.title ?? p.sessionID.slice(-6)}
                </span>
              </div>
              {p.message && <div className="permission-msg">{p.message}</div>}
              <div className="permission-actions">
                <button className="btn allow" onClick={() => replyPermission(p.sessionID, p.id, "once")}>
                  Permitir
                </button>
                <button className="btn allow" onClick={() => replyPermission(p.sessionID, p.id, "always")}>
                  Sempre
                </button>
                <button className="btn deny" onClick={() => replyPermission(p.sessionID, p.id, "reject")}>
                  Negar
                </button>
              </div>
            </div>
          )
        })}

        <div
          className={`composer${draggingFiles ? " dragging" : ""}`}
          onDragOver={(e) => {
            if (e.dataTransfer?.types?.includes("Files")) {
              e.preventDefault()
              setDraggingFiles(true)
            }
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDraggingFiles(false)
          }}
          onDrop={(e) => {
            e.preventDefault()
            setDraggingFiles(false)
            addFiles(Array.from(e.dataTransfer?.files ?? []))
          }}
        >
          {selectedEl && (
            <div className="el-chip">
              <span className="el-chip-tag">{selectedEl.tag}</span>
              <span className="el-chip-sel" title={selectedEl.selector}>
                {selectedEl.selector.length > 42 ? "…" + selectedEl.selector.slice(-42) : selectedEl.selector}
              </span>
              {selectedEl.text && <span className="el-chip-text">“{selectedEl.text.slice(0, 48)}”</span>}
              <button
                className="el-chip-x"
                title="Remover elemento selecionado"
                onClick={() => setSelectedEl(null)}
              >
                ×
              </button>
            </div>
          )}
          {pendingFiles.length > 0 && (
            <div className="attach-list">
              {pendingFiles.map((p) => (
                <div key={p.id} className="attach-chip" title={p.file.name}>
                  {p.previewUrl && p.kind === "image" ? (
                    <img className="attach-thumb" src={p.previewUrl} alt={p.file.name} />
                  ) : p.previewUrl && p.kind === "video" ? (
                    <video className="attach-thumb" src={p.previewUrl} muted preload="metadata" />
                  ) : (
                    <span className="attach-icon">📎</span>
                  )}
                  <span className="attach-name">{p.file.name}</span>
                  <span className="attach-size">{fmtBytes(p.file.size)}</span>
                  <button
                    type="button"
                    className="attach-x"
                    title="Remover anexo"
                    onClick={() => removePendingFile(p.id)}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}
          <textarea
            ref={composerRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onPaste={(e) => {
              const pasted = Array.from(e.clipboardData?.files ?? [])
              if (pasted.length > 0) {
                e.preventDefault()
                addFiles(pasted)
              }
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault()
                send()
              }
            }}
            placeholder={
              selectedEl
                ? "Descreva o que mudar neste elemento… (Enter envia)"
                : "Digite aqui sua mensagem para o agente… (Enter envia, Shift+Enter quebra linha)"
            }
            rows={3}
          />
          <div className="composer-actions">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                const list = Array.from(e.target.files ?? [])
                e.target.value = ""
                addFiles(list)
              }}
            />
            <button
              type="button"
              className="btn attach"
              title="Anexar arquivos, imagens, vídeos ou áudios (até 20 MB cada)"
              disabled={!sessionId}
              onClick={() => fileInputRef.current?.click()}
            >
              📎 Anexar
            </button>
            {(!running || !(onLocal || onCline)) && (
              <button
                className="btn primary"
                onClick={send}
                disabled={(!input.trim() && !selectedEl && pendingFiles.length === 0) || !sessionId}
              >
                Enviar
              </button>
            )}
            {running || subtreeRuns ? (
              <button className="btn danger" onClick={stopRun}>
                Parar
              </button>
            ) : null}
          </div>
        </div>
      </section>

      <section className="preview-pane">
        <div className="preview-head">
          <div className="preview-title tabs">
            <button
              className={`tab ${rightTab === "preview" ? "active" : ""}`}
              onClick={() => setRightTab("preview")}
            >
              Preview
            </button>
            <button
              className={`tab ${rightTab === "code" ? "active" : ""}`}
              onClick={() => {
                setRightTab("code")
                if (!tree[projectDir]) loadDir(projectDir)
              }}
            >
              Código
            </button>
            <button
              className={`tab ${rightTab === "tasks" ? "active" : ""}`}
              onClick={() => setRightTab("tasks")}
            >
              Tarefas{subagents.length > 0 ? ` (${subagents.length})` : ""}
            </button>
            <button
              className={`tab ${rightTab === "caps" ? "active" : ""}`}
              onClick={() => {
                setRightTab("caps")
                loadCaps()
              }}
            >
              Capacidades
            </button>
            <button
              className={`tab ${rightTab === "agents" ? "active" : ""}`}
              onClick={() => setRightTab("agents")}
            >
              Agentes
            </button>
            <button
              className={`tab ${rightTab === "providers" ? "active" : ""}`}
              onClick={() => {
                setRightTab("providers")
                loadProviders()
              }}
            >
              Provedores
            </button>
            <button
              className={`tab ${rightTab === "usage" ? "active" : ""}`}
              onClick={() => setRightTab("usage")}
            >
              Uso
            </button>
            <button
              className={`tab ${rightTab === "routing" ? "active" : ""}`}
              onClick={() => {
                setRightTab("routing")
                loadProviders()
                loadRouting()
              }}
            >
              Roteamento
            </button>
            <button
              className={`tab ${rightTab === "local" ? "active" : ""}`}
              onClick={() => {
                setRightTab("local")
                loadProviders()
              }}
            >
              Local
            </button>
            <button
              className={`tab ${rightTab === "git" ? "active" : ""}`}
              onClick={() => {
                setRightTab("git")
                loadGit()
              }}
            >
              Git
            </button>
            <button
              className={`tab ${rightTab === "memory" ? "active" : ""}`}
              onClick={() => {
                setRightTab("memory")
                loadMemory()
              }}
            >
              Memória
            </button>
          </div>
          {rightTab === "preview" ? (
            <div className="preview-actions">
              {previewState?.running ? (
                <>
                  <button className={`btn ${inspectOn ? "primary" : ""}`} onClick={toggleInspect}>
                    {inspectOn ? "Selecionando…" : "Selecionar elemento"}
                  </button>
                  <button className="btn" onClick={() => setReloadKey((k) => k + 1)}>
                    Recarregar
                  </button>
                  {previewState.url && (
                    <a className="btn" href={previewState.url} target="_blank" rel="noreferrer">
                      Abrir
                    </a>
                  )}
                  <button className="btn danger" onClick={stopPreview} disabled={previewBusy}>
                    Parar
                  </button>
                </>
              ) : (
                <button className="btn primary" onClick={startPreview} disabled={previewBusy}>
                  {previewBusy ? "Iniciando…" : "Iniciar preview"}
                </button>
              )}
            </div>
          ) : rightTab === "tasks" ? (
            <div className="preview-actions">
              <button
                className={`btn small ${taskView === "tree" ? "primary" : ""}`}
                onClick={() => setTaskView("tree")}
              >
                Árvore
              </button>
              <button
                className={`btn small ${taskView === "graph" ? "primary" : ""}`}
                onClick={() => setTaskView("graph")}
              >
                Grafo
              </button>
              <span className="task-count">
                {subagents.length} subagente(s) · {runningSubagents} executando
              </span>
            </div>
          ) : rightTab === "caps" ? (
            <div className="preview-actions">
              <button className="btn small" onClick={() => loadCaps()} disabled={capsLoading}>
                {capsLoading ? "Carregando…" : "Atualizar"}
              </button>
            </div>
          ) : rightTab === "agents" ? (
            <div className="preview-actions" />
          ) : rightTab === "providers" ? (
            <div className="preview-actions">
              <button className="btn small" onClick={() => loadProviders()} disabled={providersLoading}>
                {providersLoading ? "Carregando…" : "Atualizar"}
              </button>
            </div>
          ) : rightTab === "usage" ? (
            <div className="preview-actions" />
          ) : rightTab === "routing" ? (
            <div className="preview-actions">
              <button
                className="btn small"
                onClick={() => {
                  loadProviders()
                  loadRouting()
                }}
                disabled={providersLoading}
              >
                {providersLoading ? "Carregando…" : "Atualizar"}
              </button>
            </div>
          ) : rightTab === "local" ? (
            <div className="preview-actions" />
          ) : rightTab === "git" ? (
            <div className="preview-actions">
              <button className="btn small" onClick={runAudit} disabled={!model}>
                Auditar projeto
              </button>
              <button className="btn small" onClick={() => loadGit()} disabled={gitLoading}>
                {gitLoading ? "Carregando…" : "Atualizar"}
              </button>
            </div>
          ) : rightTab === "memory" ? (
            <div className="preview-actions">
              <button className="btn primary small" onClick={saveMemory} disabled={memSaving}>
                {memSaving ? "Salvando…" : "Salvar"}
              </button>
            </div>
          ) : (
            <div className="preview-actions">
              {file && <span className="file-size">{(file.size / 1024).toFixed(1)} KB</span>}
            </div>
          )}
          <button
            className={`btn small right-expand ${maxRight ? "primary" : ""}`}
            title={maxRight ? "Reduzir painel direito" : "Expandir painel direito para toda a largura"}
            onClick={() => {
              setMaxRight((v) => {
                const next = !v
                localStorage.setItem(MAX_RIGHT_STORAGE, next ? "1" : "0")
                return next
              })
            }}
          >
            {maxRight ? "⤡" : "⤢"}
          </button>
        </div>
        {rightTab === "preview" ? (
          <>
            {previewError && <div className="preview-error">{previewError}</div>}
            {inspectOn && (
              <div className="inspect-banner">Clique em um elemento do preview para pedir uma mudança.</div>
            )}
            <div className="preview-body">
              {previewState?.running && previewState.url ? (
                <iframe
                  ref={previewRef}
                  key={`${previewState.url}-${reloadKey}`}
                  src={`${PREVIEW_ORIGIN}/inspect`}
                  title="Preview"
                  onLoad={() => {
                    if (inspectOn) {
                      previewRef.current?.contentWindow?.postMessage(
                        { source: "workdev-harness", type: "inspect", active: true },
                        PREVIEW_ORIGIN,
                      )
                    }
                  }}
                />
              ) : (
                <div className="preview-empty">
                  <p>Nenhum preview rodando.</p>
                  <p className="hint">Inicia o dev server do projeto e mostra aqui.</p>
                </div>
              )}
            </div>
            <div className="preview-logs">
              <button className="logs-toggle" onClick={() => setShowLogs((v) => !v)}>
                {showLogs ? "▾" : "▸"} Logs
              </button>
              {showLogs && <pre>{previewState?.logs || "(sem logs)"}</pre>}
            </div>
          </>
        ) : rightTab === "tasks" ? (
          <div className="tasks-pane">
            {sessionId ? (
              taskView === "graph" ? (
                <>
                  <TaskGraph
                    root={rootSession ?? { id: sessionId, title: "Sessão atual" }}
                    active={active}
                    childrenOf={childrenOf}
                    currentId={sessionId}
                    onSelect={(id) => void selectSession(id)}
                    verdicts={verdicts}
                  />
                  {subagents.length === 0 && (
                    <div className="task-empty">
                      <p>Nenhum subagente ainda.</p>
                    </div>
                  )}
                </>
              ) : (
                <div className="task-tree">
                  <TaskNode
                    session={rootSession ?? { id: sessionId, title: "Sessão atual" }}
                    active={active}
                    childrenOf={childrenOf}
                    depth={0}
                    currentId={sessionId}
                    onSelect={(id) => void selectSession(id)}
                    verdicts={verdicts}
                  />
                  {subagents.length === 0 && (
                    <div className="task-empty">
                      <p>Nenhum subagente ainda.</p>
                      <p className="hint">
                        Peça algo como: “Use o subagente explore para mapear o projeto e me resumir a estrutura.”
                      </p>
                    </div>
                  )}
                </div>
              )
            ) : (
              <div className="preview-empty">
                <p>Selecione uma sessão.</p>
              </div>
            )}
          </div>
        ) : rightTab === "caps" ? (
          <CapabilitiesPane agents={agents} models={models} caps={caps} loading={capsLoading} />
        ) : rightTab === "agents" ? (
          <AgentsPane
            models={models}
            onChanged={refreshAgentsAfterEdit}
            health={health}
            onCheckModel={checkModel}
            refreshSignal={agentsPaneReload}
          />
        ) : rightTab === "providers" ? (
          <ProvidersPane
            integrations={integrations}
            models={models}
            loading={providersLoading}
            onRefresh={loadProviders}
            health={health}
            onTestProviders={() => checkProviders(models)}
          />
        ) : rightTab === "usage" ? (
          <UsagePane />
        ) : rightTab === "routing" ? (
          <RoutingPane
            models={models}
            sessions={sessions}
            roleModels={roleModels}
            onChangeRoleModel={changeRoleModel}
            fallbacks={fallbacks}
            onChangeFallbacks={setFallbacks}
            health={health}
            onCheckModel={checkModel}
          />
        ) : rightTab === "local" ? (
          <LocalPane models={models} health={health} onCheckModel={checkModel} />
        ) : rightTab === "git" ? (
          <div className="git-pane">
            {gitError && <div className="preview-error">{gitError}</div>}
            {restoreNote && <div className="memory-note">{restoreNote}</div>}
            {gitLoading && !gitState ? (
              <div className="hint">Carregando Git…</div>
            ) : gitState ? (
              <>
                <div>
                  <div className="git-branch">
                    {gitState.status.repo
                      ? `branch: ${gitState.status.branch || "(sem commits ainda)"}`
                      : "Este projeto ainda não é um repositório Git (será criado no primeiro checkpoint)."}
                  </div>
                  <div className="git-files">
                    {gitState.status.files.length === 0 ? (
                      <span className="hint">Sem alterações desde o último checkpoint.</span>
                    ) : (
                      gitState.status.files.map((f) => (
                        <span key={f.path} className={`git-file ${f.status}`} title={f.code}>
                          {f.status === "untracked" ? "?" : f.code} {f.path}
                        </span>
                      ))
                    )}
                  </div>
                </div>
                <div className="git-checkpoint">
                  <input
                    value={gitNote}
                    onChange={(e) => setGitNote(e.target.value)}
                    placeholder="Mensagem do checkpoint (ex.: antes do ajuste do título)"
                  />
                  <button className="btn primary" onClick={saveCheckpoint} disabled={gitLoading}>
                    Salvar checkpoint
                  </button>
                </div>
                <div className="git-section-title">Checkpoints</div>
                <div className="git-commits">
                  {gitState.log.length === 0 ? (
                    <div className="hint">
                      Nenhum checkpoint ainda. O primeiro é criado ao enviar uma mensagem ou salvar aqui.
                    </div>
                  ) : (
                    gitState.log.map((c) => (
                      <div key={c.hash} className="git-commit">
                        <div className="git-commit-info">
                          <div className="git-commit-subject">{c.subject}</div>
                          <div className="git-commit-meta">
                            <code>{c.short}</code> · {c.author} · {c.date}
                          </div>
                        </div>
                        <button className="btn small" onClick={() => rollbackTo(c.hash)}>
                          Restaurar
                        </button>
                      </div>
                    ))
                  )}
                </div>
                <div className="git-section-title">Diff atual</div>
                <pre className="git-diff">{gitState.diff || "(sem diff)"}</pre>
              </>
            ) : null}
          </div>
        ) : rightTab === "memory" ? (
          <div className="memory-pane">
            <div className="memory-section">
              <div className="memory-head">
                <div>
                  <div className="memory-title">Memória do projeto</div>
                  <div className="hint">
                    .workdev-memory.md — o agente lê automaticamente como instruções do projeto.
                  </div>
                </div>
              </div>
              {memNote && <div className="memory-note">{memNote}</div>}
              <textarea
                className="memory-editor"
                value={memValue}
                onChange={(e) => setMemValue(e.target.value)}
                placeholder="Decisões arquiteturais, convenções, preferências do projeto…"
                spellCheck={false}
              />
            </div>
            <div className="memory-section">
              <div className="memory-head">
                <div>
                  <div className="memory-title">Lições e aprendizados</div>
                  <div className="hint">
                    .home/memory/licoes.md — global, lido em toda sessão. O revisor grava lição automática ao reprovar; o agente usa guardar_licao.
                  </div>
                </div>
                <button className="btn primary small" onClick={saveLessons} disabled={lessonsSaving}>
                  {lessonsSaving ? "Salvando…" : "Salvar lições"}
                </button>
              </div>
              {lessonsNote && <div className="memory-note">{lessonsNote}</div>}
              <textarea
                className="memory-editor"
                value={lessonsValue}
                onChange={(e) => setLessonsValue(e.target.value)}
                placeholder="Lições automáticas do revisor e lições guardadas pelo agente aparecem aqui…"
                spellCheck={false}
              />
            </div>
            <div className="memory-section">
              <div className="memory-head">
                <div>
                  <div className="memory-title">Curador de skills</div>
                  <div className="hint">
                    .home/memory/curator.json — transforma lições e uso em skills próprias (skills/&lt;nome&gt;/SKILL.md).
                    Só mexe nas skills criadas por ele; as demais ficam intocadas. Ledger e relatório em .home/memory/.
                  </div>
                </div>
                <div className="curator-actions">
                  <label className="curator-check" title="Agendador automático do curador">
                    <input
                      type="checkbox"
                      checked={curatorState?.config.enabled ?? true}
                      onChange={(e) => saveCuratorSettings({ enabled: e.target.checked })}
                    />
                    Ativo
                  </label>
                  <button
                    className="btn small"
                    onClick={() => runCuratorNow(true)}
                    disabled={curatorBusy || Boolean(curatorState?.running)}
                  >
                    Simular
                  </button>
                  <button
                    className="btn primary small"
                    onClick={() => runCuratorNow(false)}
                    disabled={curatorBusy || Boolean(curatorState?.running)}
                  >
                    {curatorBusy || curatorState?.running ? "Rodando…" : "Rodar agora"}
                  </button>
                </div>
              </div>
              {curatorNote && <div className="memory-note">{curatorNote}</div>}
              {curatorState ? (
                <>
                  <div className="curator-fields">
                    <label>
                      Modelo
                      <input
                        className="curator-input"
                        value={curatorModel}
                        onChange={(e) => setCuratorModel(e.target.value)}
                        placeholder="deepseek/deepseek-flash"
                        spellCheck={false}
                      />
                    </label>
                    <label>
                      Intervalo (h)
                      <input
                        className="curator-input curator-num"
                        value={curatorInterval}
                        onChange={(e) => setCuratorInterval(e.target.value)}
                        inputMode="numeric"
                      />
                    </label>
                    <label>
                      Máx. ações
                      <input
                        className="curator-input curator-num"
                        value={curatorMaxActions}
                        onChange={(e) => setCuratorMaxActions(e.target.value)}
                        inputMode="numeric"
                      />
                    </label>
                    <button className="btn small" onClick={saveCuratorFields}>
                      Salvar config
                    </button>
                  </div>
                  <div className="hint">
                    Último ciclo:{" "}
                    {curatorState.state.last_run_at
                      ? new Date(curatorState.state.last_run_at).toLocaleString()
                      : "nunca"}{" "}
                    · skills: {curatorState.totalSkills} · lições pendentes: {curatorState.pendingLessons} · agendador:{" "}
                    {curatorState.schedulerActive ? "ativo" : "inativo"}
                  </div>
                  {curatorState.managed.length > 0 && (
                    <div className="hint">
                      Skills do curador:{" "}
                      {curatorState.managed
                        .map((m) => `${m.id} (${m.useCount} uso${m.useCount === 1 ? "" : "s"}, ${m.state})`)
                        .join(" · ")}
                    </div>
                  )}
                  <textarea
                    className="memory-editor curator-report"
                    value={curatorState.report || "(sem relatório ainda)"}
                    readOnly
                    spellCheck={false}
                  />
                </>
              ) : (
                <div className="hint">Carregando curador…</div>
              )}
            </div>
          </div>
        ) : (
          <div className="code-pane">
            <div className="code-side">
              <div className="project-box">
                <div className="project-path" title={projectDir}>
                  {projectDir.split("/").slice(-2).join("/")}
                </div>
                <button className="btn small" onClick={() => openPicker()}>
                  Trocar pasta
                </button>
              </div>
              <div className="file-tree">
                {tree[projectDir] ? (
                  <FileTree
                    path={projectDir}
                    tree={tree}
                    expanded={expanded}
                    openPath={file?.path}
                    depth={0}
                    onToggleDir={toggleDir}
                    onOpenFile={openFile}
                  />
                ) : (
                  <div className="hint">Carregando…</div>
                )}
              </div>
              {fileLoading && <div className="hint">Abrindo arquivo…</div>}
              {fileError && <div className="preview-error">{fileError}</div>}
            </div>
            <div className="code-main">
              {file ? (
                <>
                  <div className="editor-head">
                    <span className="file-view-head" title={file.path}>
                      {file.path}
                    </span>
                    <span className="hint">
                      {savedNote || (editValue !== file.content ? "alterações não salvas" : "salvo")}
                    </span>
                    <button
                      className="btn primary small"
                      onClick={saveFile}
                      disabled={saving || editValue === file.content}
                    >
                      {saving ? "Salvando…" : "Salvar"}
                    </button>
                  </div>
                  <textarea
                    className="editor"
                    value={editValue}
                    onChange={(e) => {
                      setEditValue(e.target.value)
                      setSavedNote("")
                    }}
                    spellCheck={false}
                  />
                </>
              ) : (
                <div className="preview-empty">
                  <p>Escolha um arquivo na árvore à esquerda.</p>
                  <p className="hint">Você pode editar aqui e salvar; o preview atualiza na hora.</p>
                </div>
              )}
            </div>
          </div>
        )}
      </section>

      {rollbackPlan && (
        <div
          className="picker-overlay"
          onClick={() => {
            if (!rollbackBusy) setRollbackPlan(null)
          }}
        >
          <div className="picker rollback-modal" onClick={(e) => e.stopPropagation()}>
            <div className="picker-head">
              <strong>
                Restaurar checkpoint {rollbackPlan.short}
                {rollbackPlan.subject ? ` — ${rollbackPlan.subject}` : ""}
              </strong>
              <button
                className="btn small"
                onClick={() => !rollbackBusy && setRollbackPlan(null)}
                disabled={rollbackBusy}
              >
                ×
              </button>
            </div>
            <div className="rollback-info">
              <p>
                O estado atual do projeto (incluindo arquivos não commitados) será salvo em um backup
                antes da restauração.
              </p>
              <p className="rollback-title">O que será perdido:</p>
              {rollbackPlan.files.length === 0 ? (
                <div className="hint">Nenhuma alteração — o projeto já está igual a este checkpoint.</div>
              ) : (
                <ul className="rollback-files">
                  {rollbackPlan.files.map((f: RestoreFile) => (
                    <li key={`${f.status}:${f.path}`}>
                      <code>{f.status}</code> {f.path} — <span className="hint">{f.action}</span>
                    </li>
                  ))}
                </ul>
              )}
              <p className="hint">
                A branch atual não é alterada. Arquivos ignorados, .env e chaves não entram no checkpoint nem
                são apagados.
              </p>
            </div>
            <div className="picker-actions">
              <button className="btn" onClick={() => setRollbackPlan(null)} disabled={rollbackBusy}>
                Cancelar
              </button>
              <button className="btn danger" onClick={confirmRollback} disabled={rollbackBusy}>
                {rollbackBusy ? "Restaurando…" : "Restaurar agora"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
