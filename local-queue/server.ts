// Fila local do WorkDev Harness.
//
// Um único job por vez na GPU, em ordem de chegada (FIFO). Fala:
//   - OpenAI-compatible: GET /v1/models, POST /v1/chat/completions (e demais POST /v1/*)
//   - Ollama-compatible: GET /api/tags, POST /api/show (usados pelo plugin local do motor)
//   - Controle: GET /health, GET /api/queue, POST /api/queue/clear
//
// Atende dois tipos de backend:
//   - modelos do Ollama (repassados a OLLAMA_URL; descarregamos os outros com keep_alive: 0);
//   - perfis llama-server configurados em .home/local-models.json ("llama": { "<alias>": {...} }),
//     que são iniciados sob demanda e param quando outro modelo vai rodar.
//
// Rodar: WORKDEV_HARNESS_HOME=... LOCAL_QUEUE_PORT=8791 bun local-queue/server.ts
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs"
import { join, resolve } from "node:path"

const HARNESS = resolve(import.meta.dir, "..")
const HOME = process.env.WORKDEV_HARNESS_HOME ? resolve(process.env.WORKDEV_HARNESS_HOME) : HARNESS
const PORT = Number(process.env.LOCAL_QUEUE_PORT ?? 8791)
const OLLAMA = (process.env.OLLAMA_URL ?? "http://127.0.0.1:11434").replace(/\/+$/, "")
const CONFIG_PATH = process.env.LOCAL_QUEUE_CONFIG ?? join(HOME, ".home", "local-models.json")
const LOG_DIR = join(HOME, ".home", "logs")
const LLAMA_BIN = process.env.LLAMA_SERVER_BIN ?? "llama-server"
const LLAMA_DEFAULT_PORT = 8800
const HISTORY_LIMIT = 30

type LlamaProfile = {
  name?: string
  gguf?: string
  mmproj?: string
  url?: string
  port?: number
  ctx?: number
  ngl?: number
  tools?: boolean
  vision?: boolean
  family?: string
  bin?: string
  extraArgs?: string[]
  startupTimeoutMs?: number
  requestTimeoutMs?: number
}

type LocalConfig = { llama?: Record<string, LlamaProfile> }

function readConfig(): LocalConfig {
  try {
    if (!existsSync(CONFIG_PATH)) return {}
    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as LocalConfig
    const llama: Record<string, LlamaProfile> = {}
    for (const [alias, profile] of Object.entries(raw.llama ?? {})) {
      if (!/^[A-Za-z0-9._:-]{1,80}$/.test(alias) || !profile || typeof profile !== "object") continue
      llama[alias] = profile
    }
    return { llama }
  } catch (e) {
    console.error("[fila-local] config inválida:", e instanceof Error ? e.message : String(e))
    return {}
  }
}

function profileName(alias: string, profile: LlamaProfile) {
  return profile.name || alias
}

function profileVision(profile: LlamaProfile) {
  return profile.vision ?? Boolean(profile.mmproj)
}

function profileTools(profile: LlamaProfile) {
  return profile.tools !== false
}

// ---------------------------------------------------------------- fila

type BackendKind = "ollama" | "llama"
type JobStatus = "queued" | "running" | "done" | "error" | "cancelled"

type Job = {
  id: number
  model: string
  kind: BackendKind
  path: string
  status: JobStatus
  queuedAt: number
  startedAt?: number
  endedAt?: number
  error?: string
  cancelled: boolean
  execute: () => Promise<void>
  onCancel?: (reason: string) => void
  onExecuteError?: (message: string) => void
}

type JobRecord = {
  id: number
  model: string
  kind: BackendKind
  path: string
  status: JobStatus
  queuedAt: number
  startedAt?: number
  endedAt?: number
  durationMs?: number
  error?: string
}

const pending: Job[] = []
const history: JobRecord[] = []
let active: Job | null = null
let draining = false
let seq = 0

