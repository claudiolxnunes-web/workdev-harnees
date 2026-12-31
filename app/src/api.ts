export const WORKSPACE = __WORKSPACE__

let directory = WORKSPACE
export function setDirectory(dir: string) {
  directory = dir
}
export function getDirectory() {
  return directory
}

export type ModelRef = { providerID: string; id: string; variant?: string }

export type ModelInfo = {
  providerID: string
  id: string
  name?: string
  family?: string
  capabilities?: { tools?: boolean; input?: string[]; output?: string[] }
  limit?: { context?: number; input?: number; output?: number }
  cost?: { input: number; output: number; cache?: { read?: number; write?: number } }[]
  enabled?: boolean
  status?: string
}

export type RoutingConfig = { fallbacks: Record<string, string[]> }

export type SessionInfo = {
  id: string
  parentID?: string | null
  agent?: string
  outcome?: "succeeded" | "failed" | "interrupted"
  title?: string
  model?: ModelRef
  cost?: number
  time?: { created?: number; updated?: number; busy?: number; idle?: number }
  location?: { directory?: string }
}

export type AgentInfo = {
  id: string
  mode?: string
  description?: string
}

export type FsEntry = { name: string; path: string; type: "dir" | "file"; size: number }
export type FsListing = { path: string; name: string; parent: string | null; entries: FsEntry[] }
export type FsFile = { path: string; name: string; size: number; content: string }

export type SkillInfo = { id: string; name?: string; description?: string; path?: string }
export type CommandInfo = { name: string; description?: string }
export type PluginInfo = {
  id?: string
  source?: { type?: string; path?: string }
  features?: Record<string, boolean>
  state?: { status?: string }
}
export type McpServer = { name: string; status?: unknown; title?: string }
export type IntegrationConnection = {
  type: "credential" | "env"
  id?: string
  label?: string
  method?: "key" | "oauth" | "external"
  name?: string
  status?: { status?: string; message?: string; url?: string }
}
export type IntegrationMethod = {
  type: "key" | "env" | "oauth" | "external" | "command"
  label?: string
  names?: string[]
  id?: string
  form?: IntegrationFormField[]
}
export type IntegrationFormField = {
  key: string
  title?: string
  description?: string
  type?: string
  placeholder?: string
  required?: boolean
  hidden?: boolean
  options?: { value: string; label: string; description?: string }[]
}
export type IntegrationInfo = {
  id: string
  name: string
  methods: IntegrationMethod[]
  connections: IntegrationConnection[]
}
export type AgentPermission = { action: string; resource: string; effect: "allow" | "ask" | "deny"; comment?: string }
export type AgentConfigFile = {
  name: string
  description: string
  mode: "primary" | "subagent" | "all" | string
  model: string | null
  permissions: AgentPermission[]
  prompt: string
}
export type SelectedElement = {
  selector: string
  tag: string
  text: string
  attrs?: Record<string, string>
  styles?: Record<string, string>
  html?: string
  rect?: { x: number; y: number; width: number; height: number }
}

export type PromptFile = { uri: string; name?: string; description?: string }

export type PermissionRequest = {
  id: string
  sessionID: string
  action: string
  resources: string[]
  message?: string
  metadata?: Record<string, unknown>
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  })
  if (!res.ok) {
    const text = await res.text().catch(() => "")
    let message = text
    try {
      const body = JSON.parse(text) as { message?: string; error?: string }
      message = body.message ?? body.error ?? text
    } catch {}
    throw new Error(`${res.status} — ${message.slice(0, 500)}`)
  }
  if (res.status === 204) return undefined as T
  return (await res.json()) as T
}

const withDir = (path: string) => {
  const separator = path.includes("?") ? "&" : "?"
  return `${path}${separator}directory=${encodeURIComponent(directory)}`
}

