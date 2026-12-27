// Fase 0: validação end-to-end com Ollama local (plugin tool + skill).
import { OpenCode } from "../engine/packages/client/src/promise/index.ts"

const baseUrl = process.env.OPENCODE_URL ?? "http://127.0.0.1:4096"
const password = process.env.OPENCODE_PASSWORD ?? "devpass"
const directory = process.env.OPENCODE_DIR ?? new URL("../lab", import.meta.url).pathname
const auth = "Basic " + Buffer.from(`opencode:${password}`).toString("base64")
const client = OpenCode.make({ baseUrl, headers: { Authorization: auth } })
const location = { directory }

const controller = new AbortController()
const seenEvents = new Set<string>()
const subscriber = (async () => {
  try {
    for await (const event of client.event.subscribe(undefined, { signal: controller.signal })) {
      const e = event as { type?: string }
      if (e?.type) seenEvents.add(e.type)
    }
  } catch {}
})()

const modelId = process.env.OLLAMA_MODEL ?? "qwen3:1.7b"
const promptText = process.env.PROMPT ?? 'Use the hello_world tool with name "Claudio". When it returns, reply with ONLY the tool output text.'
const session = await client.session.create({
  title: "phase0-tool-loop",
  model: { providerID: "ollama", id: modelId },
  location,
})
console.log("session:", session.id)

const contextRes = await fetch(`${baseUrl}/api/session/${session.id}/context`, {
  headers: { Authorization: auth },
})
const contextBody = await contextRes.text()
console.log("context has hello_world:", contextBody.includes("hello_world"), "| has lab-greeting:", contextBody.includes("lab-greeting"))

await client.session.prompt({
  sessionID: session.id,
  text: promptText,
})
console.log("prompt queued")

const replied = new Set<string>()
let idle: any
let assistant: any
for (let i = 0; i < 180; i++) {
  const perms = await client.permission.list({ sessionID: session.id })
  for (const p of (perms as any).data ?? []) {
    console.log("permission request:", p.id, p.action, p.resources)
    if (!replied.has(p.id)) {
      replied.add(p.id)
      await client.permission.reply({ sessionID: session.id, requestID: p.id, decision: "once" })
      console.log("permission replied: once")
    }
  }
  const page = await client.message.list({ sessionID: session.id, limit: 30, order: "desc" })
  const data = (page as any).data ?? []
  assistant = data.find((m: any) => m.type === "assistant" && (m.finish || (m.content && m.content.length)))
  idle = data.find((m: any) => m.type === "idle")
  if (assistant && idle) break
  await new Promise((r) => setTimeout(r, 1000))
}

controller.abort()
await Promise.race([subscriber, new Promise((r) => setTimeout(r, 1000))])

console.log("assistant finish:", assistant?.finish)
console.log("assistant error:", assistant?.error?.type, "-", assistant?.error?.message)
console.log("assistant content:", JSON.stringify(assistant?.content)?.slice(0, 1400))
const toolsCalled = ((assistant?.content ?? []) as any[]).filter((c: any) => c.type === "tool").map((c: any) => c.name)
console.log("tools in assistant message:", toolsCalled)
console.log("idle outcome:", idle?.outcome)
console.log("events seen:", [...seenEvents].sort().join(", "))
process.exit(0)