function publicJob(job: Job | JobRecord) {
  const startedAt = "startedAt" in job ? job.startedAt : undefined
  const endedAt = "endedAt" in job ? job.endedAt : undefined
  return {
    id: job.id,
    model: job.model,
    kind: job.kind,
    path: job.path,
    status: job.status,
    queuedAt: job.queuedAt,
    startedAt,
    endedAt,
    elapsedMs: startedAt ? (endedAt ?? Date.now()) - startedAt : 0,
    waitingMs: startedAt ? startedAt - job.queuedAt : Date.now() - job.queuedAt,
    error: job.error,
  }
}

function pushHistory(job: Job) {
  history.push({
    id: job.id,
    model: job.model,
    kind: job.kind,
    path: job.path,
    status: job.status,
    queuedAt: job.queuedAt,
    startedAt: job.startedAt,
    endedAt: job.endedAt,
    durationMs: job.startedAt && job.endedAt ? job.endedAt - job.startedAt : undefined,
    error: job.error,
  })
  if (history.length > HISTORY_LIMIT) history.splice(0, history.length - HISTORY_LIMIT)
}

function enqueue(spec: {
  model: string
  kind: BackendKind
  path: string
  execute: () => Promise<void>
  onCancel?: (reason: string) => void
  onExecuteError?: (message: string) => void
}): Job {
  const job: Job = {
    id: ++seq,
    model: spec.model,
    kind: spec.kind,
    path: spec.path,
    status: "queued",
    queuedAt: Date.now(),
    cancelled: false,
    execute: spec.execute,
    onCancel: spec.onCancel,
    onExecuteError: spec.onExecuteError,
  }
  pending.push(job)
  void drain()
  return job
}

function cancelQueued(job: Job, reason: string) {
  if (job.cancelled || job.status !== "queued") return
  job.cancelled = true
  job.error = reason
  job.status = "cancelled"
  job.endedAt = Date.now()
  const idx = pending.indexOf(job)
  if (idx >= 0) pending.splice(idx, 1)
  pushHistory(job)
  try {
    job.onCancel?.(reason)
  } catch {}
}

function clearQueue() {
  const queued = [...pending]
  for (const job of queued) cancelQueued(job, "fila local limpa")
  return queued.length
}

async function drain() {
  if (draining) return
  draining = true
  try {
    while (pending.length > 0) {
      const job = pending.shift()!
      if (job.cancelled) continue
      active = job
      job.startedAt = Date.now()
      job.status = "running"
      try {
        await job.execute()
      } catch (e) {
        job.error = e instanceof Error ? e.message : String(e)
        try {
          job.onExecuteError?.(job.error)
        } catch {}
      }
      job.endedAt = Date.now()
      job.status = job.cancelled ? "cancelled" : job.error ? "error" : "done"
      active = null
      pushHistory(job)
    }
  } finally {
    draining = false
  }
}

// ------------------------------------------------------- backend llama-server

type LlamaRuntime = {
  alias: string
  baseUrl: string
  external: boolean
  proc?: { pid: number; kill: (signal?: string | number) => void; exited: Promise<number>; exitCode: number | null }
  startedAt: number
}

let llamaRuntime: LlamaRuntime | null = null

function llamaEndpoint(alias: string, profile: LlamaProfile) {
  if (profile.url) return profile.url.replace(/\/+$/, "")
  return `http://127.0.0.1:${profile.port ?? LLAMA_DEFAULT_PORT}`
}

async function httpUp(url: string, timeoutMs = 1500) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
    return res.ok
  } catch {
    return false
  }
}

async function stopLlama() {
  const rt = llamaRuntime
  if (!rt) return
  llamaRuntime = null
  if (rt.external || !rt.proc) return
  try {
    rt.proc.kill("SIGTERM")
  } catch {}
  const exited = await Promise.race([
    rt.proc.exited.then(() => true),
    new Promise<boolean>((r) => setTimeout(() => r(false), 5000)),
  ])
  if (!exited) {
    try {
      rt.proc.kill("SIGKILL")
    } catch {}
    await Promise.race([rt.proc.exited, new Promise((r) => setTimeout(r, 1000))])
  }
}

