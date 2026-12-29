/**
 * WorkDev Harness — MCP local "jev".
 *
 * Expõe o Jev (TypeSafe, modelo de decisão) através da Decisions API do OpenRouter:
 *   POST https://openrouter.ai/api/v1/decisions
 *
 * Ferramentas expostas (o engine prefixa com o nome do servidor):
 *   jev_decide  — state + até 8 perguntas tipadas (noul/choice/score/box/multi_choice/...)
 *   jev_noul    — probabilidade sim/não
 *   jev_choice  — escolha entre opções rotuladas
 *   jev_score   — score numa escala ordenada
 *
 * A chave é a do OpenRouter já configurada no Harness (credencial "openrouter" no
 * banco do engine) ou, se não houver, a variável OPENROUTER_API_KEY.
 */
import { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import path from "node:path"

const HARNESS_HOME = process.env.WORKDEV_HARNESS_HOME || path.resolve(import.meta.dir, "..")
const DB_PATH = process.env.WORKDEV_ENGINE_DB || path.join(HARNESS_HOME, ".home/share/opencode/opencode-local.db")
const DEFAULT_MODEL = process.env.JEV_MODEL || "typesafe/jev-1.14"
const ENDPOINT = process.env.JEV_ENDPOINT || "https://openrouter.ai/api/v1/decisions"

/** Lê a chave do OpenRouter: env primeiro, depois a credencial do engine. */
function openrouterKey(): string {
  if (process.env.OPENROUTER_API_KEY) return process.env.OPENROUTER_API_KEY
  try {
    if (!existsSync(DB_PATH)) return ""
    const db = new Database(DB_PATH, { readonly: true })
    try {
      const row = db
        .query(
          "select value from credential where integration_id = 'openrouter' order by active desc, time_updated desc limit 1",
        )
        .get() as { value?: string } | null
      if (row?.value) {
        const parsed = JSON.parse(row.value)
        if (parsed?.type === "key" && typeof parsed.key === "string" && parsed.key) return parsed.key
      }
    } finally {
      db.close()
    }
  } catch {
    // cai no erro "sem chave" abaixo
  }
  return ""
}

type Payload = {
  model?: string
  state?: unknown
  questions: Record<string, unknown>
  assets?: unknown
  reference_date?: string
}

async function callJev(payload: Payload): Promise<string> {
  const key = openrouterKey()
  if (!key) {
    throw new Error(
      "Chave do OpenRouter não encontrada. Configure o OpenRouter na aba Provedores do WorkDev Harness (ou exporte OPENROUTER_API_KEY).",
    )
  }
  const body: Record<string, unknown> = {
    model: payload.model || DEFAULT_MODEL,
    state: payload.state,
    questions: payload.questions,
  }
  if (payload.assets !== undefined) body.assets = payload.assets
  if (payload.reference_date !== undefined) body.reference_date = payload.reference_date
  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120000),
  })
  const text = await res.text()
  if (!res.ok) {
    throw new Error(`OpenRouter Decisions API respondeu ${res.status}: ${text.slice(0, 1500)}`)
  }
  return text
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`Argumento "${name}" (string) é obrigatório.`)
  return value
}

const STATE_SCHEMA = {
  description: "The state to judge: text (string) or an array of content parts (e.g. text + image_url).",
}

const MODEL_SCHEMA = {
  type: "string",
  description: `OpenRouter decisions model id. Default: ${DEFAULT_MODEL} (free agents may use other Decisions models available on your OpenRouter account).`,
}

const TOOLS = [
  {
    name: "decide",
    description:
      "Full Jev contract: send a state plus up to 8 typed questions (noul, choice, score, box, multi_choice, extract_*) in one call. Returns typed answers with calibrated probabilities (JSON). Use this to batch several judgments about the same state.",
    inputSchema: {
      type: "object",
      properties: {
        state: STATE_SCHEMA,
        questions: {
          type: "object",
          description:
            'Map of question key to typed question, e.g. {"team":{"type":"choice","instructions":"Which team?","criteria":{"billing":"Payments and invoices","technical":"Bugs and outages"}}}.',
        },
        assets: { description: "Optional assets map (PNG/JPEG/WebP/PDF references) for multimodal or value questions." },
        reference_date: { type: "string", description: "Optional YYYY-MM-DD anchor for relative dates in extract_date questions." },
        model: MODEL_SCHEMA,
      },
      required: ["state", "questions"],
    },
  },
  {
    name: "noul",
    description:
      "Ask a single yes/no question about a state. Returns {noul: probability 0-1, confidence}. Use a threshold on the probability; do not treat the model as a chat model.",
    inputSchema: {
      type: "object",
      properties: {
        state: STATE_SCHEMA,
        question: { type: "string", description: "The yes/no question (instructions), written as a clear condition." },
        criteria: {
          type: "object",
          description: 'Optional definitions: {true: "...", false: "..."} explaining what counts as true/false.',
        },
        model: MODEL_SCHEMA,
      },
      required: ["state", "question"],
    },
  },
  {
    name: "choice",
    description:
      "Classify a state into one labelled option. Returns {choice: winning key, probabilities: {key: p}, confidence}.",
    inputSchema: {
      type: "object",
      properties: {
        state: STATE_SCHEMA,
        question: { type: "string", description: "What to classify." },
        options: {
          description:
            'The options: an object {key: description} (recommended) or an array of strings (each option described by itself).',
        },
        model: MODEL_SCHEMA,
      },
      required: ["state", "question", "options"],
    },
  },
  {
    name: "score",
    description:
      "Score a state on an ordered rubric. Returns {score: expected value from 0 to N-1, probabilities, confidence}.",
    inputSchema: {
      type: "object",
      properties: {
        state: STATE_SCHEMA,
        question: { type: "string", description: "What to assess." },
        levels: {
          type: "array",
          items: { type: "string" },
          description: "Ordered levels from lowest to highest, each with a short description (2-10 levels).",
        },
        model: MODEL_SCHEMA,
      },
      required: ["state", "question", "levels"],
    },
  },
] as const

