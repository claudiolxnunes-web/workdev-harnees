// Monitor de uso e créditos do WorkDev Harness.
//
// - Lê, somente leitura, os metadados do banco do motor (tokens/custo já gravados em cada
//   resposta do modelo e as credenciais ativas dos provedores).
// - Consulta as APIs públicas que expõem saldo/uso (DeepSeek, OpenRouter, Moonshot) e
//   verifica se os provedores locais (FreeLLMAPI, 9Router, Ollama) estão no ar.
// - NUNCA devolve chaves nem registra segredos: apenas números agregados.
import { Database } from "bun:sqlite"
import { readFileSync, readdirSync, existsSync } from "node:fs"
import { resolve } from "node:path"

const HARNESS_DIR = resolve(import.meta.dir, "..")
const ROUTING_FILE = resolve(HARNESS_DIR, ".home", "roteamento.json")
const AGENTS_DIR = resolve(HARNESS_DIR, ".home", "config", "opencode", "agents")
const OPENCODE_JSON = resolve(HARNESS_DIR, ".home", "config", "opencode", "opencode.json")

function dbPath() {
  const data = process.env.XDG_DATA_HOME || resolve(HARNESS_DIR, ".home", "share")
  return resolve(data, "opencode", "opencode-local.db")
}

export type UsageTokens = {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
  total: number
}
export type UsageBucket = { cost: number; requests: number; tokens: UsageTokens }
export type UsageBalance = {
  kind: "balance" | "credits" | "local" | "none" | "error"
  currency?: string
  remaining?: number
  total?: number
  used?: number
  available?: boolean
  online?: boolean
  details: { label: string; value: string }[]
  note?: string
}
export type UsageProvider = {
  providerID: string
  name: string
  connected: boolean
  local: boolean
  today: UsageBucket
  month: UsageBucket
  all: UsageBucket
  lastUsed: number | null
  freeModels: number
  totalModels: number
  balance: UsageBalance
}
export type UsageModel = {
  providerID: string
  modelID: string
  name?: string
  free: boolean
  today: UsageBucket
  month: UsageBucket
  all: UsageBucket
}
export type UsageAgent = {
  agent: string
  label: string
  model: string | null
  fallbacks: string[]
  today: UsageBucket
  month: UsageBucket
  all: UsageBucket
}
export type UsageReport = {
  generatedAt: number
  totals: { today: UsageBucket; week: UsageBucket; month: UsageBucket; all: UsageBucket }
  daily: { date: string; cost: number; requests: number; tokens: number }[]
  providers: UsageProvider[]
  models: UsageModel[]
  agents: UsageAgent[]
  notes: string[]
}

const PROVIDER_NAMES: Record<string, string> = {
  deepseek: "DeepSeek",
  openrouter: "OpenRouter",
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google Gemini",
  groq: "Groq",
  cerebras: "Cerebras",
  sambanova: "SambaNova",
  cohere: "Cohere",
  mistral: "Mistral",
  huggingface: "Hugging Face",
  nvidia: "Nvidia",
  moonshotai: "Moonshot AI",
  alibaba: "Alibaba",
  zai: "Z.AI",
  freellmapi: "FreeLLMAPI",
  "9router": "9Router",
  ollama: "Ollama (fila local)",
  opencode: "OpenCode (embutido)",
}

const AGENT_LABELS: Record<string, string> = {
  orquestrador: "Orquestrador",
  planejador: "Planejador",
  executor: "Executor",
  revisor: "Revisor",
  explore: "Explore",
  general: "General",
}

const LOCAL_PROVIDERS = new Set(["freellmapi", "9router", "ollama"])
const LOCAL_DEFAULT_BASE: Record<string, string> = {
  freellmapi: "http://127.0.0.1:3001/v1",
  "9router": "http://127.0.0.1:20128/v1",
  ollama: "http://127.0.0.1:8791/v1",
}

