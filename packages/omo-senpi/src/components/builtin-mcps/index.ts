import type { ComponentContext, OmoSenpiComponent, SenpiExtensionAPI } from "../../extension/types"
import type { BuiltinMcpsComponentOptions } from "./component"

export type { BuiltinMcpsComponentOptions } from "./component"

// The component and its seed-catalog loader ship as the `#omo-builtin-mcps-runtime` sidecar so omo.js stays under its
// bundle budget; compose awaits register, so the declarations are in place before startup work runs.
export function createBuiltinMcpsComponent(options: BuiltinMcpsComponentOptions = {}): OmoSenpiComponent {
  let inner: Promise<OmoSenpiComponent> | undefined
  return {
    name: "builtin-mcps",
    async register(pi: SenpiExtensionAPI, ctx: ComponentContext): Promise<void> {
      inner ??= import("#omo-builtin-mcps-runtime").then((runtime) => runtime.createBuiltinMcpsComponent(options))
      await (await inner).register(pi, ctx)
    },
  }
}