export const api = {
  models: async () => (await request<{ data: ModelInfo[] }>(withDir("/api/model"))).data,
  agents: async () => (await request<{ data: AgentInfo[] }>(withDir("/api/agent"))).data,
  skills: async () => (await request<{ data: SkillInfo[] }>(withDir("/api/skill"))).data,
  commands: async () => (await request<{ data: CommandInfo[] }>(withDir("/api/command"))).data,
  plugins: async () => (await request<{ data: PluginInfo[] }>(withDir("/api/plugin"))).data,
  mcp: async () => (await request<{ data: McpServer[] }>(withDir("/api/mcp"))).data,
  integrations: async () => (await request<{ data: IntegrationInfo[] }>(withDir("/api/integration"))).data,
  connectIntegrationKey: (integrationID: string, key: string, answer?: Record<string, string | number | boolean>) =>
    request<void>(withDir(`/api/integration/${encodeURIComponent(integrationID)}/connect/key`), {
      method: "POST",
      body: JSON.stringify(answer && Object.keys(answer).length > 0 ? { key, answer } : { key }),
    }),
  // Testa um modelo de verdade com um "ping" mínimo pelo próprio motor.
  testModel: async (model: ModelRef, timeoutMs = 30000) => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      return await request<{ data: { text: string } }>(withDir("/api/experimental/generate/text"), {
        method: "POST",
        body: JSON.stringify({ prompt: "ping", model: { providerID: model.providerID, id: model.id } }),
        signal: controller.signal,
      })
    } catch (e) {
      if ((e as { name?: string })?.name === "AbortError") {
        throw new Error(`${Math.round(timeoutMs / 1000)}s sem resposta (tempo esgotado)`)
      }
      throw e
    } finally {
      clearTimeout(timer)
    }
  },
  disconnectCredential: (credentialID: string) =>
    request<void>(`/api/credential/${encodeURIComponent(credentialID)}`, { method: "DELETE" }),
  sessions: async () => (await request<{ data: SessionInfo[] }>(withDir("/api/session?limit=200"))).data,
  active: async () =>
    (await request<{ data: Record<string, { type: string }> }>("/api/session/active")).data,
  session: async (sessionID: string) =>
    (await request<{ data: SessionInfo }>(withDir(`/api/session/${encodeURIComponent(sessionID)}`))).data,
  createSession: async (model: ModelRef, agent?: string) =>
    (
      await request<{ data: SessionInfo }>("/api/session", {
        method: "POST",
        body: JSON.stringify({
          model,
          ...(agent ? { agent } : {}),
          location: { directory },
        }),
      })
    ).data,
  messages: async (sessionID: string) =>
    (await request<{ data: any[] }>(`/api/session/${encodeURIComponent(sessionID)}/message?limit=200&order=asc`)).data,
  prompt: (sessionID: string, text: string, files?: PromptFile[], delivery?: "steer" | "queue") =>
    request<any>(`/api/session/${encodeURIComponent(sessionID)}/prompt`, {
      method: "POST",
      body: JSON.stringify({
        text,
        ...(files && files.length > 0 ? { files } : {}),
        ...(delivery ? { delivery } : {}),
      }),
    }),
  interrupt: (sessionID: string, options?: { resume?: boolean }) =>
    request<void>(
      `/api/session/${encodeURIComponent(sessionID)}/interrupt${options?.resume ? "?resume=true" : ""}`,
      { method: "POST" },
    ),
  setModel: (sessionID: string, model: ModelRef) =>
    request<any>(`/api/session/${encodeURIComponent(sessionID)}/model`, {
      method: "POST",
      body: JSON.stringify({ model }),
    }),
  switchAgent: (sessionID: string, agent: string) =>
    request<any>(`/api/session/${encodeURIComponent(sessionID)}/agent`, {
      method: "POST",
      body: JSON.stringify({ agent }),
    }),
  permissions: async (sessionID: string) =>
    (await request<{ data: PermissionRequest[] }>(`/api/session/${encodeURIComponent(sessionID)}/permission`)).data,
  replyPermission: (sessionID: string, requestID: string, decision: "once" | "always" | "reject") =>
    request<void>(
      `/api/session/${encodeURIComponent(sessionID)}/permission/${encodeURIComponent(requestID)}/reply`,
      { method: "POST", body: JSON.stringify({ decision }) },
    ),
}