function emptyTokens(): UsageTokens {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
}
function emptyBucket(): UsageBucket {
  return { cost: 0, requests: 0, tokens: emptyTokens() }
}
function addTokens(dst: UsageTokens, t: Partial<UsageTokens>) {
  dst.input += num(t.input)
  dst.output += num(t.output)
  dst.reasoning += num(t.reasoning)
  dst.cacheRead += num(t.cacheRead)
  dst.cacheWrite += num(t.cacheWrite)
  dst.total = dst.input + dst.output + dst.reasoning + dst.cacheRead + dst.cacheWrite
}
function addToBucket(bucket: UsageBucket, tokens: UsageTokens, cost: number) {
  bucket.cost += cost
  bucket.requests += 1
  bucket.tokens.input += tokens.input
  bucket.tokens.output += tokens.output
  bucket.tokens.reasoning += tokens.reasoning
  bucket.tokens.cacheRead += tokens.cacheRead
  bucket.tokens.cacheWrite += tokens.cacheWrite
  bucket.tokens.total += tokens.total
}
function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0
}
function dayKey(ms: number) {
  const d = new Date(ms)
  const p = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}
function startOfDay(ms: number) {
  const d = new Date(ms)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}

// ---------- Uso (tokens/custo por provedor, modelo e agente) ----------

type RawUsage = {
  providerID: string
  modelID: string
  agent: string
  created: number
  cost: number
  tokens: UsageTokens
}

function readUsageRows(): RawUsage[] {
  const path = dbPath()
  if (!existsSync(path)) return []
  const rows: RawUsage[] = []
  try {
    const db = new Database(path, { readonly: true })
    const list = db
      .query("select data, time_created from session_message where type = 'assistant'")
      .all() as { data: string; time_created: number }[]
    db.close()
    for (const row of list) {
      let d: any
      try {
        d = JSON.parse(row.data)
      } catch {
        continue
      }
      const cost = num(d?.cost)
      const t = d?.tokens
      if (!t && !cost) continue
      const tokens = emptyTokens()
      addTokens(tokens, { input: t?.input, output: t?.output, reasoning: t?.reasoning, cacheRead: t?.cache?.read, cacheWrite: t?.cache?.write })
      if (tokens.total <= 0 && cost <= 0) continue
      rows.push({
        providerID: typeof d?.model?.providerID === "string" ? d.model.providerID : "desconhecido",
        modelID: typeof d?.model?.id === "string" ? d.model.id : "desconhecido",
        agent: typeof d?.agent === "string" ? d.agent : "—",
        created: num(d?.time?.created) || num(row.time_created),
        cost,
        tokens,
      })
    }
  } catch {
    // banco ocupado/indisponível: o monitor ainda mostra saldos
  }
  return rows
}

// ---------- Catálogo (nomes e modelos grátis) ----------

type CatalogModel = { providerID: string; id: string; name?: string; cost?: { input?: number; output?: number }[] }

async function fetchCatalog(projectRoot: string): Promise<CatalogModel[]> {
  const password = process.env.OPENCODE_PASSWORD
  if (!password) return []
  const port = process.env.OPENCODE_PORT || "4096"
  const url = `http://127.0.0.1:${port}/api/model?directory=${encodeURIComponent(projectRoot)}`
  try {
    const auth = "Basic " + Buffer.from(`opencode:${password}`).toString("base64")
    const res = await fetch(url, { headers: { Authorization: auth }, signal: AbortSignal.timeout(4000) })
    if (!res.ok) return []
    const body = (await res.json()) as { data?: CatalogModel[] }
    return Array.isArray(body.data) ? body.data : []
  } catch {
    return []
  }
}

function modelIsFree(m: CatalogModel) {
  const costs = Array.isArray(m.cost) ? m.cost : []
  if (costs.length === 0) return true
  return costs.every((c) => num(c.input) === 0 && num(c.output) === 0)
}

// ---------- Credenciais e configuração local (nunca saem deste módulo) ----------

function readCredentials(): Map<string, string> {
  const out = new Map<string, string>()
  try {
    const path = dbPath()
    if (existsSync(path)) {
      const db = new Database(path, { readonly: true })
      const rows = db.query("select integration_id, value from credential where active = 1").all() as {
        integration_id: string
        value: string
      }[]
      db.close()
      for (const row of rows) {
        try {
          const v = JSON.parse(row.value)
          if (v?.type === "key" && typeof v.key === "string" && v.key) out.set(row.integration_id, v.key)
        } catch {}
      }
    }
  } catch {}
  if (!out.has("deepseek") && process.env.DEEPSEEK_API_KEY) out.set("deepseek", process.env.DEEPSEEK_API_KEY)
  return out
}

