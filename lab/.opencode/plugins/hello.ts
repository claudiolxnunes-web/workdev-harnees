import { Plugin } from "@opencode/plugin"
import { Schema } from "effect"

export default Plugin.define({
  id: "lab.hello",
  async setup(ctx) {
    console.log("[lab.hello] plugin loaded at", ctx.location.directory)
    await ctx.tool.transform((tools) => {
      tools.add({
        name: "hello_world",
        options: { codemode: false },
        description: "Return a greeting from the lab plugin",
        input: Schema.Struct({ name: Schema.String }),
        output: Schema.Struct({ text: Schema.String }),
        execute: async ({ name }) => {
          const text = `Hello from the lab plugin, ${name}!`
          return { output: { text }, content: text }
        },
      })
    })
  },
})