async function startLlama(alias: string, profile: LlamaProfile) {
  if (!profile.gguf) throw new Error(`perfil llama "${alias}" sem "gguf" nem "url"`)
  const gguf = resolve(HOME, profile.gguf)
  if (!existsSync(gguf)) throw new Error(`GGUF não encontrado: ${gguf}`)
  const mmproj = profile.mmproj ? resolve(HOME, profile.mmproj) : undefined
  if (mmproj && !existsSync(mmproj)) throw new Error(`mmproj não encontrado: ${mmproj}`)
  const bin = profile.bin ? resolve(HOME, profile.bin) : LLAMA_BIN
  if (profile.bin && !existsSync(bin)) throw new Error(`llama-server não encontrado: ${bin} (ajuste "bin" no perfil ou LLAMA_SERVER_BIN)`)

  const port = profile.port ?? LLAMA_DEFAULT_PORT
  const baseUrl = `http://127.0.0.1:${port}`
  if (await httpUp(`${baseUrl}/health`, 700)) {
    throw new Error(
      `a porta ${port} já está ocupada por outro serviço; use "url" para apontar para um llama-server externo ou mude "port" em ${CONFIG_PATH}`,
    )
  }
  const args = [
    "--host",
    "127.0.0.1",
    "--port",
    String(port),
    "--model",
    gguf,
    "--alias",
    alias,
    "--ctx-size",
    String(profile.ctx ?? 8192),
  ]
  if (profile.ngl !== undefined) args.push("-ngl", String(profile.ngl))
  if (mmproj) args.push("--mmproj", mmproj)
  if (Array.isArray(profile.extraArgs)) args.push(...profile.extraArgs.map(String))

  mkdirSync(LOG_DIR, { recursive: true })
  const safeAlias = alias.replace(/[^A-Za-z0-9._-]+/g, "_")
  const logPath = join(LOG_DIR, `llama-${safeAlias}.log`)
  const proc = Bun.spawn(["/bin/bash", "-c", 'exec "$@" >> "$LOG" 2>&1', "llama-local", bin, ...args], {
    env: { ...process.env, LOG: logPath },
    stdin: "ignore",
  })
  const rt: LlamaRuntime = { alias, baseUrl, external: false, proc, startedAt: Date.now() }
  llamaRuntime = rt

  const timeoutMs = profile.startupTimeoutMs ?? 180_000
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      if (llamaRuntime === rt) llamaRuntime = null
      throw new Error(`llama-server do modelo "${alias}" saiu com código ${proc.exitCode}; veja ${logPath}`)
    }
    if (await httpUp(`${baseUrl}/health`, 1000)) return rt
    await new Promise((r) => setTimeout(r, 500))
  }
  await stopLlama()
  throw new Error(`llama-server do modelo "${alias}" não ficou pronto em ${Math.round(timeoutMs / 1000)}s; veja ${logPath}`)
}

async function ensureLlama(alias: string, profile: LlamaProfile) {
  if (llamaRuntime?.alias === alias) {
    const alive = llamaRuntime.external || llamaRuntime.proc?.exitCode === null
    if (alive && (await httpUp(`${llamaRuntime.baseUrl}/health`, 1000))) return llamaRuntime
    if (llamaRuntime.external) {
      throw new Error(`llama-server externo de "${alias}" não respondeu em ${llamaRuntime.baseUrl}`)
    }
    await stopLlama()
  } else {
    await stopLlama()
  }
  if (profile.url) {
    const baseUrl = llamaEndpoint(alias, profile)
    if (!(await httpUp(`${baseUrl}/health`, 2000))) {
      throw new Error(`llama-server externo de "${alias}" não respondeu em ${baseUrl}`)
    }
    llamaRuntime = { alias, baseUrl, external: true, startedAt: Date.now() }
    return llamaRuntime
  }
  return startLlama(alias, profile)
}

// ---------------------------------------------------------------- Ollama