export type PreviewStatus = {
  running: boolean
  url: string | null
  dir: string | null
  command: string | null
  script: string | null
  error: string | null
  startedAt: number | null
  logs: string
}

export type LocalQueueJob = {
  id: number
  model: string
  kind: "ollama" | "llama"
  path: string
  status: string
  queuedAt: number
  startedAt?: number
  endedAt?: number
  elapsedMs: number
  waitingMs: number
  error?: string
  position?: number
}
export type LocalQueueStatus = {
  ok: boolean
  active: LocalQueueJob | null
  pending: LocalQueueJob[]
  history: LocalQueueJob[]
  loadedOllama: { name: string; size_vram?: number }[]
  llama: { alias: string; baseUrl: string; external: boolean; startedAt: number } | null
  profiles: {
    alias: string
    name: string
    kind: "gguf" | "url"
    ctx: number
    vision: boolean
    tools: boolean
    hasGguf: boolean
    running: boolean
  }[]
  gpu: { index: number; name: string; usedMiB: number; totalMiB: number }[] | null
  llamaDevices: string | null
  configPath: string
  ollamaUrl: string
  queueLength: number
}

export type UsageTokens = {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
  total: number
}
export type UsageBucket = { cost: number; requests: number; tokens: UsageTokens }
export type UsageBalance = {
  kind: "balance" | "credits" | "local" | "none" | "error"
  currency?: string
  remaining?: number
  total?: number
  used?: number
  available?: boolean
  online?: boolean
  details: { label: string; value: string }[]
  note?: string
}
export type UsageProvider = {
  providerID: string
  name: string
  connected: boolean
  local: boolean
  today: UsageBucket
  month: UsageBucket
  all: UsageBucket
  lastUsed: number | null
  freeModels: number
  totalModels: number
  balance: UsageBalance
}
export type UsageModel = {
  providerID: string
  modelID: string
  name?: string
  free: boolean
  today: UsageBucket
  month: UsageBucket
  all: UsageBucket
}
export type UsageAgent = {
  agent: string
  label: string
  model: string | null
  fallbacks: string[]
  today: UsageBucket
  month: UsageBucket
  all: UsageBucket
}
export type UsageReport = {
  generatedAt: number
  totals: { today: UsageBucket; week: UsageBucket; month: UsageBucket; all: UsageBucket }
  daily: { date: string; cost: number; requests: number; tokens: number }[]
  providers: UsageProvider[]
  models: UsageModel[]
  agents: UsageAgent[]
  notes: string[]
}

export const preview = {
  status: () => request<PreviewStatus>("/preview/status"),
  queue: () => request<LocalQueueStatus>("/preview/queue"),
  clearQueue: () =>
    request<{ ok: boolean; cleared: number }>("/preview/queue/clear", { method: "POST", body: JSON.stringify({}) }),
  setProject: (dir: string) =>
    request<{ ok: boolean; projectRoot: string }>("/preview/project", {
      method: "POST",
      body: JSON.stringify({ dir }),
    }),
  start: (dir: string) => request<PreviewStatus>("/preview/start", { method: "POST", body: JSON.stringify({ dir }) }),
  stop: () => request<PreviewStatus>("/preview/stop", { method: "POST", body: JSON.stringify({}) }),
  lessons: () => request<{ content: string; path?: string }>("/preview/lessons"),
  saveLessons: (content: string) =>
    request<{ ok: boolean; path?: string }>("/preview/lessons", {
      method: "POST",
      body: JSON.stringify({ content }),
    }),
  unzip: (name: string, data: string) =>
    request<{ ok: boolean; dir: string; uri: string; name: string; fileCount: number; totalBytes: number; manifest: string }>(
      "/preview/attachments/zip",
      { method: "POST", body: JSON.stringify({ name, data }) },
    ),
  usage: (refresh = false) => request<UsageReport>(`/preview/usage${refresh ? "?refresh=1" : ""}`),
}