function readLocalBaseUrls(): Record<string, string> {
  const out: Record<string, string> = { ...LOCAL_DEFAULT_BASE }
  try {
    const cfg = JSON.parse(readFileSync(OPENCODE_JSON, "utf8")) as {
      providers?: Record<string, { settings?: { baseURL?: unknown } }>
    }
    for (const [id, p] of Object.entries(cfg.providers ?? {})) {
      if (LOCAL_PROVIDERS.has(id) && typeof p?.settings?.baseURL === "string") out[id] = p.settings.baseURL
    }
  } catch {}
  return out
}

function readAgentFiles(): { agent: string; model: string | null }[] {
  try {
    return readdirSync(AGENTS_DIR)
      .filter((f) => f.endsWith(".md") && /^[a-z0-9_-]+$/i.test(f.slice(0, -3)))
      .map((f) => {
        const agent = f.slice(0, -3)
        try {
          const text = readFileSync(resolve(AGENTS_DIR, f), "utf8")
          const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? ""
          const model = /^model:\s*(\S+)\s*$/m.exec(fm)?.[1] ?? null
          return { agent, model }
        } catch {
          return { agent, model: null }
        }
      })
  } catch {
    return []
  }
}

function readFallbacks(): Record<string, string[]> {
  try {
    const raw = JSON.parse(readFileSync(ROUTING_FILE, "utf8")) as { fallbacks?: Record<string, unknown> }
    const out: Record<string, string[]> = {}
    for (const [agent, list] of Object.entries(raw.fallbacks ?? {})) {
      if (Array.isArray(list)) out[agent] = list.filter((x): x is string => typeof x === "string")
    }
    return out
  } catch {
    return {}
  }
}

// ---------- Saldos (APIs públicas) ----------

function brlMoney(currency: string, value: number) {
  try {
    return new Intl.NumberFormat("pt-BR", { style: "currency", currency }).format(value)
  } catch {
    return `${currency} ${value.toFixed(2)}`
  }
}

