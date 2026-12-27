import { fileURLToPath } from "node:url"
import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"

const password = process.env.OPENCODE_PASSWORD ?? "devpass"
const auth = "Basic " + Buffer.from(`opencode:${password}`).toString("base64")
const workspace = process.env.OPENCODE_WORKSPACE ?? fileURLToPath(new URL("../playground", import.meta.url))

export default defineConfig({
  plugins: [react()],
  define: {
    __WORKSPACE__: JSON.stringify(workspace),
  },
  server: {
    host: "127.0.0.1",
    port: 5273,
    strictPort: true,
    proxy: {
      "/api": {
        target: process.env.OPENCODE_URL ?? "http://127.0.0.1:4096",
        changeOrigin: false,
        configure(proxy) {
          proxy.on("proxyReq", (proxyReq) => {
            proxyReq.setHeader("Authorization", auth)
          })
        },
      },
      "/preview": {
        target: process.env.PREVIEW_URL ?? "http://127.0.0.1:8790",
        rewrite: (path) => path.replace(/^\/preview/, ""),
      },
    },
  },
})
