/**
 * WorkDev Harness · isolamento dos processos.
 *
 * Todo shell executado pelo motor passa pelo launcher `landlock-run`
 * (sandbox/landlock-run.c, compilado pelo start.sh em .home/bin):
 *   - escrita apenas dentro do projeto aberto;
 *   - leitura/execução do sistema, sem $HOME real, sem .home, sem ~/.ssh;
 *   - ambiente reconstruído do zero (sem tokens/senhas/chaves).
 *
 * FALHA FECHADA: se WORKDEV_SANDBOX_BIN estiver vazio/inválido, ou o binário
 * local não existir/sem permissão de execução, o shell é RECUSADO em vez de
 * rodar sem isolamento (nunca cai para o launcher local quando o env foi
 * definido).
 *
 * As tools de edição (write/edit/patch e MCP de arquivos) também não podem
 * escrever em `.git` — bloqueio antes da execução, além do sandbox.
 */
import { Plugin } from "@opencode/plugin"
import { accessSync, constants as fsConstants, existsSync, realpathSync, statSync } from "node:fs"
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"

type Launcher = { path?: string; error?: string }

function executableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false
    accessSync(path, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

function launcher(): Launcher {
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
  // .home/config/opencode/plugins/ -> <harness>/.home/bin/landlock-run
  const here = dirname(fileURLToPath(import.meta.url))
  const local = resolve(here, "../../../..", ".home/bin/landlock-run")
  if (!existsSync(local)) {
    return { error: "Isolamento indisponível: .home/bin/landlock-run não encontrado. Rode ./start.sh." }
  }
  if (!executableFile(local)) {
    return { error: `Isolamento indisponível: ${local} não tem permissão de execução. Rode ./start.sh.` }
  }
  return { path: local }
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

function isGitPath(cwd: string, candidate: string): boolean {
  const abs = isAbsolute(candidate) ? candidate : resolve(cwd, candidate)
  if (abs.split(sep).some((part) => part === ".git")) return true
  const real = realish(abs)
  return real.split(sep).some((part) => part === ".git")
}

const WRITE_TOOL = /(write|edit|patch|create|move|rename|copy|delete|remove|append|truncate|mkdir|chmod|chown|link|symlink)/i

function patchedPaths(input: Record<string, unknown>): string[] {
  const paths: string[] = []
  for (const key of ["path", "filePath", "file_path", "source", "destination", "target", "newPath", "oldPath", "from", "to"]) {
    const value = input[key]
    if (typeof value === "string" && value) paths.push(value)
  }
  if (typeof input.patchText === "string") {
    for (const line of input.patchText.split(/\r?\n/)) {
      const m = line.match(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/)
      if (m) paths.push(m[1].trim())
    }
  }
  return paths
}

export default Plugin.define({
  id: "workdev.isolamento",
  async setup(ctx) {
    await ctx.shell.hook("create.before", async (inv) => {
      const bin = launcher()
      if (!bin.path) throw new Error(bin.error ?? "Isolamento indisponível.")
      inv.env.WORKDEV_SANDBOX_ROOT = ctx.location.directory
      inv.env.WORKDEV_SANDBOX_SHELL = inv.shell
      inv.shell = bin.path
    })

    await ctx.tool.hook("execute.before", async (event) => {
      const name = String(event.tool ?? "")
      if (!WRITE_TOOL.test(name)) return
      const input = event.input
      if (!input || typeof input !== "object") return
      for (const p of patchedPaths(input as Record<string, unknown>)) {
        if (isGitPath(ctx.location.directory, p)) {
          throw new Error(`Escrita em .git bloqueada pela tool "${name}": ${p}`)
        }
      }
    })
  },
})