async function getJson(url: string, headers: Record<string, string>, timeoutMs = 8000) {
  try {
    const res = await fetch(url, {
      headers: { Accept: "application/json", "User-Agent": "workdev-harness-monitor", ...headers },
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await res.text()
    let body: any = null
    try {
      body = text ? JSON.parse(text) : null
    } catch {}
    return { ok: res.ok, status: res.status, body, error: res.ok ? "" : text.slice(0, 200) }
  } catch (e) {
    return { ok: false, status: 0, body: null, error: e instanceof Error ? e.message : String(e) }
  }
}

const balanceCache = new Map<string, { at: number; value: UsageBalance }>()
const BALANCE_TTL = 60_000

function noneBalance(note: string): UsageBalance {
  return { kind: "none", details: [], note }
}

async function probeLocal(providerID: string, key: string | undefined, baseUrl: string): Promise<UsageBalance> {
  const url = `${baseUrl.replace(/\/+$/, "")}/models`
  const headers: Record<string, string> = {}
  if (key) headers.Authorization = `Bearer ${key}`
  const r = await getJson(url, headers, 2000)
  const online = r.ok
  return {
    kind: "local",
    online,
    details: [{ label: "Serviço local", value: online ? "online" : "fora do ar" }],
    note: "Roda na sua máquina — não consome crédito de provedor externo.",
  }
}

async function computeBalance(
  providerID: string,
  key: string | undefined,
  localBases: Record<string, string>,
): Promise<UsageBalance> {
  if (LOCAL_PROVIDERS.has(providerID)) {
    return probeLocal(providerID, key, localBases[providerID] ?? LOCAL_DEFAULT_BASE[providerID])
  }
  if (providerID === "opencode") {
    return noneBalance("Provedor embutido do motor (modelos gratuitos); não tem saldo a consultar.")
  }
  if (!key) {
    return noneBalance("Sem chave ativa cadastrada para consultar o saldo.")
  }
  if (providerID === "deepseek") {
    const r = await getJson("https://api.deepseek.com/user/balance", { Authorization: `Bearer ${key}` })
    if (!r.ok || !Array.isArray(r.body?.balance_infos) || r.body.balance_infos.length === 0) {
      return {
        kind: "error",
        details: [],
        note: `Não foi possível consultar o saldo (${r.error || r.status || "sem resposta"}).`,
      }
    }
    const info = r.body.balance_infos[0]
    const currency = typeof info.currency === "string" ? info.currency : "USD"
    const total = Number(info.total_balance)
    return {
      kind: "balance",
      currency,
      remaining: Number.isFinite(total) ? total : undefined,
      total: Number.isFinite(total) ? total : undefined,
      available: r.body.is_available !== false,
      details: [
        { label: "Recarga", value: brlMoney(currency, Number(info.topped_up_balance) || 0) },
        { label: "Concedido/bônus", value: brlMoney(currency, Number(info.granted_balance) || 0) },
      ],
      note: r.body.is_available === false ? "A API está marcando o saldo como indisponível para uso." : undefined,
    }
  }
  if (providerID === "openrouter") {
    const [credits, keyInfo] = await Promise.all([
      getJson("https://openrouter.ai/api/v1/credits", { Authorization: `Bearer ${key}` }),
      getJson("https://openrouter.ai/api/v1/key", { Authorization: `Bearer ${key}` }),
    ])
    if (!credits.ok || !credits.body?.data) {
      return {
        kind: "error",
        details: [],
        note: `Não foi possível consultar os créditos (${credits.error || credits.status || "sem resposta"}).`,
      }
    }
    const total = num(credits.body.data.total_credits)
    const used = num(credits.body.data.total_usage)
    const remaining = Math.max(0, total - used)
    const details: { label: string; value: string }[] = [
      { label: "Créditos da conta", value: brlMoney("USD", total) },
      { label: "Já usado na conta", value: brlMoney("USD", used) },
    ]
    if (keyInfo.ok && keyInfo.body?.data) {
      const k = keyInfo.body.data
      details.push(
        { label: "Gasto desta chave hoje", value: brlMoney("USD", num(k.usage_daily)) },
        { label: "Gasto desta chave (7 dias)", value: brlMoney("USD", num(k.usage_weekly)) },
        { label: "Gasto desta chave (30 dias)", value: brlMoney("USD", num(k.usage_monthly)) },
        {
          label: "Limite desta chave",
          value:
            k.limit === null || k.limit === undefined
              ? "sem limite definido"
              : `${brlMoney("USD", num(k.limit_remaining))} restantes de ${brlMoney("USD", num(k.limit))}`,
        },
        { label: "Modelos :free", value: k.is_free_tier ? "conta sem créditos (limite diário menor)" : "conta com créditos (limite diário maior)" },
      )
    }
    return { kind: "credits", currency: "USD", total, used, remaining, details }
  }
  if (providerID === "moonshotai") {
    const r = await getJson("https://api.moonshot.ai/v1/users/me/balance", { Authorization: `Bearer ${key}` })
    if (!r.ok || !r.body?.data || typeof r.body.data.available_balance !== "number") {
      return {
        kind: "error",
        details: [],
        note: `Não foi possível consultar o saldo (${r.error || r.status || "sem resposta"}).`,
      }
    }
    const d = r.body.data
    return {
      kind: "balance",
      currency: "USD",
      remaining: num(d.available_balance),
      total: num(d.available_balance),
      details: [
        { label: "Caixa", value: brlMoney("USD", num(d.cash_balance)) },
        { label: "Vouchers", value: brlMoney("USD", num(d.voucher_balance)) },
      ],
    }
  }
  if (providerID === "anthropic" || providerID === "openai" || providerID === "google") {
    return noneBalance(
      "A API pública não informa saldo pela chave; consulte o painel de faturamento do provedor. O gasto feito pelo Harness aparece nas colunas ao lado.",
    )
  }
  return noneBalance(
    "A API não expõe saldo restante/limite. O que foi gasto pelo Harness aparece nas colunas ao lado; modelos de plano gratuito não têm saldo em dinheiro.",
  )
}

async function balanceFor(
  providerID: string,
  key: string | undefined,
  localBases: Record<string, string>,
  force: boolean,
): Promise<UsageBalance> {
  const cached = balanceCache.get(providerID)
  if (!force && cached && Date.now() - cached.at < BALANCE_TTL) return cached.value
  let value: UsageBalance
  try {
    value = await computeBalance(providerID, key, localBases)
  } catch (e) {
    value = { kind: "error", details: [], note: e instanceof Error ? e.message : String(e) }
  }
  balanceCache.set(providerID, { at: Date.now(), value })
  return value
}

// ---------- Relatório ----------

export async function usageReport(projectRoot: string, forceRefresh = false): Promise<UsageReport> {
  const rows = readUsageRows()
  const now = Date.now()
  const todayStart = startOfDay(now)
  const weekStart = todayStart - 6 * 24 * 60 * 60 * 1000
  const monthStart = todayStart - 29 * 24 * 60 * 60 * 1000

  const totals = { today: emptyBucket(), week: emptyBucket(), month: emptyBucket(), all: emptyBucket() }
  const dayMap = new Map<string, { date: string; cost: number; requests: number; tokens: number }>()
  for (let i = 13; i >= 0; i--) {
    const key = dayKey(todayStart - i * 24 * 60 * 60 * 1000)
    dayMap.set(key, { date: key, cost: 0, requests: 0, tokens: 0 })
  }

  type Bucketed = { today: UsageBucket; month: UsageBucket; all: UsageBucket; lastUsed?: number; lastModel?: string }
  const providers = new Map<string, Bucketed>()
  const models = new Map<string, Bucketed & { providerID: string; modelID: string }>()
  const agents = new Map<string, Bucketed>()
  const bucketOf = (map: Map<string, Bucketed>, k: string) => {
    let b = map.get(k)
    if (!b) {
      b = { today: emptyBucket(), month: emptyBucket(), all: emptyBucket() }
      map.set(k, b)
    }
    return b
  }

  for (const r of rows) {
    addToBucket(totals.all, r.tokens, r.cost)
    if (r.created >= monthStart) addToBucket(totals.month, r.tokens, r.cost)
    if (r.created >= weekStart) addToBucket(totals.week, r.tokens, r.cost)
    if (r.created >= todayStart) addToBucket(totals.today, r.tokens, r.cost)

    const dk = dayKey(r.created)
    const day = dayMap.get(dk)
    if (day) {
      day.cost += r.cost
      day.requests += 1
      day.tokens += r.tokens.total
    }

    const p = bucketOf(providers, r.providerID)
    addToBucket(p.all, r.tokens, r.cost)
    if (r.created >= monthStart) addToBucket(p.month, r.tokens, r.cost)
    if (r.created >= todayStart) addToBucket(p.today, r.tokens, r.cost)
    p.lastUsed = Math.max(p.lastUsed ?? 0, r.created)

    const mk = `${r.providerID}/${r.modelID}`
    const m = bucketOf(models, mk) as Bucketed & { providerID: string; modelID: string }
    m.providerID = r.providerID
    m.modelID = r.modelID
    addToBucket(m.all, r.tokens, r.cost)
    if (r.created >= monthStart) addToBucket(m.month, r.tokens, r.cost)
    if (r.created >= todayStart) addToBucket(m.today, r.tokens, r.cost)

    const a = bucketOf(agents, r.agent)
    addToBucket(a.all, r.tokens, r.cost)
    if (r.created >= monthStart) addToBucket(a.month, r.tokens, r.cost)
    if (r.created >= todayStart) addToBucket(a.today, r.tokens, r.cost)
    a.lastModel = mk
    a.lastUsed = Math.max(a.lastUsed ?? 0, r.created)
  }

  const catalog = await fetchCatalog(projectRoot)
  const catalogByKey = new Map<string, CatalogModel>()
  const catalogByProvider = new Map<string, { total: number; free: number }>()
  for (const c of catalog) {
    catalogByKey.set(`${c.providerID}/${c.id}`, c)
    const agg = catalogByProvider.get(c.providerID) ?? { total: 0, free: 0 }
    agg.total += 1
    if (modelIsFree(c)) agg.free += 1
    catalogByProvider.set(c.providerID, agg)
  }

  const keys = readCredentials()
  const localBases = readLocalBaseUrls()
  const providerIDs = new Set<string>([
    ...keys.keys(),
    ...providers.keys(),
    ...LOCAL_PROVIDERS,
    ...catalogByProvider.keys(),
  ])
  // Provedores locais que aparecem só no catálogo também entram; provedores com saldo
  // consultável entram mesmo sem chave (aparecem com o aviso de chave ausente).
  for (const p of ["deepseek", "openrouter", "moonshotai"]) providerIDs.add(p)

  const providerList: UsageProvider[] = await Promise.all(
    [...providerIDs].map(async (providerID) => {
      const b = providers.get(providerID) ?? { today: emptyBucket(), month: emptyBucket(), all: emptyBucket() }
      const cat = catalogByProvider.get(providerID) ?? { total: 0, free: 0 }
      return {
        providerID,
        name: PROVIDER_NAMES[providerID] ?? providerID,
        connected: LOCAL_PROVIDERS.has(providerID) || keys.has(providerID) || providerID === "opencode",
        local: LOCAL_PROVIDERS.has(providerID),
        today: b.today,
        month: b.month,
        all: b.all,
        lastUsed: b.lastUsed ?? null,
        freeModels: cat.free,
        totalModels: cat.total,
        balance: await balanceFor(providerID, keys.get(providerID), localBases, forceRefresh),
      } satisfies UsageProvider
    }),
  )
  providerList.sort((a, b) => b.all.cost - a.all.cost || b.today.requests - a.today.requests || a.name.localeCompare(b.name))

  const modelList: UsageModel[] = [...models.values()]
    .map((m) => {
      const c = catalogByKey.get(`${m.providerID}/${m.modelID}`)
      return {
        providerID: m.providerID,
        modelID: m.modelID,
        name: c?.name,
        free: c ? modelIsFree(c) : false,
        today: m.today,
        month: m.month,
        all: m.all,
      }
    })
    .sort((a, b) => b.month.cost - a.month.cost || b.month.requests - a.month.requests || a.providerID.localeCompare(b.providerID))
    .slice(0, 25)

  const agentFiles = readAgentFiles()
  const fallbacks = readFallbacks()
  const agentIDs = new Set<string>([...agentFiles.map((a) => a.agent), ...agents.keys()])
  const configured = new Map(agentFiles.map((a) => [a.agent, a.model]))
  const agentList: UsageAgent[] = [...agentIDs]
    .map((agent) => {
      const b = agents.get(agent) ?? { today: emptyBucket(), month: emptyBucket(), all: emptyBucket() }
      return {
        agent,
        label: AGENT_LABELS[agent] ?? agent,
        model: configured.get(agent) ?? b.lastModel ?? null,
        fallbacks: fallbacks[agent] ?? [],
        today: b.today,
        month: b.month,
        all: b.all,
      }
    })
    .sort((a, b) => b.all.cost - a.all.cost || a.label.localeCompare(b.label))

  return {
    generatedAt: Date.now(),
    totals,
    daily: [...dayMap.values()],
    providers: providerList,
    models: modelList,
    agents: agentList,
    notes: [
      "Tokens e custo vêm das respostas gravadas pelo motor; o custo em US$ é o estimado pelo catálogo de preços do modelo (modelos grátis/locais ficam em US$ 0).",
      "Saldo restante só é consultável onde a API do provedor oferece: DeepSeek, OpenRouter e Moonshot. Nos demais (incluindo planos gratuitos), o provedor não expõe o número pela chave.",
      "Modelos gratuitos não consomem crédito; alguns provedores (ex.: OpenRouter :free, Gemini, Groq) têm limite diário de requisições que a API não informa — acompanhe as requisições feitas pelo Harness nas colunas.",
      "Provedores locais (Ollama, FreeLLMAPI, 9Router) rodam na sua máquina: sem saldo, só o status online/fora do ar.",
    ],
  }
}
