// Gerenciador de preview do WorkDev Harness.
// Sobe o dev server de um projeto (detecta o script dev/preview/start do package.json),
// captura a URL publicada, guarda logs e permite parar o processo.
//
// Rodar: bun preview/server.ts   (porta PREVIEW_PORT, padrão 8790)
import { spawn, type ChildProcess } from "node:child_process"
import { existsSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join, resolve, sep } from "node:path"

const PORT = Number(process.env.PREVIEW_PORT ?? 8790)
const INSPECTOR_SCRIPT = readFileSync(new URL("./inspector.js", import.meta.url), "utf8")
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g
const URL_RE = /https?:\/\/(?:localhost|127\.0\.0\.1):\d+\/?/
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const IGNORED = new Set(["node_modules", ".git", "dist", "build", "coverage", ".next", ".turbo", ".cache"])
const FS_ROOTS = (process.env.FS_ROOTS ?? `${process.cwd()}:${homedir()}`)
  .split(":")
  .filter(Boolean)
  .map((p) => realpathSync(resolve(p)))

function ensureAllowed(target: string): string {
  const real = realpathSync(resolve(target))
  const ok = FS_ROOTS.some((root) => real === root || real.startsWith(root + sep))
  if (!ok) throw new Error("Acesso fora das pastas permitidas.")
  return real
}

function listDir(rawPath: string) {
  const dir = ensureAllowed(rawPath)
  if (!statSync(dir).isDirectory()) throw new Error("O caminho não é uma pasta.")
  const entries = readdirSync(dir, { withFileTypes: true })
    .filter((e) => !IGNORED.has(e.name))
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
  const dir = realpathSync(dirname(abs))
  const ok = FS_ROOTS.some((root) => dir === root || dir.startsWith(root + sep))
  if (!ok) throw new Error("Acesso fora das pastas permitidas.")
  const file = join(dir, basename(abs))
  if (existsSync(file) && !statSync(file).isFile()) throw new Error("O caminho não é um arquivo.")
  const size = Buffer.byteLength(content, "utf8")
  if (size > 2_000_000) throw new Error(`Conteúdo muito grande (${size} bytes; limite 2 MB).`)
  writeFileSync(file, content, "utf8")
  return { path: file, name: basename(file), size, content }
}

