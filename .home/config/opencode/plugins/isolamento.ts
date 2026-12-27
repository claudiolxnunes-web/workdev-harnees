/**
 * WorkDev Harness · isolamento dos processos.
 *
 * Todo shell executado pelo motor passa pelo launcher `landlock-run`
 * (sandbox/landlock-run.c, compilado pelo start.sh em .home/bin):
 *   - escrita apenas dentro do projeto aberto;
 *   - leitura/execução do sistema, sem $HOME real, sem .home, sem ~/.ssh;
 *   - ambiente reconstruído do zero (sem tokens/senhas/chaves).
 *
 * Se o launcher não existir, o shell é recusado em vez de rodar sem isolamento.
 */
import { Plugin } from "@opencode/plugin"
import { existsSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

function launcher(): string | undefined {
  const fromEnv = process.env.WORKDEV_SANDBOX_BIN
  if (fromEnv && existsSync(fromEnv)) return fromEnv
  // .home/config/opencode/plugins/ -> <harness>/.home/bin/landlock-run
  const here = dirname(fileURLToPath(import.meta.url))
  const local = resolve(here, "../../../..", ".home/bin/landlock-run")
  return existsSync(local) ? local : undefined
}

export default Plugin.define({
  id: "workdev.isolamento",
  async setup(ctx) {
    await ctx.shell.hook("create.before", async (inv) => {
      const bin = launcher()
      if (!bin) throw new Error("Isolamento indisponível: .home/bin/landlock-run não encontrado. Rode ./start.sh.")
      inv.env.WORKDEV_SANDBOX_ROOT = ctx.location.directory
      inv.env.WORKDEV_SANDBOX_SHELL = inv.shell
      inv.shell = bin
    })
  },
})