export type CuratorConfig = {
  enabled: boolean
  intervalHours: number
  model: string
  staleAfterDays: number
  archiveAfterDays: number
  maxActions: number
}

export type CuratorManagedSkill = {
  id: string
  description: string
  useCount: number
  patchCount: number
  state: string
  createdAt?: string
  lastUsedAt?: string
  lastPatchedAt?: string
}

export type CuratorStatus = {
  config: CuratorConfig
  state: {
    last_run_at: string | null
    last_trigger: string | null
    last_model: string | null
    last_summary: string
    last_error: string | null
    last_duration_ms: number | null
    run_count: number
    promoted_lessons: Record<string, string>
    reviewed_lessons: Record<string, string>
  }
  running: boolean
  report: string
  managed: CuratorManagedSkill[]
  totalSkills: number
  pendingLessons: number
  promotedLessons: number
  schedulerActive: boolean
}

export const curator = {
  status: () => request<CuratorStatus>("/preview/curator"),
  save: (patch: Partial<CuratorConfig>) =>
    request<{ ok: boolean; config: CuratorConfig; status: CuratorStatus }>("/preview/curator/settings", {
      method: "POST",
      body: JSON.stringify(patch),
    }),
  run: (dryRun = false) =>
    request<{ started: boolean; dryRun?: boolean }>("/preview/curator/run", {
      method: "POST",
      body: JSON.stringify({ dryRun }),
    }),
}

export type ClineConfig = { configured: boolean; provider: string; model: string; baseUrl: string }
export type ClineChatInfo = {
  id: string
  title: string
  cwd: string
  provider: string
  model: string
  createdAt: number
  updatedAt: number
  running: boolean
}
export type ClineChatMessages = { messages: any[]; running: boolean }

export const cline = {
  config: () => request<ClineConfig>("/preview/cline/config"),
  chats: async () => (await request<{ chats: ClineChatInfo[] }>("/preview/cline/chats")).chats,
  create: (cwd: string, title?: string) =>
    request<{ chat: ClineChatInfo }>("/preview/cline/chats", {
      method: "POST",
      body: JSON.stringify({ cwd, title }),
    }),
  messages: (session: string) =>
    request<ClineChatMessages>(`/preview/cline/messages?session=${encodeURIComponent(session)}`),
  prompt: (session: string, text: string, files?: PromptFile[]) =>
    request<{ ok: boolean }>("/preview/cline/prompt", {
      method: "POST",
      body: JSON.stringify({ session, text, files }),
    }),
  interrupt: (session: string) =>
    request<{ ok: boolean }>("/preview/cline/interrupt", {
      method: "POST",
      body: JSON.stringify({ session }),
    }),
}

export type LocalModelInfo = { id: string; name?: string }
export type LocalChatInfo = {
  id: string
  title: string
  cwd: string
  model: string
  createdAt: number
  updatedAt: number
  running: boolean
}
export type LocalChatMessages = { messages: any[]; running: boolean }

export const local = {
  models: async () => (await request<{ models: LocalModelInfo[] }>("/preview/local/models")).models,
  chats: async () => (await request<{ chats: LocalChatInfo[] }>("/preview/local/chats")).chats,
  create: (cwd: string, model?: string, title?: string) =>
    request<{ chat: LocalChatInfo }>("/preview/local/chats", {
      method: "POST",
      body: JSON.stringify({ cwd, model, title }),
    }),
  messages: (session: string) =>
    request<LocalChatMessages>(`/preview/local/messages?session=${encodeURIComponent(session)}`),
  prompt: (session: string, text: string, files?: PromptFile[]) =>
    request<{ ok: boolean }>("/preview/local/prompt", {
      method: "POST",
      body: JSON.stringify({ session, text, files }),
    }),
  interrupt: (session: string) =>
    request<{ ok: boolean }>("/preview/local/interrupt", {
      method: "POST",
      body: JSON.stringify({ session }),
    }),
  setModel: (session: string, model: string) =>
    request<{ ok: boolean }>("/preview/local/model", {
      method: "POST",
      body: JSON.stringify({ session, model }),
    }),
}

