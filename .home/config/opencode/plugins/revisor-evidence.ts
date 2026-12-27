/**
 * WorkDev Harness · evidências para o revisor.
 *
 * Quando o orquestrador chama o subagente "revisor", o próprio Harness (plugin do motor)
 * coleta, no diretório do projeto aberto:
 *   - o diff real do git (arquivos rastreados alterados, sem arquivos sensíveis),
 *   - a lista de arquivos novos (untracked),
 *   - a saída real do build (código de saída + log), executado pelo Harness.
 * Essas evidências são anexadas ao prompt do revisor, sem depender do resumo do executor.
 */
import { Plugin } from "@opencode/plugin"
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const MAX_DIFF = 14000
const MAX_LOG = 8000
const MAX_UNTRACKED = 60
const MAX_UNTRACKED_FILE = 4000
const SENSITIVE = /(^|\/)(\.env(\..*)?|.*\.pem|.*\.key|id_rsa|id_ed25519|credentials?|secrets?)(\/|$)/i

type Run = { code: number | null; out: string; error?: string }

function run(cmd: string, args: string[], cwd: string, timeout = 120000): Run {
  const r = spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    timeout,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, CI: "1", NO_COLOR: "1", FORCE_COLOR: "0" },
  })
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim()
  return { code: r.status ?? (r.error ? 127 : null), out, error: r.error?.message }
}

/** Launcher de isolamento (Landlock). Sem ele o build não roda sem sandbox. */
function launcherPath(): string | undefined {
  const fromEnv = process.env.WORKDEV_SANDBOX_BIN
  if (fromEnv && existsSync(fromEnv)) return fromEnv
  const here = dirname(fileURLToPath(import.meta.url))
  const local = resolve(here, "../../../..", ".home/bin/landlock-run")
  return existsSync(local) ? local : undefined
}

/** Executa o build dentro do sandbox: escrita só no projeto aberto, ambiente limpo. */
function runSandboxed(root: string, cwd: string, cmd: string, args: string[], timeout: number): Run {
  const launcher = launcherPath()
  if (!launcher) {
    return { code: null, out: "", error: "isolamento indisponível: .home/bin/landlock-run não encontrado (rode ./start.sh)" }
  }
  const r = spawnSync(launcher, ["--root", root, "--", cmd, ...args], {
    cwd,
    encoding: "utf8",
    timeout,
    maxBuffer: 16 * 1024 * 1024,
    env: { PATH: "/usr/local/bin:/usr/bin:/bin", WORKDEV_SANDBOX_ROOT: root },
  })
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim()
  return { code: r.status ?? (r.error ? 127 : null), out, error: r.error?.message }
}

function clip(text: string, max: number) {
  if (text.length <= max) return text
  return `${text.slice(0, max)}\n... (truncado: ${text.length - max} caracteres omitidos)`
}

function isSensitive(path: string) {
  return SENSITIVE.test(path)
}

function packageManager(dir: string): { cmd: string; args: string[] } {
  if (existsSync(join(dir, "bun.lock")) || existsSync(join(dir, "bun.lockb"))) return { cmd: "bun", args: ["run"] }
  if (existsSync(join(dir, "pnpm-lock.yaml"))) return { cmd: "pnpm", args: ["run"] }
  if (existsSync(join(dir, "yarn.lock"))) return { cmd: "yarn", args: ["run"] }
  if (existsSync(join(dir, "package-lock.json"))) return { cmd: "npm", args: ["run"] }
  return existsSync(join(dir, "bun.lock")) ? { cmd: "bun", args: ["run"] } : { cmd: "npm", args: ["run"] }
}

