import { createComputerPrelude } from "./functions.ts"

type Send = Parameters<typeof createComputerPrelude>[0]

/** The kernel's own proxy to the host. Only the binding call is used, so no tool has to exist. */
declare const tool: {
  __eval_binding__(call: { readonly name: "computer"; readonly input: Parameters<Send>[0] }): ReturnType<Send>
}

Object.assign(globalThis, {
  computer: createComputerPrelude(
    (input) => tool.__eval_binding__({ name: "computer", input }),
    (image) => Reflect.get(globalThis, "display")(image),
  ),
})
