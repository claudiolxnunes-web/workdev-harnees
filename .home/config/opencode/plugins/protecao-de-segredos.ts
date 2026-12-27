/**
 * WorkDev Harness · proteção de segredos.
 *
 * Bloqueia tools e comandos de shell que tentem usar arquivos sensíveis:
 *   - `.env` e `.env.*` (menos `.env.example`, `.env.sample`, `.env.template` e `.env.dist`)
 *   - `*.pem`, `*.key`, `*.p12`, `*.pfx`
 *   - `id_rsa*`, `id_ed25519*`, `known_hosts`, `authorized_keys`, pasta `.ssh`
 *   - `.home/secrets`, `engine-password`, `preview-token`
 *
 * É uma trava de segurança extra às permissões do motor e ao sandbox Landlock;
 * os erros saem em português explicando o que foi bloqueado.
 */
import { Plugin } from "@opencode/plugin"

const SENSITIVE_NAMES = new Set(["engine-password", "preview-token", "known_hosts", "authorized_keys"])
const SAFE_ENV_SUFFIXES = [".example", ".sample", ".template", ".dist"]

function normalizeParts(p: string): string[] {
  return p.replace(/\\/g, "/").split("/").filter(Boolean)
}

function sensitivePath(p: string): string | null {
  const parts = normalizeParts(p)
  const base = parts[parts.length - 1] ?? ""
  const lower = base.toLowerCase()
  if (!lower) return null
  if (SENSITIVE_NAMES.has(lower) || lower.startsWith("id_rsa") || lower.startsWith("id_ed25519")) return base
  if (lower.startsWith(".env")) {
    return SAFE_ENV_SUFFIXES.some((s) => lower.endsWith(s)) ? null : base
  }
  if (lower.endsWith(".pem") || lower.endsWith(".key") || lower.endsWith(".p12") || lower.endsWith(".pfx")) return base
  if (parts.some((x) => x === ".ssh")) return p
  if (parts.includes("secrets") && parts.includes(".home")) return p
  return null
}

function candidatePaths(input: Record<string, unknown>): string[] {
  const keys = ["path", "filePath", "file_path", "pattern", "target", "source", "destination", "newPath", "oldPath", "from", "to", "file", "paths"]
  const out: string[] = []
  for (const key of keys) {
    const value = input[key]
    if (typeof value === "string" && value) out.push(value)
    else if (Array.isArray(value)) {
      for (const item of value) if (typeof item === "string") out.push(item)
    }
  }
  if (typeof input.patchText === "string") {
    for (const line of input.patchText.split(/\r?\n/)) {
      const m = line.match(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/)
      if (m) out.push(m[1].trim())
    }
  }
  return out
}

const SHELL_SENSITIVE =
  /(?:^|[\s"'=;|&()`/])(?:\.home\/secrets|engine-password|preview-token|id_(?:rsa|ed25519)[\w.-]*|\.ssh\/|[\w.-]+\.(?:pem|key|p12|pfx)|\.env(?:\.[\w.-]+)?)(?=$|[\s"'=;|&()`])/

function sensitiveShell(command: string): string | null {
  const cleaned = command.replace(/\.env\.(?:example|sample|template|dist)\b/g, "")
  const m = cleaned.match(SHELL_SENSITIVE)
  return m ? m[0].replace(/^[\s"'=;|&()`/]+/, "") : null
}

export default Plugin.define({
  id: "workdev.protecao-de-segredos",
  async setup(ctx) {
    await ctx.tool.hook("execute.before", async (event) => {
      const input = event.input
      if (!input || typeof input !== "object") return
      for (const p of candidatePaths(input as Record<string, unknown>)) {
        const hit = sensitivePath(p)
        if (hit) {
          throw new Error(`Bloqueado pela proteção de segredos: "${hit}". Não leia nem grave arquivos sensíveis; use dados falsos nos testes.`)
        }
      }
    })

    await ctx.shell.hook("create.before", async (inv) => {
      const hit = sensitiveShell(inv.command)
      if (hit) {
        throw new Error(`Comando bloqueado pela proteção de segredos (menciona "${hit}"). Use dados falsos em vez de arquivos de segredo.`)
      }
    })
  },
})
