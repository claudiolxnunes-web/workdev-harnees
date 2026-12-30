/**
 * WorkDev Harness · auto-aprendizado.
 *
 * Guarda lições em `.home/memory/licoes.md`, arquivo global lido como instrução em toda sessão:
 *  1. Quando o orquestrador recebe o resultado de um subagente "revisor" com
 *     RESULTADO: REPROVADO, a lição (problemas + motivo) é anexada automaticamente.
 *  2. A ferramenta `guardar_licao` permite ao agente gravar uma lição explícita
 *     (correção do usuário, preferência, regra descoberta).
 *
 * O arquivo é deduplicado e limitado às últimas lições; nada de segredos.
 */
import { Plugin } from "@opencode/plugin"
import { Schema } from "effect"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))
const HARNESS_HOME = process.env.WORKDEV_HARNESS_HOME?.trim() || resolve(PLUGIN_DIR, "../../../..")
const LESSONS_FILE = join(HARNESS_HOME, ".home", "memory", "licoes.md")
const USAGE_FILE = join(HARNESS_HOME, ".home", "memory", "skill-usage.json")
const MAX_CHARS = 700
const MAX_ENTRIES = 60

const HEADER = `# Lições e aprendizados do Harness

Arquivo global, lido como instrução em toda sessão. Guarde regras, preferências e correções que valem para o futuro — em uma frase objetiva, sem segredos, chaves, tokens nem detalhes de uma tarefa só.

O revisor grava uma lição automática quando reprova (problemas + motivo).
Quando o usuário corrigir você ou você descobrir uma regra reutilizável, use a ferramenta \`guardar_licao\` com uma frase objetiva.
Para editar ou apagar, use a aba Memória → Lições e aprendizados ou edite este arquivo.
`

function ensureFile() {
  try {
    if (!existsSync(LESSONS_FILE)) {
      mkdirSync(dirname(LESSONS_FILE), { recursive: true })
      writeFileSync(LESSONS_FILE, HEADER)
    }
  } catch (e) {
    console.warn("[workdev.aprendizado] não consegui criar o arquivo de lições:", String(e))
  }
}

const normalize = (text: string) => text.replace(/\s+/g, " ").trim()