async function ollamaGet(path: string, timeoutMs = 3000) {
  try {
    const res = await fetch(`${OLLAMA}${path}`, { signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) return null
    return (await res.json()) as any
  } catch {
    return null
  }
}

async function ollamaUnload(model: string) {
  try {
    await fetch(`${OLLAMA}/api/generate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, keep_alive: 0, stream: false }),
      signal: AbortSignal.timeout(10_000),
    }).then((r) => r.text().catch(() => ""))
  } catch {}
}

async function loadedOllama(): Promise<Array<{ name: string; size_vram?: number }>> {
  const ps = await ollamaGet("/api/ps")
  if (!ps || !Array.isArray(ps.models)) return []
  return ps.models.map((m: any) => ({ name: String(m.name ?? m.model ?? ""), size_vram: m.size_vram }))
}

async function unloadOllamaExcept(keep?: string) {
  const loaded = await loadedOllama()
  for (const m of loaded) {
    if (!m.name || m.name === keep) continue
    await ollamaUnload(m.name)
  }
}

async function prepareBackend(model: string, kind: BackendKind) {
  const cfg = readConfig()
  if (kind === "llama") {
    const profile = cfg.llama?.[model]
    if (!profile) throw new Error(`modelo local "${model}" não está configurado em ${CONFIG_PATH}`)
    await unloadOllamaExcept()
    await ensureLlama(model, profile)
    return
  }
  await stopLlama()
  await unloadOllamaExcept(model)
}

function backendTarget(model: string, kind: BackendKind, path: string) {
  if (kind === "llama") {
    if (!llamaRuntime) throw new Error(`llama-server de "${model}" não está rodando`)
    return `${llamaRuntime.baseUrl}${path}`
  }
  return `${OLLAMA}${path}`
}

// ------------------------------------------------------------ fila: rotas

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const GPU_CACHE_MS = 3000
let gpuCache: { at: number; data: unknown } = { at: 0, data: null }

async function gpuInfo() {
  if (Date.now() - gpuCache.at < GPU_CACHE_MS) return gpuCache.data
  let data: unknown = null
  try {
    const proc = Bun.spawn(
      ["nvidia-smi", "--query-gpu=index,name,memory.used,memory.total", "--format=csv,noheader,nounits"],
      { stdout: "pipe", stderr: "ignore" },
    )
    const text = await new Response(proc.stdout).text()
    const code = await proc.exited
    if (code === 0) {
      data = text
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [index, name, used, total] = line.split(",").map((s) => s.trim())
          return {
            index: Number(index),
            name,
            usedMiB: Number(used),
            totalMiB: Number(total),
          }
        })
    }
  } catch {
    data = null
  }
  gpuCache = { at: Date.now(), data }
  return data
}

let llamaDevicesCache: Promise<string | null> | null = null
function llamaDevices() {
  if (!llamaDevicesCache) {
    llamaDevicesCache = (async () => {
      try {
        const proc = Bun.spawn([LLAMA_BIN, "--list-devices"], { stdout: "pipe", stderr: "pipe" })
        const text = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text())
        await proc.exited
        return text.trim().slice(0, 1200) || null
      } catch {
        return null
      }
    })()
  }
  return llamaDevicesCache
}

async function queueStatus() {
  const cfg = readConfig()
  const profiles = Object.entries(cfg.llama ?? {}).map(([alias, p]) => ({
    alias,
    name: profileName(alias, p),
    kind: p.url ? "url" : "gguf",
    ctx: p.ctx ?? 8192,
    vision: profileVision(p),
    tools: profileTools(p),
    hasGguf: p.url ? true : Boolean(p.gguf && existsSync(resolve(HOME, p.gguf))),
    running: llamaRuntime?.alias === alias,
  }))
  const loaded = await loadedOllama()
  const [gpu, devices] = await Promise.all([gpuInfo(), llamaDevices()])
  return {
    ok: true,
    active: active ? publicJob(active) : null,
    pending: pending.filter((j) => !j.cancelled).map((j, i) => ({ ...publicJob(j), position: i + 1 })),
    history: [...history]
      .reverse()
      .map((j) => ({
        ...j,
        elapsedMs: j.durationMs ?? (j.startedAt ? (j.endedAt ?? Date.now()) - j.startedAt : 0),
        waitingMs: j.startedAt ? j.startedAt - j.queuedAt : 0,
      })),
    loadedOllama: loaded,
    llama: llamaRuntime
      ? { alias: llamaRuntime.alias, baseUrl: llamaRuntime.baseUrl, external: llamaRuntime.external, startedAt: llamaRuntime.startedAt }
      : null,
    profiles,
    gpu,
    llamaDevices: await devices,
    configPath: CONFIG_PATH,
    ollamaUrl: OLLAMA,
    queueLength: pending.filter((j) => !j.cancelled).length,
  }
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  })
}

function upstreamHeaders(from: Headers): Record<string, string> {
  const out: Record<string, string> = {}
  const contentType = from.get("content-type")
  if (contentType) out["content-type"] = contentType
  return out
}

function requestHeaders(from: Headers): Record<string, string> {
  const out: Record<string, string> = { "content-type": "application/json" }
  const accept = from.get("accept")
  if (accept) out.accept = accept
  const userAgent = from.get("user-agent")
  if (userAgent) out["user-agent"] = userAgent
  return out
}

function errorText(status: number, text: string) {
  // Já é JSON de erro do backend? Repassa; senão embrulha no formato OpenAI.
  try {
    const parsed = JSON.parse(text)
    if (parsed && typeof parsed === "object") return text
  } catch {}
  return JSON.stringify({
    error: { message: text.slice(0, 2000) || `erro ${status} no backend local`, type: "local_queue_error" },
  })
}

// --------------------------------------------------------- /v1/* (fila)

function modelInfoForRequest(path: string, raw: string): { model: string; stream: boolean } | { error: string } {
  let parsed: any
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { error: "corpo JSON inválido" }
  }
  if (!parsed || typeof parsed !== "object") return { error: "corpo JSON inválido" }
  const model = typeof parsed.model === "string" ? parsed.model.trim() : ""
  if (!model) return { error: 'campo "model" ausente' }
  return { model, stream: parsed.stream === true }
}

function kindOf(model: string): BackendKind {
  const cfg = readConfig()
  return cfg.llama?.[model] ? "llama" : "ollama"
}

async function handleV1Post(req: Request, url: URL): Promise<Response> {
  const raw = await req.text()
  const info = modelInfoForRequest(url.pathname, raw)
  if ("error" in info) return jsonResponse({ error: { message: info.error, type: "invalid_request_error" } }, 400)
  const { model, stream } = info
  const backend = kindOf(model)
  const path = `${url.pathname}${url.search}`

  if (stream) {
    const abort = new AbortController()
    let finished = false
    let controller: ReadableStreamDefaultController<Uint8Array> | null = null
    let resolveHead!: (h: { status: number; headers: Record<string, string>; body?: string }) => void
    const head = new Promise<{ status: number; headers: Record<string, string>; body?: string }>((r) => {
      resolveHead = r
    })
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c
      },
      cancel() {
        finished = true
        abort.abort()
        resolveHead({ status: 499, headers: { "content-type": "application/json" }, body: "" })
      },
    })
    const job = enqueue({
      model,
      kind: backend,
      path: url.pathname,
      execute: async () => {
        try {
          await prepareBackend(model, backend)
          const target = backendTarget(model, backend, path)
          const res = await fetch(target, {
            method: "POST",
            headers: requestHeaders(req.headers),
            body: raw,
            signal: abort.signal,
          })
          if (!res.ok) {
            const text = await res.text()
            job.error = `backend respondeu ${res.status}`
            resolveHead({ status: res.status, headers: { "content-type": "application/json" }, body: errorText(res.status, text) })
            return
          }
          resolveHead({ status: res.status, headers: upstreamHeaders(res.headers) })
          if (!res.body) return
          const reader = res.body.getReader()
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            if (finished) {
              await reader.cancel().catch(() => {})
              break
            }
            try {
              controller?.enqueue(value)
            } catch {
              finished = true
              await reader.cancel().catch(() => {})
              break
            }
          }
          if (!finished) {
            finished = true
            try {
              controller?.close()
            } catch {}
          }
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e)
          if (abort.signal.aborted) {
            job.cancelled = true
            resolveHead({ status: 499, headers: { "content-type": "application/json" }, body: "" })
            return
          }
          job.error = message
          resolveHead({
            status: 502,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ error: { message, type: "local_queue_error" } }),
          })
        }
      },
      onCancel: (reason) => {
        job.error = reason
        resolveHead({
          status: 503,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ error: { message: reason, type: "local_queue_error" } }),
        })
      },
      onExecuteError: (message) => {
        resolveHead({
          status: 502,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ error: { message, type: "local_queue_error" } }),
        })
      },
    })
    const onAbort = () => {
      abort.abort()
      finished = true
      cancelQueued(job, "cliente desconectou")
    }
    req.signal?.addEventListener("abort", onAbort, { once: true })
    const h = await head
    if (h.body !== undefined) {
      req.signal?.removeEventListener("abort", onAbort)
      if (h.status === 503) {
        return jsonResponse(JSON.parse(h.body || "{}"), 503)
      }
      return new Response(h.body, { status: h.status, headers: h.headers })
    }
    return new Response(stream, { status: h.status, headers: h.headers })
  }

  // Não-streaming: espera o backend terminar e devolve JSON.
  let resolveDone!: (r: { status: number; headers: Record<string, string>; body: string }) => void
  const done = new Promise<{ status: number; headers: Record<string, string>; body: string }>((r) => {
    resolveDone = r
  })
  const abort = new AbortController()
  const job = enqueue({
    model,
    kind: backend,
    path: url.pathname,
    execute: async () => {
      try {
        await prepareBackend(model, backend)
        const target = backendTarget(model, backend, path)
        const res = await fetch(target, {
          method: "POST",
          headers: requestHeaders(req.headers),
          body: raw,
          signal: abort.signal,
        })
        const text = await res.text()
        if (!res.ok) job.error = `backend respondeu ${res.status}`
        resolveDone({
          status: res.status,
          headers: res.ok ? upstreamHeaders(res.headers) : { "content-type": "application/json" },
          body: res.ok ? text : errorText(res.status, text),
        })
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e)
        if (abort.signal.aborted) {
          job.cancelled = true
          resolveDone({ status: 499, headers: {}, body: "" })
          return
        }
        job.error = message
        resolveDone({
          status: 502,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ error: { message, type: "local_queue_error" } }),
        })
      }
    },
    onCancel: (reason) => {
      job.error = reason
      resolveDone({
        status: 503,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ error: { message: reason, type: "local_queue_error" } }),
      })
    },
    onExecuteError: (message) => {
      resolveDone({
        status: 502,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ error: { message, type: "local_queue_error" } }),
      })
    },
  })
  const onAbort = () => {
    abort.abort()
    cancelQueued(job, "cliente desconectou")
  }
  req.signal?.addEventListener("abort", onAbort, { once: true })
  const r = await done
  req.signal?.removeEventListener("abort", onAbort)
  return new Response(r.body, { status: r.status, headers: r.headers })
}

// ----------------------------------------------------- Ollama-compatible

function syntheticTags(cfg: LocalConfig) {
  return Object.entries(cfg.llama ?? {}).map(([alias, p]) => {
    const gguf = p.gguf ? resolve(HOME, p.gguf) : undefined
    let size = 0
    let modified = new Date().toISOString()
    try {
      if (gguf && existsSync(gguf)) {
        const st = statSync(gguf)
        size = st.size
        modified = st.mtime.toISOString()
      }
    } catch {}
    const family = p.family || alias
    return {
      name: profileName(alias, p),
      model: alias,
      modified_at: modified,
      size,
      digest: `workdev-local-${alias}-${size}`,
      details: {
        parent_model: "",
        format: "gguf",
        family,
        families: [family],
        parameter_size: "",
        quantization_level: "gguf",
      },
    }
  })
}

async function handleTags() {
  const cfg = readConfig()
  const ollama = await ollamaGet("/api/tags")
  const models = Array.isArray(ollama?.models) ? ollama.models : []
  return jsonResponse({ models: [...models, ...syntheticTags(cfg)] })
}

async function handleShow(req: Request) {
  const raw = await req.text()
  let model = ""
  try {
    model = String(JSON.parse(raw)?.model ?? "")
  } catch {}
  const cfg = readConfig()
  const profile = model ? cfg.llama?.[model] : undefined
  if (profile) {
    const gguf = profile.gguf ? resolve(HOME, profile.gguf) : undefined
    let modified = new Date().toISOString()
    let size = 0
    try {
      if (gguf && existsSync(gguf)) {
        const st = statSync(gguf)
        size = st.size
        modified = st.mtime.toISOString()
      }
    } catch {}
    const family = profile.family || model
    const capabilities = ["completion"]
    if (profileTools(profile)) capabilities.push("tools")
    if (profileVision(profile)) capabilities.push("vision")
    return jsonResponse({
      parameters: "",
      license: "",
      modified_at: modified,
      details: {
        parent_model: "",
        format: "gguf",
        family,
        families: [family],
        parameter_size: "",
        quantization_level: "gguf",
      },
      capabilities,
      model_info: {
        "general.architecture": family,
        "llama.context_length": profile.ctx ?? 8192,
        "general.size": size,
      },
    })
  }
  try {
    const res = await fetch(`${OLLAMA}/api/show`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: raw,
      signal: AbortSignal.timeout(8000),
    })
    const text = await res.text()
    return new Response(text, {
      status: res.status,
      headers: { "content-type": res.headers.get("content-type") ?? "application/json" },
    })
  } catch (e) {
    return jsonResponse({ error: `ollama indisponível: ${e instanceof Error ? e.message : String(e)}` }, 502)
  }
}

async function handleV1Models() {
  const cfg = readConfig()
  let data: any[] = []
  try {
    const res = await fetch(`${OLLAMA}/v1/models`, { signal: AbortSignal.timeout(3000) })
    if (res.ok) {
      const body = (await res.json()) as any
      if (Array.isArray(body?.data)) data = body.data
    }
  } catch {}
  const known = new Set(data.map((m) => String(m.id)))
  for (const [alias, p] of Object.entries(cfg.llama ?? {})) {
    if (known.has(alias)) continue
    data.push({
      id: alias,
      object: "model",
      created: 0,
      owned_by: "local",
      name: profileName(alias, p),
    })
  }
  return jsonResponse({ object: "list", data })
}

// -------------------------------------------------------- servidor HTTP

async function handle(req: Request): Promise<Response> {
  const url = new URL(req.url)

  if (url.pathname === "/health") {
    return jsonResponse({
      ok: true,
      active: active ? { model: active.model, kind: active.kind } : null,
      pending: pending.filter((j) => !j.cancelled).length,
    })
  }
  if (url.pathname === "/api/queue" && req.method === "GET") return jsonResponse(await queueStatus())
  if (url.pathname === "/api/queue/clear" && req.method === "POST") {
    const n = clearQueue()
    return jsonResponse({ ok: true, cleared: n })
  }
  if (url.pathname === "/api/tags" && req.method === "GET") return handleTags()
  if (url.pathname === "/api/show" && req.method === "POST") return handleShow(req)
  if (url.pathname === "/api/version" && req.method === "GET") {
    const v = await ollamaGet("/api/version")
    if (v) return jsonResponse(v)
    return jsonResponse({ version: "workdev-fila-local" })
  }
  if (url.pathname === "/v1/models" && req.method === "GET") return handleV1Models()
  if (url.pathname.startsWith("/v1/") && req.method === "POST") return handleV1Post(req, url)

  return jsonResponse({ error: { message: `rota não encontrada: ${req.method} ${url.pathname}`, type: "not_found" } }, 404)
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: PORT,
  idleTimeout: 255,
  fetch: handle,
})

async function shutdown() {
  await stopLlama()
  try {
    server.stop(true)
  } catch {}
  process.exit(0)
}
process.on("SIGTERM", () => void shutdown())
process.on("SIGINT", () => void shutdown())

console.log(
  `[fila-local] http://127.0.0.1:${PORT} — ollama ${OLLAMA}, config ${CONFIG_PATH}, histórico ${history.length}`,
)
