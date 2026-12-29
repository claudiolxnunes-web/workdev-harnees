// Conversa direta com modelos locais (botão "Local" no chat).
// Fica separada dos agentes do motor: não usa prompts de agente, ferramentas,
// skills nem o orquestrador. Cada mensagem vai direto para a fila local
// (127.0.0.1:8791, API OpenAI-compatible) e a conversa fica em
// .home/local-chats.json.
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { basename, extname, resolve } from "node:path"

const HARNESS_DIR = resolve(import.meta.dir, "..")
const HOME_DIR = resolve(HARNESS_DIR, ".home")
const CHATS_FILE = resolve(HOME_DIR, "local-chats.json")
const UPLOAD_DIR = resolve(HOME_DIR, "local-uploads")
const QUEUE_BASE = "http://127.0.0.1:8791"
const HISTORY_LIMIT = 30

export type LocalFile = { name: string; mime?: string; uri?: string }
export type LocalInfo = {
  id: string
  title: string
  cwd: string
  model: string
  createdAt: number
  updatedAt: number
  running: boolean
}
export type LocalModel = { id: string; name?: string }
type StoredChat = Omit<LocalInfo, "running"> & { messages: any[] }

const runs = new Map<string, { abort: AbortController; aborted: boolean }>()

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

function info(chat: StoredChat): LocalInfo {
  return {
    id: chat.id,
    title: chat.title,
    cwd: chat.cwd,
    model: chat.model,
    createdAt: chat.createdAt,
    updatedAt: chat.updatedAt,
    running: runs.has(chat.id),
  }
}

export function listChats(): LocalInfo[] {
  return readStore()
    .map(info)
    .sort((a, b) => b.updatedAt - a.updatedAt)
}

export async function localModels(): Promise<LocalModel[]> {
  let res: Response
  try {
    res = await fetch(`${QUEUE_BASE}/v1/models`, { signal: AbortSignal.timeout(3000) })
  } catch {
    throw new Error("fila local fora do ar (porta 8791)")
  }
  if (!res.ok) throw new Error(`fila local respondeu ${res.status}`)
  const raw = (await res.json().catch(() => null)) as any
  const data = Array.isArray(raw?.data) ? raw.data : []
  const seen = new Set<string>()
  const out: LocalModel[] = []
  for (const m of data) {
    const id = typeof m?.id === "string" ? m.id : ""
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push({ id, name: typeof m?.name === "string" ? m.name : undefined })
  }
  return out.sort((a, b) => (a.name || a.id).localeCompare(b.name || b.id))
}

export function createChat(cwd: string, model?: string, title?: string): LocalInfo {
  const now = Date.now()
  const id = `l${now.toString(36)}${Math.random().toString(36).slice(2, 8)}`
  const chat: StoredChat = {
    id,
    title: (title || "").trim() || "Nova conversa",
    cwd,
    model: (model || "").trim(),
    createdAt: now,
    updatedAt: now,
    messages: [],
  }
  const chats = readStore()
  chats.push(chat)
  writeStore(chats)
  return info(chat)
}