// ---- Git integrado (status, log, diff, checkpoint e rollback) ----
function runGit(dir: string, args: string[]) {
  const res = Bun.spawnSync(["git", "-C", dir, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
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

function gitStatus(rawDir: string) {
  const dir = ensureAllowed(rawDir)
  if (!isRepo(dir)) return { repo: false, branch: null, files: [] as { path: string; code: string; status: string }[] }
  const branch = runGit(dir, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.trim() || null
  const out = runGit(dir, ["status", "--porcelain=v1"]).stdout
  const files = out
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const code = line.slice(0, 2)
      const path = line.slice(3)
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
  return { repo: true, branch, files }
}

function gitLog(rawDir: string) {
  const dir = ensureAllowed(rawDir)
  if (!isRepo(dir)) return { repo: false, commits: [] as { hash: string; short: string; subject: string; date: string; author: string }[] }
  const out = runGit(dir, ["log", "--pretty=format:%H%x1f%h%x1f%s%x1f%ci%x1f%an", "-n", "40"]).stdout
  const commits = out
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [hash, short, subject, date, author] = line.split("\x1f")
      return { hash, short, subject, date, author }
    })
  return { repo: true, commits }
}

function gitDiff(rawDir: string) {
  const dir = ensureAllowed(rawDir)
  if (!isRepo(dir)) return { repo: false, diff: "" }
  const hasHead = runGit(dir, ["rev-parse", "--verify", "HEAD"]).ok
  let diff = hasHead
    ? runGit(dir, ["diff", "HEAD", "--no-color"]).stdout
    : runGit(dir, ["diff", "--cached", "--no-color"]).stdout
  const untracked = runGit(dir, ["ls-files", "--others", "--exclude-standard"]).stdout.split("\n").filter(Boolean)
  for (const f of untracked.slice(0, 8)) {
    try {
      const st = statSync(join(dir, f))
      if (!st.isFile() || st.size > 60_000) continue
      const out = runGit(dir, ["diff", "--no-index", "--no-color", "/dev/null", f]).stdout
      if (out) diff += out
    } catch {}
  }
  return { repo: true, diff: diff.slice(0, 80_000) }
}

function gitCheckpoint(rawDir: string, message: string) {
  const dir = ensureAllowed(rawDir)
  if (!isRepo(dir)) {
    const init = runGit(dir, ["init", "-q"])
    if (!init.ok) throw new Error(`git init falhou: ${init.stderr.trim()}`)
  }
  ensureGitIgnores(dir)
  runGit(dir, ["add", "-A"])
  if (!runGit(dir, ["status", "--porcelain=v1"]).stdout.trim()) {
    return { ok: true, hash: null, message: "Nada para salvar." }
  }
  const res = runGit(dir, [
    "-c",
    "user.name=WorkDev",
    "-c",
    "user.email=workdev@local",
    "commit",
    "-q",
    "-m",
    message || "checkpoint",
  ])
  if (!res.ok) throw new Error(`git commit falhou: ${res.stderr.trim() || res.stdout.trim()}`)
  const hash = runGit(dir, ["rev-parse", "HEAD"]).stdout.trim()
  return { ok: true, hash, message: "Checkpoint salvo." }
}

function gitRollback(rawDir: string, hash: string) {
  const dir = ensureAllowed(rawDir)
  if (!isRepo(dir)) throw new Error("O projeto ainda não é um repositório Git.")
  if (!/^[0-9a-f]{4,40}$/i.test(hash)) throw new Error("Hash inválido.")
  if (!runGit(dir, ["rev-parse", "--verify", `${hash}^{commit}`]).ok) throw new Error("Checkpoint não encontrado.")
  const res = runGit(dir, ["reset", "--hard", hash])
  if (!res.ok) throw new Error(`Rollback falhou: ${res.stderr.trim()}`)
  return { ok: true, branch: runGit(dir, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.trim(), files: gitStatus(dir).files }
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

function cors(extra: Record<string, string> = {}) {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "access-control-allow-headers": "content-type",
    ...extra,
  }
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: cors({ "content-type": "application/json" }) })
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

async function start(rawDir: string) {
  if (state.proc) throw new Error("Já existe um preview rodando — pare antes de iniciar outro.")
  const dir = resolve(rawDir)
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

  const proc = spawn(bun, args, {
    cwd: dir,
    env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" },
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
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors() })
    if (url.pathname === "/health") return json({ ok: true })
    if (url.pathname === "/status") return json(snapshot())
    if (url.pathname === "/logs") return json({ logs: state.logs.slice(-8000) })
    if (url.pathname === "/inspect" && req.method === "GET") {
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
        const script = `<script>${INSPECTOR_SCRIPT}</script>`
        const head = /<head[^>]*>/i.exec(html)
        const out = head
          ? html.slice(0, head.index + head[0].length) + base + script + html.slice(head.index + head[0].length)
          : base + script + html
        return new Response(out, {
          headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
        })
      } catch (e) {
        return new Response(`Falha ao carregar o preview: ${e instanceof Error ? e.message : String(e)}`, {
          status: 502,
        })
      }
    }
    if (url.pathname === "/fs/list") {
      try {
        return json(listDir(url.searchParams.get("path") || process.cwd()))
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
    if (url.pathname === "/git/status") {
      try {
        return json(gitStatus(url.searchParams.get("dir") || process.cwd()))
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : String(e) }, 400)
      }
    }
    if (url.pathname === "/git/log") {
      try {
        return json(gitLog(url.searchParams.get("dir") || process.cwd()))
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : String(e) }, 400)
      }
    }
    if (url.pathname === "/git/diff") {
      try {
        return json(gitDiff(url.searchParams.get("dir") || process.cwd()))
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : String(e) }, 400)
      }
    }
    if (url.pathname === "/git/checkpoint" && req.method === "POST") {
      try {
        const body = (await req.json().catch(() => ({}))) as { dir?: string; message?: string }
        if (!body.dir) return json({ error: "Informe { dir, message }." }, 400)
        return json(gitCheckpoint(body.dir, body.message || ""))
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : String(e) }, 400)
      }
    }
    if (url.pathname === "/git/rollback" && req.method === "POST") {
      try {
        const body = (await req.json().catch(() => ({}))) as { dir?: string; hash?: string }
        if (!body.dir || !body.hash) return json({ error: "Informe { dir, hash }." }, 400)
        return json(gitRollback(body.dir, body.hash))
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

console.log(`preview manager on http://127.0.0.1:${server.port}`)

process.on("SIGTERM", () => {
  stop()
  process.exit(0)
})
process.on("SIGINT", () => {
  stop()
  process.exit(0)
})