function gitEvidence(dir: string): string {
  const inside = run("git", ["-C", dir, "rev-parse", "--is-inside-work-tree"], dir, 15000)
  if (inside.code !== 0) {
    return "## Diff real (git)\n\nO diretório do projeto não é um repositório git; não há diff para coletar."
  }
  const names = run("git", ["-C", dir, "diff", "--name-only", "HEAD"], dir, 15000)
  const files = names.out.split("\n").map((f) => f.trim()).filter(Boolean).filter((f) => !isSensitive(f))
  const parts: string[] = []
  if (names.code === 0 && files.length > 0) {
    const d = run("git", ["-C", dir, "diff", "HEAD", "--", ...files], dir, 30000)
    parts.push(`Arquivos alterados (rastreados): ${files.join(", ")}\n\n\`\`\`diff\n${clip(d.out, MAX_DIFF)}\n\`\`\``)
  } else if (names.code !== 0) {
    parts.push(`Não foi possível obter o diff: ${clip(names.out || names.error || "erro desconhecido", 1500)}`)
  } else {
    parts.push("Nenhuma alteração em arquivos rastreados.")
  }
  const untracked = run("git", ["-C", dir, "ls-files", "--others", "--exclude-standard"], dir, 15000)
  const fresh = untracked.out.split("\n").map((f) => f.trim()).filter(Boolean).filter((f) => !isSensitive(f))
  if (fresh.length > 0) {
    parts.push(
      `Arquivos novos (untracked): ${fresh.slice(0, MAX_UNTRACKED).join(", ")}${
        fresh.length > MAX_UNTRACKED ? ` ... (+${fresh.length - MAX_UNTRACKED})` : ""
      }`,
    )
    // Conteúdo dos arquivos novos: o revisor precisa ver o que foi criado, não só o nome.
    const contents: string[] = []
    for (const file of fresh.slice(0, MAX_UNTRACKED)) {
      if (isSensitive(file)) continue
      try {
        const abs = join(dir, file)
        const buf = readFileSync(abs)
        if (buf.length > 300_000) {
          contents.push(`### ${file}\n(arquivo com ${buf.length} bytes; conteúdo omitido)`)
          continue
        }
        let binary = false
        for (let i = 0; i < Math.min(buf.length, 8192); i++) if (buf[i] === 0) binary = true
        if (binary) {
          contents.push(`### ${file}\n(arquivo binário; conteúdo omitido)`)
          continue
        }
        contents.push(`### ${file}\n\`\`\`\n${clip(buf.toString("utf8"), MAX_UNTRACKED_FILE)}\n\`\`\``)
      } catch (error) {
        contents.push(`### ${file}\n(não foi possível ler: ${String(error)})`)
      }
    }
    if (contents.length > 0) parts.push(`Conteúdo dos arquivos novos:\n\n${contents.join("\n\n")}`)
  } else {
    parts.push("Nenhum arquivo novo (untracked).")
  }
  return `## Diff real (git, coletado pelo Harness em ${dir})\n\n${parts.join("\n\n")}`
}

function packageDir(dir: string): string | undefined {
  // O projeto aberto normalmente é o diretório com package.json. No workspace demo do harness
  // o projeto fica em <workspace>/demo-site (mesma convenção do preview manager).
  if (existsSync(join(dir, "package.json"))) return dir
  if (existsSync(join(dir, "demo-site", "package.json"))) return join(dir, "demo-site")
  return undefined
}

function buildEvidence(dir: string): string {
  const packageRoot = packageDir(dir)
  if (!packageRoot) {
    return "## Build executado pelo Harness\n\n- Resultado: NÃO VERIFICADO — nenhum package.json encontrado no diretório aberto nem em demo-site/; nenhum build foi executado pelo Harness."
  }
  let scripts: Record<string, string> = {}
  try {
    scripts = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")).scripts ?? {}
  } catch {
    // package.json inválido
  }
  if (!scripts.build) {
    return `## Build executado pelo Harness\n\n- Resultado: NÃO VERIFICADO — o package.json de ${packageRoot} não tem script \`build\`; nenhum build foi executado pelo Harness.`
  }
  const pm = packageManager(packageRoot)
  const cmd = [pm.cmd, ...pm.args, "build"]
  const started = Date.now()
  const r = runSandboxed(dir, packageRoot, pm.cmd, [...pm.args, "build"], 180000)
  const ms = Date.now() - started
  const status =
    r.code === 0
      ? "SUCESSO"
      : r.error && r.error.startsWith("isolamento indisponível")
        ? `NÃO VERIFICADO — ${r.error}`
        : `FALHA (exit ${r.code ?? "sem código"})`
  const log = clip(r.out || "(sem saída)", MAX_LOG)
  return `## Build executado pelo Harness em sandbox isolado (${cmd.join(" ")} em ${packageRoot})\n\n- Resultado: ${status}\n- Código de saída: ${r.code ?? "n/d"}\n- Duração: ${ms}ms\n${
    r.error ? `- Erro do processo: ${r.error}\n` : ""
  }\nLog (stdout + stderr):\n\n\`\`\`\n${log}\n\`\`\``
}

export default Plugin.define({
  id: "workdev.revisor-evidence",
  async setup(ctx) {
    await ctx.tool.hook("execute.before", async (event) => {
      if (event.tool !== "subagent") return
      const input = event.input as { agent?: string; prompt?: string } | undefined
      if (!input || input.agent !== "revisor" || typeof input.prompt !== "string") return
      const dir = ctx.location.directory
      let evidence: string
      try {
        evidence = [gitEvidence(dir), buildEvidence(dir)].join("\n\n")
      } catch (error) {
        evidence = `Falha ao coletar evidências no Harness: ${String(error)}`
      }
      input.prompt = `${input.prompt}\n\n---\n\n# Evidências coletadas diretamente pelo WorkDev Harness (não é resumo do executor)\n\nO WorkDev Harness coletou o diff real e executou o build no diretório do projeto aberto imediatamente antes desta revisão. Use esses dados reais para decidir; se o resumo do executor divergir deles, prevaleça o diff e o build abaixo.\n\n${evidence}`
      event.input = input
      console.log(`[workdev.revisor-evidence] evidências anexadas ao prompt do revisor (${dir})`)
    })
  },
})