export function setChatModel(id: string, model: string): boolean {
  const chats = readStore()
  const chat = chats.find((c) => c.id === id)
  if (!chat) return false
  chat.model = model.trim()
  saveStore(chats, chat)
  return true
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

function decodeDataUrl(uri: string): { mime: string; data: Buffer } | null {
  const m = /^data:([^;,]*)(;base64)?,([\s\S]*)$/.exec(uri)
  if (!m) return null
  const mime = m[1] || "application/octet-stream"
  try {
    const data = m[2] ? Buffer.from(m[3], "base64") : Buffer.from(decodeURIComponent(m[3]), "utf8")
    if (!data.length || data.length > 20 * 1024 * 1024) return null
    return { mime, data }
  } catch {
    return null
  }
}

/** Salva o anexo em .home/local-uploads/<chatId>/ e devolve o caminho + URL do balão. */
function saveUpload(chatId: string, file: { name?: string; uri?: string }, index: number): { abs: string; file: LocalFile; dataUrl?: string } | null {
  const uri = typeof file.uri === "string" ? file.uri : ""
  const decoded = decodeDataUrl(uri)
  if (!decoded) return null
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
  writeFileSync(abs, decoded.data)
  return {
    abs,
    dataUrl: uri,
    file: {
      name: finalName,
      mime: decoded.mime,
      uri: `/preview/local/upload?chat=${encodeURIComponent(chatId)}&name=${encodeURIComponent(finalName)}`,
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

function textOf(parts: any[]): string {
  return (parts ?? [])
    .filter((p) => p?.type === "text")
    .map((p) => String(p.text ?? ""))
    .join("")
}

function historyFor(chat: StoredChat, currentUser: any): any[] {
  const out: any[] = []
  const previous = chat.messages.filter((m) => m.id !== currentUser.id && (m.type === "user" || m.type === "assistant"))
  for (const m of previous) {
    if (m.type === "user") {
      const text = String(m.text ?? "").trim()
      if (text) out.push({ role: "user", content: text })
    } else if (m.type === "assistant") {
      const text = textOf(m.content).trim()
      if (text) out.push({ role: "assistant", content: text })
    }
  }
  // Mantém só o fim do histórico (conversa longa não estoura o contexto do modelo local).
  const kept = out.slice(-HISTORY_LIMIT)
  const content = contentFor(currentUser)
  kept.push({ role: "user", content })
  return kept
}

function contentFor(user: any): any {
  const text = String(user.text ?? "")
  const imgs = (user.files ?? []).filter((f: any) => typeof f?.dataUrl === "string" && /^data:image\//.test(f.dataUrl))
  if (imgs.length === 0) return text
  const parts: any[] = []
  if (text) parts.push({ type: "text", text })
  for (const f of imgs) parts.push({ type: "image_url", image_url: { url: f.dataUrl } })
  return parts
}

function errorMessageFrom(text: string, status: number): string {
  try {
    const parsed = JSON.parse(text)
    const msg = parsed?.error?.message ?? parsed?.message ?? parsed?.error
    if (typeof msg === "string" && msg.trim()) return msg
  } catch {}
  const t = text.trim()
  return t ? `${t.slice(0, 600)} (HTTP ${status})` : `fila local respondeu ${status}`
}

export async function promptChat(
  id: string,
  text: string,
  files?: { name?: string; uri?: string }[],
): Promise<{ ok: true }> {
  const chats = readStore()
  const chat = chats.find((c) => c.id === id)
  if (!chat) throw new Error("Conversa local não encontrada.")
  if (runs.has(id)) throw new Error("O modelo local ainda está respondendo nesta conversa.")
  const cleanText = (text ?? "").trim()
  const uploaded: { abs: string; file: LocalFile; dataUrl?: string }[] = []
  for (let i = 0; i < (files ?? []).length; i++) {
    const saved = saveUpload(id, (files ?? [])[i], i)
    if (saved) uploaded.push(saved)
  }
  if (!cleanText && uploaded.length === 0) throw new Error("Mensagem vazia.")
  if (!chat.model) {
    // Sem modelo escolhido: usa o primeiro da fila local.
    const models = await localModels()
    const first = models.find((m) => m.id)?.id
    if (!first) throw new Error("Nenhum modelo local disponível na fila (porta 8791).")
    chat.model = first
  }

  const now = Date.now()
  const userMsg: any = {
    id: `u${now}${Math.random().toString(36).slice(2, 6)}`,
    type: "user",
    text: cleanText,
    files: uploaded.map((u) => ({
      ...u.file,
      // dataUrl fica só em memória no histórico? Guarda só para imagens enviadas ao modelo não é necessário.
    })),
  }
  const assistant: any = {
    id: `a${now}${Math.random().toString(36).slice(2, 6)}`,
    type: "assistant",
    agent: "local",
    model: { providerID: "local", id: chat.model },
    content: [] as any[],
  }
  if (chat.title === "Nova conversa" && cleanText) chat.title = cleanText.length > 70 ? `${cleanText.slice(0, 67)}…` : cleanText
  chat.messages.push(userMsg, assistant)
  if (chat.messages.length > 400) chat.messages = chat.messages.slice(-400)
  chat.updatedAt = now
  saveStore(chats, chat)

  // Para o modelo: imagens (data URL) vão como image_url; os demais anexos entram como nome do arquivo.
  const userForModel: any = { ...userMsg }
  userForModel.files = uploaded.map((u) => ({ ...u.file, dataUrl: u.dataUrl }))
  const body = JSON.stringify({ model: chat.model, messages: historyFor(chat, userForModel), stream: true })

  const abort = new AbortController()
  runs.set(id, { abort, aborted: false })

  let runtimeError: string | null = null
  let addedAny = false
  let textPart: any = null
  let reasoningPart: any = null
  let lastPersist = 0

  const persist = (force: boolean) => {
    if (!force && Date.now() - lastPersist < 350) return
    lastPersist = Date.now()
    const all = readStore()
    const stored = all.find((c) => c.id === id)
    chat.updatedAt = Date.now()
    saveStore(all, stored ? { ...stored, messages: chat.messages, updatedAt: chat.updatedAt } : chat)
  }

  const pushDelta = (delta: any) => {
    if (!delta || typeof delta !== "object") return
    const r = typeof delta.reasoning_content === "string" ? delta.reasoning_content : typeof delta.reasoning === "string" ? delta.reasoning : ""
    if (r) {
      if (!reasoningPart) {
        reasoningPart = { type: "reasoning", text: "" }
        assistant.content.push(reasoningPart)
      }
      reasoningPart.text += r
      addedAny = true
      persist(false)
    }
    const c = typeof delta.content === "string" ? delta.content : ""
    if (c) {
      if (!textPart) {
        textPart = { type: "text", text: "" }
        assistant.content.push(textPart)
      }
      textPart.text += c
      addedAny = true
      persist(false)
    }
  }

  const finish = (message?: string) => {
    const run = runs.get(id)
    runs.delete(id)
    if (message) {
      if (!assistant.content.some((p: any) => p.type === "text" && String(p.text).trim())) {
        assistant.content.push({ type: "text", text: message })
      } else if (!assistant.error) {
        assistant.error = { message }
      }
    }
    if (!addedAny && !assistant.error && !runtimeError) {
      assistant.content.push({ type: "text", text: "Interrompido." })
    }
    chat.messages.push({ id: `i${Date.now()}${Math.random().toString(36).slice(2, 5)}`, type: "idle" })
    chat.updatedAt = Date.now()
    const all = readStore()
    saveStore(all, { ...chat, messages: chat.messages, updatedAt: chat.updatedAt })
    void run
  }

  void (async () => {
    let finished = false
    try {
      const res = await fetch(`${QUEUE_BASE}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "text/event-stream" },
        body,
        signal: abort.signal,
      })
      if (!res.ok) {
        const textBody = await res.text().catch(() => "")
        runtimeError = errorMessageFrom(textBody, res.status)
        assistant.error = { message: runtimeError }
        finished = true
        finish()
        return
      }
      const ctype = res.headers.get("content-type") || ""
      if (/application\/json/i.test(ctype)) {
        // Backend sem streaming: veio um JSON completo.
        const data = (await res.json().catch(() => null)) as any
        if (data?.error) {
          assistant.error = { message: String(data.error.message ?? data.error) }
        } else {
          const choice = data?.choices?.[0]
          pushDelta({ content: choice?.message?.content, reasoning_content: choice?.message?.reasoning_content })
        }
        finished = true
        finish()
        return
      }
      const reader = res.body?.getReader()
      if (!reader) {
        assistant.error = { message: "A fila local não devolveu corpo da resposta." }
        finished = true
        finish()
        return
      }
      const decoder = new TextDecoder()
      let buf = ""
      const handleLine = (line: string) => {
        const trimmed = line.trim()
        if (!trimmed || trimmed.startsWith(":")) return
        if (!trimmed.startsWith("data:")) return
        const payload = trimmed.slice(5).trim()
        if (payload === "[DONE]") return
        let parsed: any
        try {
          parsed = JSON.parse(payload)
        } catch {
          return
        }
        if (parsed?.error) {
          runtimeError = String(parsed.error.message ?? parsed.error)
          assistant.error = { message: runtimeError }
          return
        }
        const delta = parsed?.choices?.[0]?.delta ?? parsed?.choices?.[0]?.message ?? null
        if (delta) pushDelta(delta)
      }
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buf += decoder.decode(value, { stream: true })
        const lines = buf.split("\n")
        buf = lines.pop() ?? ""
        for (const line of lines) handleLine(line)
      }
      if (buf.trim()) handleLine(buf)
      finished = true
      if (!assistant.error && !addedAny && !abort.signal.aborted) {
        assistant.error = { message: "O modelo local terminou sem retornar texto." }
      }
      finish()
    } catch (e) {
      if (abort.signal.aborted) {
        if (!finished) {
          finished = true
          finish()
        }
        return
      }
      const message = e instanceof Error ? e.message : String(e)
      assistant.error = { message: `falha ao falar com a fila local: ${message}` }
      if (!finished) {
        finished = true
        finish()
      }
    }
  })()

  return { ok: true }
}

export function interruptChat(id: string): boolean {
  const run = runs.get(id)
  if (!run) return false
  run.aborted = true
  try {
    run.abort.abort()
  } catch {
    /* já encerrou */
  }
  return true
}

export function killAll() {
  for (const run of runs.values()) {
    run.aborted = true
    try {
      run.abort.abort()
    } catch {
      /* ignora */
    }
  }
  runs.clear()
}
