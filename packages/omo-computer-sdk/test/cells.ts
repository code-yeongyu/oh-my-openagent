import { spawn } from "node:child_process"
import { join } from "node:path"
import { createInterface } from "node:readline"

import type { createComputerPrelude } from "../../omo-computer-prelude/src/index.ts"
import { KERNEL_SOURCE } from "../../omo-computer-prelude/src/index.ts"
import type { createComputerTools } from "../../omo-computer-tool/src/index.ts"

type Dispatch = (input: unknown) => ReturnType<ReturnType<typeof createComputerTools>["dispatch"]>
type Computer = ReturnType<typeof createComputerPrelude>

/** What the model's code can read from a failed call. Lists are sorted by neither side. */
function failure(error: unknown) {
  const { code, reason, step, reports, auditIds, disposition, observation, candidates } = Object(error)
  return { code, reason, step, reports, auditIds, disposition, observation, candidates }
}

const failed = (call: Promise<unknown>) =>
  call.then(() => {
    throw new Error("a refused call returned a value")
  }, failure)

const click = { action: "click", x: 10, y: 10 } as const
const type = (text: string) => ({ action: "type", text }) as const

/** Each cell is written twice, here and in fixtures/cell.py, and has to come out the same. */
const cells = {
  async stopped(computer: Computer) {
    const window = computer.window("101")
    const outcome = [
      await failed(window.batch([type("one"), click, type("three"), click])),
      await failed(window.type("three")),
    ]
    await window.observe()
    await window.type("four")
    return outcome
  },
  async app(computer: Computer) {
    const app = await computer.getApp("Safari")
    const again = await computer.getApp("Safari")
    await app.type("typed")
    const { receipt: _receipt, ...fields } = app
    return [JSON.parse(JSON.stringify(fields)), again.id === app.id, await failed(computer.getApp("Kiosk"))]
  },
  async choice(computer: Computer) {
    const refused = await failed(computer.getApp("Safari"))
    const app = await computer.getApp("Safari", { window: "102" })
    return [refused, JSON.parse(JSON.stringify(app)).window.id]
  },
  async observed(computer: Computer) {
    const window = computer.window("101")
    const read = async (options?: Parameters<typeof window.observe>[0]) =>
      JSON.parse(JSON.stringify(await window.observe(options))).value
    const { generation } = await read({ settle: { quietMs: 50, timeoutMs: 700 } })
    return [await read({ since: generation }), await read({ query: "Italic" })]
  },
  cancelledInput: async (computer: Computer) => failed(computer.window("101").batch([type("first"), type("second")])),
  cancelledApp: async (computer: Computer) => failed(computer.getApp("Safari")),
}
export type CellName = keyof typeof cells

async function inJavaScript(name: CellName, dispatch: Dispatch): Promise<unknown> {
  const scope: { computer?: Computer } = {}
  const tool = { __eval_binding__: ({ input }: { input: unknown }) => dispatch(input) }
  new Function("tool", "globalThis", KERNEL_SOURCE.javascript)(tool, scope)
  if (!scope.computer) throw new Error("The kernel source installed no computer")
  return cells[name](scope.computer)
}

async function inPython(name: CellName, dispatch: Dispatch): Promise<unknown> {
  const child = spawn("python3", ["-B", join(import.meta.dirname, "fixtures/cell.py"), name], {
    stdio: ["pipe", "pipe", "inherit"],
  })
  child.stdin.write(`${JSON.stringify(KERNEL_SOURCE.python)}\n`)
  for await (const line of createInterface({ input: child.stdout })) {
    const message = JSON.parse(line)
    if ("outcome" in message) return message.outcome
    child.stdin.write(`${JSON.stringify(await dispatch(message.input))}\n`)
  }
  throw new Error("The Python cell ended without an outcome")
}

export const kernels = [
  ["JavaScript", inJavaScript],
  ["Python", inPython],
] as const