export const projects = {
  list: (path: string) => request<FsListing>(`/preview/projects/list?path=${encodeURIComponent(path)}`),
}

export const agentConfig = {
  getModel: (name: string) =>
    request<{ agent: string; model: string | null }>(`/preview/agent-model?agent=${encodeURIComponent(name)}`),
  setModel: (name: string, model: string) =>
    request<{ ok: boolean; agent: string; model: string | null }>("/preview/agent-model", {
      method: "POST",
      body: JSON.stringify({ agent: name, model }),
    }),
  list: async () => (await request<{ agents: AgentConfigFile[] }>("/preview/agents")).agents,
  get: (name: string) => request<AgentConfigFile>(`/preview/agent?agent=${encodeURIComponent(name)}`),
  save: (agent: Omit<AgentConfigFile, "model"> & { model: string; create?: boolean }) =>
    request<{ ok: boolean; agent: AgentConfigFile }>("/preview/agent", {
      method: "POST",
      body: JSON.stringify(agent),
    }),
}

export const routing = {
  get: () => request<RoutingConfig>("/preview/routing"),
  save: (fallbacks: Record<string, string[]>) =>
    request<RoutingConfig & { ok?: boolean }>("/preview/routing", {
      method: "POST",
      body: JSON.stringify({ fallbacks }),
    }),
}

export const files = {
  list: (path: string) => request<FsListing>(`/preview/fs/list?path=${encodeURIComponent(path)}`),
  read: (path: string) => request<FsFile>(`/preview/fs/read?path=${encodeURIComponent(path)}`),
  write: (path: string, content: string) =>
    request<FsFile>("/preview/fs/write", { method: "POST", body: JSON.stringify({ path, content }) }),
}

export type GitFile = { path: string; code: string; status: string }
export type GitCommit = { id?: string; hash: string; short: string; subject: string; date: string; author: string }
export type GitStatus = { repo: boolean; branch: string | null; files: GitFile[] }
export type GitLog = { repo: boolean; commits: GitCommit[] }
export type RestoreFile = { path: string; status: "M" | "A" | "D"; action: string }
export type RollbackPreview = { ok: boolean; hash: string; short: string; subject?: string; files: RestoreFile[] }
export type RollbackResult = {
  ok: boolean
  hash?: string
  short?: string
  backup?: { id: string; hash: string; short: string }
  lost?: RestoreFile[]
  branch?: string | null
  files?: GitFile[]
  needsConfirm?: boolean
}

export const git = {
  status: (dir: string) => request<GitStatus>(`/preview/git/status?dir=${encodeURIComponent(dir)}`),
  log: (dir: string) => request<GitLog>(`/preview/git/log?dir=${encodeURIComponent(dir)}`),
  diff: (dir: string) => request<{ repo: boolean; diff: string }>(`/preview/git/diff?dir=${encodeURIComponent(dir)}`),
  checkpoint: (dir: string, message: string) =>
    request<{ ok: boolean; id?: string; hash: string | null; message: string }>("/preview/git/checkpoint", {
      method: "POST",
      body: JSON.stringify({ dir, message }),
    }),
  rollbackPreview: (dir: string, hash: string) =>
    request<RollbackPreview>("/preview/git/rollback-preview", {
      method: "POST",
      body: JSON.stringify({ dir, hash }),
    }),
  rollback: (dir: string, hash: string, confirm = false) =>
    request<RollbackResult>("/preview/git/rollback", {
      method: "POST",
      body: JSON.stringify({ dir, hash, confirm }),
    }),
}
