// Integração do Cline CLI ao WorkDev Harness.
// Conversas são armazenadas em .home/cline-chats.json; cada mensagem dispara
// um processo `cline --json` dentro do sandbox landlock-run (--cline), que só
// libera leitura de .home/cline e escrita em .home/cline/data além do projeto.
import { spawn, type ChildProcess } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { basename, extname, resolve } from "node:path"

const HARNESS_DIR = resolve(import.meta.dir, "..")
const HOME_DIR = resolve(HARNESS_DIR, ".home")
const CHATS_FILE = resolve(HOME_DIR, "cline-chats.json")
const UPLOAD_DIR = resolve(HOME_DIR, "cline-uploads")
const CLINE_DIR = resolve(HOME_DIR, "cline")
const CLINE_BIN = resolve(CLINE_DIR, "node_modules/cline/bin/cline")
const CLINE_CONFIG = resolve(CLINE_DIR, "config")
const CLINE_DATA = resolve(CLINE_DIR, "data")
const SANDBOX_BIN = process.env.WORKDEV_SANDBOX_BIN || resolve(HOME_DIR, "bin/landlock-run")
const NODE_BIN = "/usr/bin/node"

export type ClineFile = { name: string; mime?: string; uri?: string }
export type ClineInfo = {
  id: string
  title: string
  cwd: string
  provider: string
  model: string
  createdAt: number
  updatedAt: number
  running: boolean
}
type StoredChat = Omit<ClineInfo, "running"> & { messages: any[] }

const runs = new Map<string, { proc: ChildProcess; aborted: boolean }>()

function readStore(): StoredChat[] {
  try {
    const raw = JSON.parse(readFileSync(CHATS_FILE, "utf8"))
    if (Array.isArray(raw)) return raw
    if (raw && Array.isArray(raw.chats)) return raw.chats
  } catch {
    /* primeira execução */
  }
  return []
}

function writeStore(chats: StoredChat[]) {
  mkdirSync(HOME_DIR, { recursive: true })
  const tmp = `${CHATS_FILE}.tmp`
  writeFileSync(tmp, `${JSON.stringify({ chats }, null, 2)}\n`, "utf8")
  renameSync(tmp, CHATS_FILE)
}

function saveStore(chats: StoredChat[], chat: StoredChat) {
  const i = chats.findIndex((c) => c.id === chat.id)
  if (i >= 0) chats[i] = chat
  else chats.push(chat)
  writeStore(chats)
}

function findChat(id: string): StoredChat | undefined {
  return readStore().find((c) => c.id === id)
}

function info(chat: StoredChat): ClineInfo {
  return {
    id: chat.id,
    title: chat.title,
    cwd: chat.cwd,
    provider: chat.provider,
    model: chat.model,
    createdAt: chat.createdAt,
    updatedAt: chat.updatedAt,
    running: runs.has(chat.id),
  }
}

export function listChats(): ClineInfo[] {
  return readStore()
    .map(info)
    .sort((a, b) => b.updatedAt - a.updatedAt)
}

export function clineConfig(): { configured: boolean; provider: string; model: string; baseUrl: string } {
  try {
    const raw = JSON.parse(readFileSync(resolve(CLINE_DATA, "settings/providers.json"), "utf8")) as any
    const providers = raw?.providers && typeof raw.providers === "object" ? raw.providers : {}
    const preferred = typeof raw?.lastUsedProvider === "string" ? raw.lastUsedProvider : ""
    const id = preferred && providers[preferred] ? preferred : Object.keys(providers)[0]
    const settings = (id && providers[id]?.settings) || {}
    const provider = String(settings.provider ?? id ?? "")
    const model = String(settings.model ?? "")
    return {
      configured: !!(id && (settings.apiKey || settings.baseUrl || provider)),
      provider,
      model,
      baseUrl: String(settings.baseUrl ?? ""),
    }
  } catch {
    return { configured: false, provider: "", model: "", baseUrl: "" }
  }
}

export function createChat(cwd: string, title?: string): ClineInfo {
  const cfg = clineConfig()
  const now = Date.now()
  const id = `c${now.toString(36)}${Math.random().toString(36).slice(2, 8)}`
  const chat: StoredChat = {
    id,
    title: (title || "").trim() || "Nova conversa",
    cwd,
    provider: cfg.provider,
    model: cfg.model,
    createdAt: now,
    updatedAt: now,
    messages: [],
  }
  const chats = readStore()
  chats.push(chat)
  writeStore(chats)
  return info(chat)
}

export function chatMessages(id: string): { messages: any[]; running: boolean } | null {
  const chat = findChat(id)
  if (!chat) return null
  return { messages: chat.messages, running: runs.has(id) }
}

const MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".pdf": "application/pdf",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".json": "application/json",
  ".csv": "text/csv; charset=utf-8",
  ".html": "text/html; charset=utf-8",
}

function safeFileName(raw: string, fallback: string): string {
  const base = basename(raw || "").replace(/[^\p{L}\p{N}._\- ()[\]]+/gu, "_").trim()
  const clean = base.slice(0, 120)
  return clean && clean !== "." && clean !== ".." ? clean : fallback
}

/** Salva um data URL em .home/cline-uploads/<chatId>/ e devolve caminho + URL para o balão. */
function saveUpload(chatId: string, file: { name?: string; uri?: string }, index: number): { abs: string; file: ClineFile } | null {
  const uri = typeof file.uri === "string" ? file.uri : ""
  const m = /^data:([^;,]*)(;base64)?,([\s\S]*)$/.exec(uri)
  if (!m) return null
  const mime = m[1] || "application/octet-stream"
  let data: Buffer
  try {
    data = m[2] ? Buffer.from(m[3], "base64") : Buffer.from(decodeURIComponent(m[3]), "utf8")
  } catch {
    return null
  }
  if (!data.length || data.length > 20 * 1024 * 1024) return null
  const name = safeFileName(file.name || "", `anexo-${index + 1}`)
  const dir = resolve(UPLOAD_DIR, chatId)
  mkdirSync(dir, { recursive: true })
  let finalName = name
  let n = 1
  while (existsSync(resolve(dir, finalName))) {
    const ext = extname(name)
    finalName = `${name.slice(0, name.length - ext.length)}-${n++}${ext}`
  }
  const abs = resolve(dir, finalName)
  writeFileSync(abs, data)
  return {
    abs,
    file: {
      name: finalName,
      mime,
      uri: `/preview/cline/upload?chat=${encodeURIComponent(chatId)}&name=${encodeURIComponent(finalName)}`,
    },
  }
}

export function getUpload(chatId: string, name: string): { data: Buffer; type: string } | null {
  if (!/^[a-zA-Z0-9]+$/.test(chatId) || !name || basename(name) !== name) return null
  const dir = resolve(UPLOAD_DIR, chatId)
  const abs = resolve(dir, name)
  if (!abs.startsWith(`${dir}/`) || !existsSync(abs)) return null
  try {
    if (!statSync(abs).isFile()) return null
    return { data: readFileSync(abs), type: MIME[extname(abs).toLowerCase()] || "application/octet-stream" }
  } catch {
    return null
  }
}

function historyPrompt(chat: StoredChat, current: string): string {
  const parts: string[] = []
  for (const m of chat.messages) {
    if (m.type === "user") {
      const files = Array.isArray(m.files) && m.files.length ? ` [anexos: ${m.files.map((f: any) => f.name).join(", ")}]` : ""
      parts.push({ role: "Usuário", text: `${m.text ?? ""}${files}` })
    } else if (m.type === "assistant") {
      const text = (m.content ?? [])
        .filter((p: any) => p.type === "text")
        .map((p: any) => p.text)
        .join("\n")
        .trim()
      if (text) parts.push({ role: "Cline", text })
    }
  }
  // Mantém apenas o fim do histórico (limite de caracteres).
  const LIMIT = 6000
  const kept: { role: string; text: string }[] = []
  let total = 0
  for (let i = parts.length - 1; i >= 0; i--) {
    const t = parts[i].text.slice(0, LIMIT)
    if (total + t.length > LIMIT && kept.length > 0) break
    kept.unshift({ role: parts[i].role, text: t })
    total += t.length
  }
  if (kept.length === 0) return current
  const lines = kept.map((p) => `${p.role}: ${p.text}`).join("\n\n")
  return (
    `[Histórico recente desta conversa no WorkDev Harness — continuação de um atendimento já em andamento]\n${lines}\n\n` +
    `[Mensagem atual do usuário]\n${current}`
  )
}

function enrichInput(input: any): any {
  if (!input || typeof input !== "object") return {}
  if (!input.command && Array.isArray(input.commands)) return { ...input, command: input.commands.join(" && ") }
  return input
}