function clip(text: string, max = MAX_CHARS): string {
  const chars = Array.from(text)
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`
}

/** Grava uma lição no arquivo global. Devolve se salvou (false = vazia ou repetida). */
function appendLesson(kind: string, text: string): { salvo: boolean; total: number } {
  ensureFile()
  const body = clip(normalize(text))
  let current = HEADER
  try {
    current = readFileSync(LESSONS_FILE, "utf8")
  } catch {
    // arquivo novo
  }
  const lines = current.split("\n")
  const entries = lines.filter((l) => l.startsWith("- "))
  if (!body) return { salvo: false, total: entries.length }
  const key = body.toLowerCase()
  if (entries.some((l) => l.toLowerCase().includes(key))) return { salvo: false, total: entries.length }

  // Timestamp em ISO curto (data + hora UTC) e limita às últimas MAX_ENTRIES.
  const stamp = new Date().toISOString().replace("T", " ").slice(0, 16)
  const entry = `- ${stamp} UTC · ${kind} — ${body}`
  const kept = [...entries, entry].slice(-MAX_ENTRIES)
  const header = HEADER.trimEnd()
  const next = `${header}\n\n${kept.join("\n")}\n`
  try {
    writeFileSync(LESSONS_FILE, next)
    return { salvo: true, total: kept.length }
  } catch (e) {
    console.warn("[workdev.aprendizado] não consegui gravar a lição:", String(e))
    return { salvo: false, total: entries.length }
  }
}

/** Conta o uso de uma skill (lido pelo curador: uso alimenta o ciclo de vida e as decisões). */
function touchSkillUsage(id: string) {
  try {
    let store: Record<string, Record<string, unknown>> = {}
    try {
      const raw = JSON.parse(readFileSync(USAGE_FILE, "utf8"))
      if (raw && typeof raw === "object" && !Array.isArray(raw)) store = raw
    } catch {
      // arquivo novo
    }
    const now = new Date().toISOString()
    const prev = store[id] && typeof store[id] === "object" ? store[id] : {}
    store[id] = {
      ...prev,
      use_count: (typeof prev.use_count === "number" ? prev.use_count : 0) + 1,
      first_used_at: typeof prev.first_used_at === "string" ? prev.first_used_at : now,
      last_used_at: now,
    }
    mkdirSync(dirname(USAGE_FILE), { recursive: true })
    writeFileSync(USAGE_FILE, `${JSON.stringify(store, null, 2)}\n`)
  } catch (e) {
    console.warn("[workdev.aprendizado] falha ao registrar uso de skill:", String(e))
  }
}

function bodyOf(backgroundText: string): string {
  const m = /<background-result[^>]*>([\s\S]*?)<\/background-result>/i.exec(backgroundText)
  return (m ? m[1] : backgroundText).trim()
}

const nonEmpty = (text: string) => text.split("\n").map((l) => l.trim()).filter(Boolean)

function extractSection(
  all: string[],
  start: RegExp,
  stops: RegExp,
): string {
  const idx = all.findIndex((l) => start.test(l))
  if (idx === -1) return ""
  const first = all[idx].replace(start, "").replace(/\*\*/g, "").trim()
  const out: string[] = first ? [first] : []
  for (let i = idx + 1; i < all.length; i++) {
    const line = all[i]
    if (stops.test(line)) break
    out.push(line)
  }
  return out
    .map((l) => l.replace(/^[-*•]\s*/, "").replace(/\*\*/g, ""))
    .join(" ; ")
    .slice(0, 520)
}

const PROBLEMS_START = /^[-*•]?\s*\*{0,2}problemas\b[^:：]*[:：]\s*\*{0,2}\s*/i
const MOTIVO_START = /^[-*•]?\s*\*{0,2}motivo\b[^:：]*[:：]\s*\*{0,2}\s*/i
const STOPS_AFTER_PROBLEMS = /^[-*•]?\s*\*{0,2}(crit[ée]rios?\b|veredito\b|resultado\b|motivo\b|problemas\b|sugest[ãa]o\b)\s*[:：]/i
const STOPS_AFTER_MOTIVO = /^[-*•]?\s*\*{0,2}(resultado\b|veredito\b|crit[ée]rios?\b|problemas\b)\s*[:：]/i

/** Extrai uma lição curta do resultado de um revisor que reprovou; vazio se aprovou. */
function lessonFromReview(backgroundText: string): string {
  const body = bodyOf(backgroundText)
  const all = nonEmpty(body)
  const reprovado = all.some((l) => /resultado\s*[:：]\s*reprovado/i.test(l) || /veredito\s*[:：]\s*reprovado/i.test(l))
  if (!reprovado) return ""
  const problemas = extractSection(all, PROBLEMS_START, STOPS_AFTER_PROBLEMS)
  const motivo = extractSection(all, MOTIVO_START, STOPS_AFTER_MOTIVO)
  if (problemas || motivo) {
    return clip([problemas && `Problemas: ${problemas}`, motivo && `Motivo: ${motivo}`].filter(Boolean).join(" | "))
  }
  const idx = all.findIndex((l) => /(resultado|veredito)\s*[:：]\s*reprovado/i.test(l))
  return clip(all.slice(idx + 1).join(" ") || body)
}

function textOf(message: { content?: unknown }): string {
  const content = Array.isArray(message.content) ? message.content : []
  return (content as Array<Record<string, unknown>>)
    .filter((part) => part && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("\n")
}

export default Plugin.define({
  id: "workdev.aprendizado",
  async setup(ctx) {
    ensureFile()
    console.log(`[workdev.aprendizado] lições globais em ${LESSONS_FILE}`)

    // Lição automática: resultado de subagente revisor com REPROVADO.
    await ctx.session.hook("context", (event) => {
      try {
        for (const message of event.messages) {
          const metadata = (message as { metadata?: Record<string, unknown> }).metadata
          if (!metadata) continue
          if (metadata.source !== "subagent" || metadata.agent !== "revisor" || metadata.state !== "completed") continue
          const lesson = lessonFromReview(textOf(message))
          if (!lesson) continue
          const r = appendLesson("revisor", lesson)
          if (r.salvo) console.log(`[workdev.aprendizado] lição automática do revisor salva (${r.total} no total)`)
        }
      } catch (e) {
        console.warn("[workdev.aprendizado] falha ao extrair lição do revisor:", String(e))
      }
    })

    // Uso das skills: alimenta o curador de skills (uso e última utilização).
    await ctx.tool.hook("execute.after", (event) => {
      try {
        if (event.tool !== "skill" || event.status !== "completed") return
        const input = event.input as { id?: unknown } | null
        if (input && typeof input.id === "string" && input.id) touchSkillUsage(input.id)
      } catch (e) {
        console.warn("[workdev.aprendizado] falha ao registrar uso de skill:", String(e))
      }
    })

    // Lição manual/explícita pelo próprio agente.
    await ctx.tool.transform((tool) => {
      tool.add({
        name: "guardar_licao",
        options: { codemode: false },
        description:
          "Salva uma lição duradoura no arquivo global de lições do WorkDev Harness (.home/memory/licoes.md), lido automaticamente como instrução em todas as sessões. Use quando o usuário corrigir você, quando o revisor reprovar com uma regra reutilizável, ou quando você aprender uma preferência/decisão que vale para o futuro. Não guarde segredos, chaves, tokens nem detalhes passageiros de uma tarefa.",
        input: Schema.Struct({
          licao: Schema.String.annotate({
            description: "A lição em uma frase objetiva: o que fazer ou não fazer e por quê.",
          }),
        }),
        output: Schema.Struct({ salvo: Schema.Boolean, total: Schema.Number }),
        execute: async ({ licao }) => {
          const r = appendLesson("manual", licao)
          const content = r.salvo
            ? `Lição guardada em ${LESSONS_FILE} (${r.total} lições no arquivo).`
            : r.total === 0
              ? "Não salvei: a lição está vazia."
              : "Essa lição já estava guardada."
          return { output: { salvo: r.salvo, total: r.total }, content }
        },
      })
    })
  },
})
