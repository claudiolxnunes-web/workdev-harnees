// Fase 0: validação do SDK @opencode/client contra um opencode serve local.
// Rodar: bun --tsconfig-override=../engine/packages/cli/tsconfig.json sdk-smoke.ts
import { OpenCode } from "../engine/packages/client/src/promise/index.ts"

const baseUrl = process.env.OPENCODE_URL ?? "http://127.0.0.1:4096"
const password = process.env.OPENCODE_PASSWORD ?? "devpass"
const directory = process.env.OPENCODE_DIR ?? new URL("../lab", import.meta.url).pathname
const auth = "Basic " + Buffer.from(`opencode:${password}`).toString("base64")

const client = OpenCode.make({ baseUrl, headers: { Authorization: auth } })
const location = { directory }

const plugins = await client.plugin.list({ location })
const localPlugins = plugins.data.filter((p) => p.source.type === "local")
console.log("local plugins:", localPlugins.map((p) => `${p.id}:${p.state?.status}`))

const skills = await client.skill.list({ location })
console.log("lab-greeting skill:", skills.data.some((s) => s.id === "lab-greeting"))

const models = await client.model.list({ location })
console.log("models:", models.data.length, models.data.slice(0, 3).map((m) => `${m.providerID}/${m.id}`))

const controller = new AbortController()
const seenEvents = new Set<string>()
const subscriber = (async () => {
  try {
    for await (const event of client.event.subscribe(undefined, { signal: controller.signal })) {
      const e = event as { type?: string }
      if (e?.type) seenEvents.add(e.type)
    }
  } catch {
    // abort ao final
  }
})()

const session = await client.session.create({
  title: "phase0-sdk-smoke",
  model: { providerID: "opencode", id: "deepseek-v4.1-flash-free" },
  location,
})
console.log("session:", session.id)

const inbox = await client.session.prompt({
  sessionID: session.id,
  text: 'Call the hello_world tool with name "Claudio" and then reply with the tool output only.',
})
console.log("prompt queued:", inbox.id)

let assistant: any
let idle: any
for (let i = 0; i < 45; i++) {
  const page = await client.message.list({ sessionID: session.id, limit: 20, order: "desc" })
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
console.log("assistant content:", JSON.stringify(assistant?.content)?.slice(0, 400))
console.log("idle outcome:", idle?.outcome)
console.log("events seen:", [...seenEvents].sort())

process.exit(0)