function buildCriteria(options: unknown, question: string): Record<string, string> {
  if (Array.isArray(options)) {
    if (options.length < 2) throw new Error(`"options" precisa ter pelo menos 2 opções.`)
    const out: Record<string, string> = {}
    for (const o of options) {
      if (typeof o !== "string" || !o.trim()) throw new Error(`Cada opção de "${question}" deve ser uma string não vazia.`)
      out[o] = o
    }
    return out
  }
  if (options && typeof options === "object") {
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(options as Record<string, unknown>)) {
      out[k] = String(v ?? "")
    }
    if (Object.keys(out).length < 2) throw new Error(`"options" precisa ter pelo menos 2 opções.`)
    return out
  }
  throw new Error(`"options" é obrigatório: objeto {chave: descrição} ou array de strings.`)
}

async function runTool(name: string, args: Record<string, unknown>): Promise<string> {
  const model = typeof args.model === "string" && args.model ? args.model : undefined
  if (name === "decide") {
    if (!args.questions || typeof args.questions !== "object") throw new Error(`"questions" é obrigatório.`)
    return callJev({
      model,
      state: args.state,
      questions: args.questions as Record<string, unknown>,
      assets: args.assets,
      reference_date: args.reference_date as string | undefined,
    })
  }
  const state = args.state
  if (state === undefined || state === null) throw new Error(`Argumento "state" é obrigatório.`)
  if (name === "noul") {
    const question = requireString(args.question, "question")
    const q: Record<string, unknown> = { type: "noul", instructions: question }
    if (args.criteria && typeof args.criteria === "object") q.criteria = args.criteria
    return callJev({ model, state, questions: { answer: q } })
  }
  if (name === "choice") {
    const question = requireString(args.question, "question")
    const criteria = buildCriteria(args.options, question)
    return callJev({ model, state, questions: { answer: { type: "choice", instructions: question, criteria } } })
  }
  if (name === "score") {
    const question = requireString(args.question, "question")
    const levels = args.levels
    if (!Array.isArray(levels) || levels.length < 2) throw new Error(`"levels" precisa ser um array com 2 a 10 níveis.`)
    return callJev({ model, state, questions: { answer: { type: "score", instructions: question, criteria: levels } } })
  }
  throw new Error(`Ferramenta desconhecida: ${name}`)
}

function reply(id: unknown, result: unknown) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n")
}
function replyError(id: unknown, code: number, message: string) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n")
}

async function handle(msg: any) {
  const { id, method, params } = msg
  if (id === undefined || id === null) return // notificação (ex.: notifications/initialized)
  try {
    if (method === "initialize") {
      reply(id, {
        protocolVersion: params?.protocolVersion || "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "jev", version: "0.1.0" },
      })
      return
    }
    if (method === "ping") {
      reply(id, {})
      return
    }
    if (method === "tools/list") {
      reply(id, { tools: TOOLS })
      return
    }
    if (method === "tools/call") {
      const name = params?.name
      const args = (params?.arguments || {}) as Record<string, unknown>
      if (typeof name !== "string") {
        replyError(id, -32602, "tools/call sem nome de ferramenta")
        return
      }
      try {
        const text = await runTool(name, args)
        reply(id, { content: [{ type: "text", text }] })
      } catch (err) {
        reply(id, {
          content: [{ type: "text", text: `Erro: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        })
      }
      return
    }
    replyError(id, -32601, `Método não suportado: ${method}`)
  } catch (err) {
    replyError(id, -32603, err instanceof Error ? err.message : String(err))
  }
}

let buffer = ""
process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk: string) => {
  buffer += chunk
  let newline: number
  while ((newline = buffer.indexOf("\n")) !== -1) {
    const line = buffer.slice(0, newline).trim()
    buffer = buffer.slice(newline + 1)
    if (!line) continue
    let msg: unknown
    try {
      msg = JSON.parse(line)
    } catch {
      continue
    }
    void handle(msg)
  }
})
process.stdin.on("end", () => process.exit(0))
