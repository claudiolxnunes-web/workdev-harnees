import { useCallback, useEffect, useMemo, useState } from "react"
import {
  preview,
  type UsageBalance,
  type UsageBucket,
  type UsageProvider,
  type UsageReport,
} from "./api"

const moneyFmts = new Map<string, Intl.NumberFormat>()
function money(currency: string | undefined, value: number | undefined) {
  const cur = (currency || "USD").toUpperCase()
  let fmt = moneyFmts.get(cur)
  if (!fmt) {
    try {
      fmt = new Intl.NumberFormat("pt-BR", { style: "currency", currency: cur })
    } catch {
      fmt = new Intl.NumberFormat("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    }
    moneyFmts.set(cur, fmt)
  }
  return fmt.format(value ?? 0)
}

const compactFmt = new Intl.NumberFormat("pt-BR", { notation: "compact", maximumFractionDigits: 1 })
function compact(n: number) {
  return compactFmt.format(n)
}

function when(ms: number | null) {
  if (!ms) return "—"
  const d = new Date(ms)
  const p = (n: number) => String(n).padStart(2, "0")
  return `${p(d.getDate())}/${p(d.getMonth() + 1)} ${p(d.getHours())}:${p(d.getMinutes())}`
}

function bucketLine(b: UsageBucket) {
  return `${b.requests} req · ${compact(b.tokens.total)} tokens`
}

function providerOfModel(model: string | null) {
  if (!model) return null
  const i = model.indexOf("/")
  return i > 0 ? model.slice(0, i) : model
}

function BalanceBlock({ p }: { p: UsageProvider }) {
  const b: UsageBalance = p.balance
  let tone: "good" | "warn" | "bad" | "muted" = "muted"
  let title = "Sem saldo consultável pela API"
  if (b.kind === "balance" || b.kind === "credits") {
    tone = b.available === false ? "warn" : "good"
    const label = b.kind === "credits" ? "Créditos restantes" : "Saldo disponível"
    title = `${label}: ${money(b.currency, b.remaining)}`
    if (b.kind === "credits" && b.total !== undefined) {
      title += ` de ${money(b.currency, b.total)}`
    }
  } else if (b.kind === "local") {
    tone = b.online ? "good" : "warn"
    title = b.online ? "Serviço local online" : "Serviço local fora do ar"
  } else if (b.kind === "error") {
    tone = "bad"
    title = "Não foi possível consultar o saldo"
  }
  return (
    <div className="usage-balance">
      <span className={`usage-balance-badge ${tone}`}>{title}</span>
      {b.details.length > 0 && (
        <div className="usage-balance-details">
          {b.details.map((d) => (
            <span key={d.label}>
              <span className="usage-muted">{d.label}:</span> {d.value}
            </span>
          ))}
        </div>
      )}
      {b.note && <div className="usage-note-line">{b.note}</div>}
    </div>
  )
}

export function UsagePane() {
  const [report, setReport] = useState<UsageReport | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async (refresh = false) => {
    setLoading(true)
    setError(null)
    try {
      setReport(await preview.usage(refresh))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
    const id = setInterval(() => {
      if (document.visibilityState === "visible") void load()
    }, 30_000)
    return () => clearInterval(id)
  }, [load])

  const balanceTotal = useMemo(() => {
    if (!report) return { value: 0, parts: [] as string[] }
    let sum = 0
    const parts: string[] = []
    for (const p of report.providers) {
      const b = p.balance
      if (
        (b.kind === "balance" || b.kind === "credits") &&
        typeof b.remaining === "number" &&
        b.available !== false
      ) {
        sum += b.remaining
        parts.push(`${p.name} ${money(b.currency, b.remaining)}`)
      }
    }
    return { value: sum, parts }
  }, [report])

  const freeChips = useMemo(
    () => (report ? report.providers.filter((p) => p.freeModels > 0) : []),
    [report],
  )

  const maxCost = useMemo(() => {
    if (!report) return 0.0001
    return Math.max(0.0001, ...report.daily.map((d) => d.cost))
  }, [report])

  const providerModel = useCallback(
    (model: string | null) => {
      const pid = providerOfModel(model)
      if (!pid || !report) return null
      return report.providers.find((p) => p.providerID === pid) ?? null
    },
    [report],
  )

  return (
    <div className="caps-pane usage-pane">
      <div className="usage-toolbar">
        <span className="usage-muted">
          {report ? `Atualizado em ${when(report.generatedAt)} · atualiza a cada 30s` : "Monitor de uso e créditos"}
        </span>
        <button className="btn small" onClick={() => void load(true)} disabled={loading}>
          {loading ? "Atualizando…" : "Atualizar"}
        </button>
      </div>

      {error && <div className="preview-error">Erro ao carregar o monitor: {error}</div>}
      {!report && loading && <div className="hint">Carregando uso e saldos…</div>}

      {report && (
        <>
          <div className="usage-cards">
            {(
              [
                ["Hoje", report.totals.today],
                ["7 dias", report.totals.week],
                ["30 dias", report.totals.month],
                ["Total", report.totals.all],
              ] as const
            ).map(([label, b]) => (
              <div key={label} className="usage-card">
                <div className="usage-card-label">{label}</div>
                <div className="usage-card-value">{money("USD", b.cost)}</div>
                <div className="usage-card-sub">{bucketLine(b)}</div>
              </div>
            ))}
          </div>

          <div className="usage-balance-banner">
            <div>
              <div className="usage-card-label">Saldo consultável restante</div>
              <div className="usage-big">{money("USD", balanceTotal.value)}</div>
              <div className="usage-card-sub">
                {balanceTotal.parts.length > 0
                  ? balanceTotal.parts.join(" · ")
                  : "Nenhum provedor com saldo consultável (veja a lista abaixo)"}
              </div>
            </div>
            {freeChips.length > 0 && (
              <div className="usage-free-chips">
                {freeChips.map((p) => (
                  <span key={p.providerID} className="usage-tag free">
                    {p.name}: {p.freeModels} grátis
                  </span>
                ))}
              </div>
            )}
          </div>

          <div className="caps-section">
            <h3>Gasto por dia (14 dias, US$)</h3>
            <div className="usage-chart">
              {report.daily.map((d, i) => (
                <div
                  key={d.date}
                  className="usage-bar-wrap"
                  title={`${d.date}: ${money("USD", d.cost)} · ${d.requests} req · ${compact(d.tokens)} tokens`}
                >
                  <div className="usage-bar-area">
                    <div
                      className="usage-bar"
                      style={{ height: `${Math.max(2, (d.cost / maxCost) * 100)}%` }}
                    />
                  </div>
                  <div className="usage-bar-label">
                    {i % 2 === 0 || i === report.daily.length - 1 ? `${d.date.slice(8, 10)}/${d.date.slice(5, 7)}` : ""}
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="caps-section">
            <h3>Provedores: saldo e uso</h3>
            <div className="usage-providers">
              {report.providers.map((p) => (
                <div key={p.providerID} className="usage-provider">
                  <div className="usage-provider-top">
                    <div className="usage-provider-name">
                      <strong>{p.name}</strong> <span className="usage-id">{p.providerID}</span>
                    </div>
                    <div className="usage-provider-tags">
                      {p.local ? (
                        <span className="usage-tag">local</span>
                      ) : p.connected ? (
                        <span className="usage-tag ok">chave ativa</span>
                      ) : (
                        <span className="usage-tag warn">sem chave</span>
                      )}
                      {p.freeModels > 0 && (
                        <span className="usage-tag free">
                          {p.freeModels} grátis de {p.totalModels}
                        </span>
                      )}
                    </div>
                  </div>
                  <BalanceBlock p={p} />
                  <div className="usage-provider-usage">
                    <span>
                      <b>Tokens</b> hoje {compact(p.today.tokens.total)} · 30 dias {compact(p.month.tokens.total)} · total{" "}
                      {compact(p.all.tokens.total)}
                    </span>
                    <span>
                      <b>Custo</b> hoje {money("USD", p.today.cost)} · 30 dias {money("USD", p.month.cost)} · total{" "}
                      {money("USD", p.all.cost)}
                    </span>
                    <span className="usage-muted">
                      {p.today.requests} req hoje · {p.all.requests} req no total
                    </span>
                    {p.all.tokens.cacheRead > 0 && (
                      <span
                        className="usage-muted"
                        title={`entrada ${compact(p.all.tokens.input)} · saída ${compact(p.all.tokens.output)} · raciocínio ${compact(p.all.tokens.reasoning)} · cache lido ${compact(p.all.tokens.cacheRead)} · cache escrito ${compact(p.all.tokens.cacheWrite)}`}
                      >
                        cache lido {compact(p.all.tokens.cacheRead)}
                      </span>
                    )}
                    {p.lastUsed && <span className="usage-muted">último uso {when(p.lastUsed)}</span>}
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="caps-section">
            <h3>Modelos mais usados (30 dias)</h3>
            {report.models.length === 0 ? (
              <p className="caps-hint">Ainda não há respostas de modelo registradas no banco do motor.</p>
            ) : (
              <table className="usage-table">
                <thead>
                  <tr>
                    <th>Modelo</th>
                    <th>Hoje</th>
                    <th>30 dias</th>
                    <th>Total</th>
                    <th>Tokens hoje</th>
                    <th>Tokens 30d</th>
                  </tr>
                </thead>
                <tbody>
                  {report.models.map((m) => (
                    <tr key={`${m.providerID}/${m.modelID}`}>
                      <td>
                        <code>
                          {m.providerID}/{m.modelID}
                        </code>
                        {m.free && <span className="usage-tag free">grátis</span>}
                        {m.name && <div className="usage-table-name">{m.name}</div>}
                      </td>
                      <td>{money("USD", m.today.cost)}</td>
                      <td>
                        {money("USD", m.month.cost)}
                        <div className="usage-table-name">{m.month.requests} req</div>
                      </td>
                      <td>{money("USD", m.all.cost)}</td>
                      <td>{compact(m.today.tokens.total)}</td>
                      <td>{compact(m.month.tokens.total)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          <div className="caps-section">
            <h3>Agentes e modelos configurados</h3>
            <table className="usage-table">
              <thead>
                <tr>
                  <th>Agente</th>
                  <th>Modelo</th>
                  <th>Hoje</th>
                  <th>30 dias</th>
                  <th>Total</th>
                  <th>Tokens hoje</th>
                  <th>Tokens 30d</th>
                </tr>
              </thead>
              <tbody>
                {report.agents.map((a) => {
                  const p = providerModel(a.model)
                  return (
                    <tr key={a.agent}>
                      <td>
                        <strong>{a.label}</strong>
                        <div className="usage-table-name">{a.agent}</div>
                      </td>
                      <td>
                        {a.model ? <code>{a.model}</code> : <span className="usage-muted">padrão do motor</span>}
                        {a.fallbacks.length > 0 && (
                          <div className="usage-table-name">
                            fallback: {a.fallbacks.join(", ")}
                          </div>
                        )}
                        {p && (p.balance.kind === "error" || (p.balance.kind === "balance" && p.balance.available === false)) && (
                          <div className="usage-note-line usage-note-bad">
                            {p.name}: saldo não confirmado
                          </div>
                        )}
                      </td>
                      <td>{money("USD", a.today.cost)}</td>
                      <td>{money("USD", a.month.cost)}</td>
                      <td>{money("USD", a.all.cost)}</td>
                      <td>{compact(a.today.tokens.total)}</td>
                      <td>{compact(a.month.tokens.total)}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>

          <div className="caps-section">
            <h3>Observações</h3>
            {report.notes.map((n, i) => (
              <p key={i} className="caps-hint">
                • {n}
              </p>
            ))}
          </div>
        </>
      )}
    </div>
  )
}