export async function promptChat(
  id: string,
  text: string,
  files?: { name?: string; uri?: string }[],
): Promise<{ ok: true }> {
  const chats = readStore()
  const chat = chats.find((c) => c.id === id)
  if (!chat) throw new Error("Conversa do Cline não encontrada.")
  if (runs.has(id)) throw new Error("O Cline ainda está trabalhando nesta conversa.")
  if (!existsSync(CLINE_BIN)) throw new Error("Cline CLI não instalado em .home/cline.")
  if (!existsSync(SANDBOX_BIN)) throw new Error("Sandbox landlock-run ausente (.home/bin/landlock-run).")
  const cfg = clineConfig()
  if (!cfg.configured) throw new Error("Cline sem provedor configurado. Rode `.home/bin/cline auth` no terminal.")
  const cleanText = (text ?? "").trim()
  const uploaded: { abs: string; file: ClineFile }[] = []
  for (let i = 0; i < (files ?? []).length; i++) {
    const saved = saveUpload(id, (files ?? [])[i], i)
    if (saved) uploaded.push(saved)
  }
  if (!cleanText && uploaded.length === 0) throw new Error("Mensagem vazia.")

  const now = Date.now()
  const userMsg = {
    id: `u${now}${Math.random().toString(36).slice(2, 6)}`,
    type: "user",
    text: cleanText,
    files: uploaded.map((u) => u.file),
  }
  const assistant: any = {
    id: `a${now}${Math.random().toString(36).slice(2, 6)}`,
    type: "assistant",
    agent: "cline",
    model: { providerID: chat.provider || cfg.provider || "cline", id: chat.model || cfg.model || "cline" },
    content: [] as any[],
  }
  if (chat.title === "Nova conversa" && cleanText) chat.title = cleanText.length > 70 ? `${cleanText.slice(0, 67)}…` : cleanText
  if (cfg.provider) chat.provider = chat.provider || cfg.provider
  if (cfg.model) chat.model = chat.model || cfg.model
  chat.messages.push(userMsg, assistant)
  if (chat.messages.length > 400) chat.messages = chat.messages.slice(-400)
  chat.updatedAt = now
  saveStore(chats, chat)

  let currentPrompt = cleanText
  if (uploaded.length > 0) {
    currentPrompt += `\n\nArquivos anexados pelo usuário (caminhos absolutos — leia com suas ferramentas quando precisar):\n${uploaded
      .map((u) => `- ${u.abs} (${u.file.mime ?? "arquivo"})`)
      .join("\n")}`
  }
  const finalPrompt = historyPrompt(chat, currentPrompt || "Veja os arquivos anexados.")

  const args = [
    SANDBOX_BIN,
    "--root",
    chat.cwd,
    "--cline",
    "--",
    NODE_BIN,
    CLINE_BIN,
    "--config",
    CLINE_CONFIG,
    "--data-dir",
    CLINE_DATA,
    "--json",
    "-c",
    chat.cwd,
    finalPrompt,
  ]
  const proc = spawn(args[0], args.slice(1), {
    cwd: chat.cwd,
    env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME ?? "/tmp" },
    stdio: ["ignore", "pipe", "pipe"],
  })
  runs.set(id, { proc, aborted: false })

  const toolParts = new Map<string, any>()
  let done: { reason?: string; text?: string } | null = null
  let runtimeError: string | null = null
  let resultModel: { id?: string; provider?: string } | null = null
  let stderrTail = ""
  let lineBuf = ""
  let lastPersist = 0

  const persist = (force = false) => {
    const t = Date.now()
    if (!force && t - lastPersist < 350) return
    lastPersist = t
    chat.updatedAt = t
    const all = readStore()
    saveStore(all, chat)
  }

  const pushContent = (part: any) => {
    assistant.content.push(part)
    persist()
  }

  const handleLine = (raw: string) => {
    const line = raw.trim()
    if (!line.startsWith("{")) return
    let msg: any
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }
    if (msg.type === "agent_event" && msg.event) {
      const e = msg.event
      if (e.type === "content_start" && e.contentType === "tool") {
        const part: any = {
          type: "tool",
          name: String(e.toolName ?? "tool"),
          state: { status: "running", input: enrichInput(e.input), content: [] as any[] },
        }
        if (e.toolCallId) toolParts.set(String(e.toolCallId), part)
        pushContent(part)
      } else if (e.type === "content_update" && e.contentType === "tool") {
        const part = e.toolCallId ? toolParts.get(String(e.toolCallId)) : undefined
        const chunk = typeof e.update?.chunk === "string" ? e.update.chunk : ""
        if (part && chunk) {
          const text = part.state.content?.[0]?.text ?? ""
          part.state.content = [{ type: "text", text: (text + chunk).slice(-20000) }]
          persist()
        }
      } else if (e.type === "content_end" && e.contentType === "tool") {
        const part = e.toolCallId ? toolParts.get(String(e.toolCallId)) : undefined
        if (part) {
          const out: any[] = Array.isArray(e.output) ? e.output : []
          const failures = out.filter((o) => o && o.success === false)
          const text =
            out.length > 0
              ? out
                  .map((o) => (typeof o?.result === "string" && o.result.trim() ? o.result : o?.error ?? ""))
                  .filter(Boolean)
                  .join("\n---\n")
              : part.state.content?.[0]?.text ?? ""
          part.state.status = failures.length > 0 ? "error" : "completed"
          part.state.content = text ? [{ type: "text", text: text.slice(-20000) }] : []
          if (failures.length > 0) part.state.error = { message: String(failures[0]?.error ?? "falhou") }
          if (typeof e.durationMs === "number") part.state.durationMs = e.durationMs
          persist()
        }
      } else if (e.type === "content_end" && e.contentType === "text") {
        const t = typeof e.text === "string" ? e.text : ""
        if (t.trim()) pushContent({ type: "text", text: t })
      } else if (e.type === "content_end" && e.contentType === "reasoning") {
        const t = typeof e.reasoning === "string" ? e.reasoning : ""
        if (t.trim()) pushContent({ type: "reasoning", text: t })
      } else if (e.type === "done") {
        done = { reason: e.reason, text: typeof e.text === "string" ? e.text : "" }
        if (done.text && done.text.trim()) {
          const lastText = [...assistant.content].reverse().find((p: any) => p.type === "text")
          if (!lastText || lastText.text.trim() !== done.text.trim()) pushContent({ type: "text", text: done.text })
        }
        persist(true)
      } else if (e.type === "error") {
        runtimeError = String(e.error?.message ?? e.error?.name ?? "erro do Cline")
      }
    } else if (msg.type === "run_result") {
      if (msg.model && typeof msg.model === "object") resultModel = msg.model
      if (!done) {
        done = { reason: msg.finishReason, text: typeof msg.text === "string" ? msg.text : "" }
        if (done.text && done.text.trim()) {
          const lastText = [...assistant.content].reverse().find((p: any) => p.type === "text")
          if (!lastText || lastText.text.trim() !== done.text.trim()) pushContent({ type: "text", text: done.text })
        }
        persist(true)
      }
    } else if (msg.type === "error") {
      runtimeError = String(msg.message ?? "erro do Cline")
    }
  }

  proc.stdout?.on("data", (chunk: Buffer) => {
    lineBuf += chunk.toString()
    const lines = lineBuf.split("\n")
    lineBuf = lines.pop() ?? ""
    for (const line of lines) handleLine(line)
  })
  proc.stderr?.on("data", (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString()).slice(-3000)
  })
  proc.on("error", (err) => {
    runtimeError = `falha ao iniciar o Cline: ${err.message}`
  })

  // Não espera o processo terminar: a conclusão é observada por polling em
  // /cline/messages (mensagens + flag running).
  void new Promise<void>((donePromise) => {
    let finished = false
    const finish = (code: number | null, signal: string | null) => {
      if (finished) return
      finished = true
      if (lineBuf.trim()) handleLine(lineBuf)
      const run = runs.get(id)
      const aborted = !!run?.aborted
      runs.delete(id)
      if (runtimeError) assistant.error = { message: runtimeError }
      else if (!done && !aborted) {
        assistant.error = {
          message: `O Cline terminou sem concluir (code=${code ?? "null"}, signal=${signal ?? "null"}).${stderrTail.trim() ? `\n${stderrTail.trim().slice(-600)}` : ""}`,
        }
      }
      if (done && done.reason === "aborted" && !assistant.content.some((p: any) => p.type === "text")) {
        assistant.content.push({ type: "text", text: "Interrompido." })
      }
      if (resultModel?.id) assistant.model = { providerID: resultModel.provider ?? assistant.model.providerID, id: resultModel.id }
      if (resultModel?.id) chat.model = resultModel.id
      if (resultModel?.provider) chat.provider = resultModel.provider
      chat.messages.push({ id: `i${Date.now()}`, type: "idle" })
      chat.updatedAt = Date.now()
      const all = readStore()
      saveStore(all, chat)
      donePromise()
    }
    proc.on("exit", (code, signal) => finish(code, signal))
    proc.on("close", (code, signal) => finish(code, signal))
  })
  return { ok: true }
}

export function interruptChat(id: string): boolean {
  const run = runs.get(id)
  if (!run) return false
  run.aborted = true
  try {
    run.proc.kill("SIGTERM")
  } catch {
    /* já morreu */
  }
  setTimeout(() => {
    try {
      run.proc.kill("SIGKILL")
    } catch {
      /* já morreu */
    }
  }, 2500).unref?.()
  return true
}

export function killAll() {
  for (const run of runs.values()) {
    run.aborted = true
    try {
      run.proc.kill("SIGKILL")
    } catch {
      /* ignora */
    }
  }
  runs.clear()
}
