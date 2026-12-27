import { fileURLToPath } from "node:url"
import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"

const password = process.env.OPENCODE_PASSWORD ?? "devpass"
const auth = "Basic " + Buffer.from(`opencode:${password}`).toString("base64")
const workspace = process.env.OPENCODE_WORKSPACE ?? fileURLToPath(new URL("../playground", import.meta.url))
const previewToken = process.env.PREVIEW_TOKEN ?? ""
const APP_ORIGINS = new Set(["http://127.0.0.1:5273", "http://localhost:5273"])

function isGuarded(url: string) {
  return url.startsWith("/api") || url.startsWith("/preview")
}

function reject(res: import("node:http").ServerResponse, message: string) {
  res.statusCode = 403
  res.setHeader("content-type", "application/json")
  res.setHeader("cache-control", "no-store")
  res.end(JSON.stringify({ error: message }))
}

// O app e a engine só atendem o próprio app. Um script de preview (outra origem)
// não consegue chamar /api, /preview nem aprovar permissão por aqui.
function originGuard() {
  return {
    name: "workdev-origin-guard",
    configureServer(server: import("vite").ViteDevServer) {
      server.middlewares.use((req, res, next) => {
        if (!isGuarded(req.url || "")) return next()
        const origin = req.headers.origin
        if (origin && !APP_ORIGINS.has(origin)) return reject(res, "Origin não permitida.")
        if (req.headers["sec-fetch-site"] === "cross-site") return reject(res, "Requisição cross-site bloqueada.")
        const method = (req.method || "GET").toUpperCase()
        if (method !== "GET" && method !== "HEAD" && !origin) {
          return reject(res, "Origin obrigatória para esta operação.")
        }
        next()
      })
    },
  }
}

export default defineConfig({
  plugins: [react(), originGuard()],
  define: {
    __WORKSPACE__: JSON.stringify(workspace),
  },
  server: {
    host: "127.0.0.1",
    port: 5273,
    strictPort: true,
    cors: false,
    proxy: {
      "/api": {
        target: process.env.OPENCODE_URL ?? "http://127.0.0.1:4096",
        changeOrigin: true,
        configure(proxy) {
          proxy.on("proxyReq", (proxyReq) => {
            proxyReq.setHeader("Authorization", auth)
          })
        },
      },
      "/preview": {
        target: process.env.PREVIEW_URL ?? "http://127.0.0.1:8790",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/preview/, ""),
        configure(proxy) {
          proxy.on("proxyReq", (proxyReq) => {
            // O token fica só no servidor do app; o navegador nunca o vê.
            proxyReq.setHeader("x-workdev-token", previewToken)
          })
        },
      },
    },
  },
})
