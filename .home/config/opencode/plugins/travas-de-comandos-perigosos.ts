/**
 * WorkDev Harness · travas de comandos perigosos.
 *
 * Antes de qualquer shell rodar, recusa comandos claramente catastróficos:
 *   - `rm -r`/`rm -rf` apontando para a raiz, home, /etc, /usr, /bin, /var, /boot,
 *     a pasta do projeto ou qualquer pasta acima dela (inclusive `.` e `..`);
 *   - `dd` ou redirecionamento escrevendo em dispositivos de bloco;
 *   - `mkfs*`, `fdisk`, `parted` (formatação/partição);
 *   - `chmod -R` / `chown -R` na raiz ou na home;
 *   - fork bomb clássica (`:(){ :|:& };:`);
 *   - `find /` com `-delete` ou `-exec rm`.
 *
 * O sandbox Landlock já limita a escrita ao projeto; esta trava impede o
 * dano dentro do próprio projeto e dá uma mensagem clara em português.
 */
import { Plugin } from "@opencode/plugin"
import { isAbsolute, normalize, resolve, sep } from "node:path"

const SYSTEM_DIRS = ["/", "/etc", "/usr", "/bin", "/sbin", "/var", "/boot", "/opt", "/root", "/lib", "/lib64", "/dev", "/proc", "/sys"]

function splitArgs(s: string): string[] {
  const out: string[] = []
  let cur = ""
  let quote: string | null = null
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (quote) {
      if (c === quote) quote = null
      else if (c === "\\" && quote === '"' && i + 1 < s.length) cur += s[++i]
      else cur += c
    } else if (c === "'" || c === '"') quote = c
    else if (/\s/.test(c)) {
      if (cur) out.push(cur)
      cur = ""
    } else cur += c
  }
  if (cur) out.push(cur)
  return out
}

function hasFlag(args: string[], re: RegExp): boolean {
  return args.some((a) => a.startsWith("-") && !a.startsWith("--") && re.test(a)) || args.includes("--recursive")
}

function isAncestorOrSame(dir: string, target: string): boolean {
  const a = normalize(dir)
  const b = normalize(target)
  return b === "/" || a === b || a.startsWith(b.endsWith(sep) ? b : b + sep) || b === "/" || b === "/home"
}

function expandTarget(t: string, cwd: string, home: string): string {
  let s = t.replace(/^['"]|['"]$/g, "")
  if (s === "~" || s === "$HOME" || s === "${HOME}") s = home
  else if (s.startsWith("~/")) s = home + s.slice(1)
  else if (s.startsWith("$HOME/")) s = home + s.slice(5)
  else if (!isAbsolute(s)) s = resolve(cwd, s)
  return normalize(s)
}

function dangerousRm(segment: string, cwd: string, project: string, home: string): string | null {
  const m = segment.match(/(?:^|[\s;&|(])rm(?:\s+|$)/)
  if (!m) return null
  const rest = segment.slice(m.index! + m[0].length)
  const args = splitArgs(rest.split(/[;&|]/)[0])
  const recursive = hasFlag(args, /[rR]/)
  const targets = args.filter((a) => !a.startsWith("-"))
  if (!recursive) return null
  if (targets.length === 0) return "rm recursivo sem alvo"
  for (const raw of targets) {
    const t = expandTarget(raw, cwd, home)
    if (SYSTEM_DIRS.includes(t)) return `rm recursivo em ${t}`
    if (t === normalize(home)) return `rm recursivo na home (${t})`
    if (isAncestorOrSame(project, t)) return `rm recursivo no projeto ou acima (${t})`
  }
  return null
}

function checkCommand(command: string, cwd: string, project: string, home: string): string | null {
  const segments = command.split(/&&|\|\||[;|\n]/)
  for (const seg of segments) {
    const trimmed = seg.trim()
    if (!trimmed) continue
    if (/:\s*\(\s*\)\s*\{.*:\s*\|\s*:\s*&.*\}/.test(trimmed)) return "fork bomb"
    if (/(?:^|[\s;&|(])rm(?:\s+|$)/.test(trimmed)) {
      const bad = dangerousRm(trimmed, cwd, project, home)
      if (bad) return bad
    }
    if (/(?:^|[\s;&|(])(?:mkfs(?:\.\w+)?|fdisk|parted)(?:\s+|$)/.test(trimmed)) return "formatação/partição de disco"
    const dd = trimmed.match(/(?:^|[\s;&|(])dd\s+([^;&|]*)/)
    if (dd && /\bof=\/dev\/(?:sd|hd|vd|nvme|mmcblk|disk|loop)/.test(dd[1])) return "escrita em dispositivo de bloco (dd)"
    if (/>\s*\/dev\/(?:sd|hd|vd|nvme|mmcblk|disk)/.test(trimmed)) return "escrita em dispositivo de bloco (redirecionamento)"
    const chmod = trimmed.match(/(?:^|[\s;&|(])(?:chmod|chown)\s+(?:-\S+\s+)*([^;&|]*)/)
    if (chmod && /\s-R\b|--recursive/.test(trimmed)) {
      const args = splitArgs(chmod[1])
      for (const raw of args.filter((a) => !a.startsWith("-"))) {
        const t = expandTarget(raw, cwd, home)
        if (t === "/" || t === normalize(home)) return `${trimmed.split(/\s+/)[0]} recursivo em ${t}`
      }
    }
    if (/(?:^|[\s;&|(])find\s+(?:\/|~|\$HOME)\s/.test(trimmed) && /(?:-delete|-exec\s+rm)\b/.test(trimmed)) return "find apagando a partir da raiz/home"
  }
  return null
}

export default Plugin.define({
  id: "workdev.travas-de-comandos-perigosos",
  async setup(ctx) {
    await ctx.shell.hook("create.before", async (inv) => {
      const project = ctx.location.directory
      const home = process.env.HOME || "/home"
      const cwd = inv.cwd || project
      const bad = checkCommand(inv.command, cwd, project, home)
      if (bad) {
        throw new Error(
          `Comando bloqueado pelas travas de segurança do Harness (${bad}). ` +
            `Peça ao usuário para rodar algo destrutivo manualmente ou use um alvo dentro do projeto.`,
        )
      }
    })
  },
})
