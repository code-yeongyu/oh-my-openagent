import { spawn } from "node:child_process"
import { join } from "node:path"
import { createInterface } from "node:readline"

import type { createComputerPrelude } from "../../omo-computer-prelude/src/index.ts"
import { KERNEL_SOURCE } from "../../omo-computer-prelude/src/index.ts"
import type { createComputerTools } from "../../omo-computer-tool/src/index.ts"

type Receipt = Awaited<ReturnType<ReturnType<typeof createComputerTools>["dispatch"]>>
type Dispatch = (input: unknown) => Promise<Receipt>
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

/** What a cell that stopped tells the model's code. */
const stopped = (call: Promise<unknown>) =>
  call.then(
    () => {
      throw new Error("a stopped cell returned a value")
    },
    (error: unknown) => {
      const { code, stop, step, report, reports, observation } = Object(error)
      return { code, stop, step, report, sent: reports.length, observation }
    },
  )

/** Reads the window and finds elements in it by their label. */
async function refs(window: ReturnType<Computer["window"]>) {
  const tree: string = JSON.parse(JSON.stringify(await window.observe())).value.tree
  return (label: string) => new RegExp(`"${label}" \\[ref=([^\\]]+)`).exec(tree)?.[1] ?? ""
}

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
  async mixed(computer: Computer) {
    const window = computer.window("101")
    const at = await refs(window)
    const effects = []
    for (const send of [
      () => computer.ax.setValue(at("Amount"), "12"),
      () => computer.ax.performAction(at("Save"), "press"),
      () => window.pressKey("Return"),
    ]) {
      const { report } = JSON.parse(JSON.stringify(await send()))
      effects.push([report.effect, report.disposition.delivery, report.evidence])
    }
    return effects
  },
  /** One batch of 14 steps, then each step after it on its own with every error caught. */
  async fourteen(computer: Computer, bad: string) {
    const window = computer.window("101")
    const ref = (await refs(window))("Amount")
    const steps = Array.from({ length: 14 }, (_, index) =>
      index + 1 === Number(bad) ? ({ action: "set_value", ref, value: "9" } as const) : type(`${index + 1}`),
    )
    const outcome: unknown[] = [await stopped(window.batch(steps))]
    for (let step = Number(bad) + 1; step <= 14; step += 1) outcome.push(await failed(window.type(`${step}`)))
    return outcome
  },
  /** The same 14 steps as 14 calls, none of which lets an error end the cell. */
  async fourteenCalls(computer: Computer, bad: string) {
    const window = computer.window("101")
    const ref = (await refs(window))("Amount")
    const outcome = []
    for (let step = 1; step <= 14; step += 1) {
      const call = step === Number(bad) ? computer.ax.setValue(ref, "9") : window.type(`${step}`)
      outcome.push(
        await call.then(
          () => "sent",
          (error: unknown) => Object(error).code,
        ),
      )
    }
    return outcome
  },
  /** Input after an answer that never came, before and after a read of the window. */
  async lost(computer: Computer) {
    const window = computer.window("101")
    const outcome = [await failed(window.batch([type("lost"), type("tail")])), await failed(window.type("again"))]
    await window.observe()
    await window.type("after a look")
    return outcome
  },
  /** A scroll and a drag, as calls and as one batch. */
  async strokes(computer: Computer) {
    const window = computer.window("101")
    await window.screenshot()
    const from = { x: 10, y: 10 }
    const to = { x: 50, y: 60 }
    const receipts = [
      await window.scroll(10, 20, 0, 80),
      await window.drag(from, to, "right"),
      await window.batch([
        { action: "scroll", x: 10, y: 20, dx: -40, dy: 0 },
        { action: "drag", from, to },
      ]),
    ]
    return receipts.map((receipt) => JSON.parse(JSON.stringify(receipt)).reports)
  },
  /** A scroll with no frame, and a drag after it. */
  async unaimed(computer: Computer) {
    const window = computer.window("101")
    return [await failed(window.scroll(10, 20, 0, 80)), await failed(window.drag({ x: 10, y: 10 }, { x: 50, y: 60 }))]
  },
  async scrolled(computer: Computer) {
    const window = computer.window("101")
    await window.screenshot()
    return failed(window.scroll(10, 20, 0, 80))
  },
  /** A drag that does not end well, and input after it. */
  async dragged(computer: Computer) {
    const window = computer.window("101")
    await window.screenshot()
    return [await failed(window.drag({ x: 10, y: 10 }, { x: 50, y: 60 })), await failed(window.type("next"))]
  },
  /** A frame to click in, then a batch that takes two. */
  async pictured(computer: Computer) {
    const window = computer.window("101")
    const shot = await window.screenshot()
    await window.click(200, 150)
    const batch = await window.batch([{ action: "screenshot" }, { ...type("typed"), include_screenshot: true }])
    return JSON.parse(JSON.stringify([shot, batch]))
  },
  async secondDisplay(computer: Computer) {
    return JSON.parse(JSON.stringify(await computer.window("display:2").screenshot())).value
  },
  /** Pictures the host no longer has. */
  async unshown(computer: Computer) {
    const window = computer.window("101")
    const { code } = Object(await failed(window.screenshot()))
    const { reports, pictureFailure } = Object(await window.batch([{ ...type("typed"), include_screenshot: true }]))
    return [code, reports.length, pictureFailure.code]
  },
  /** The old fixed wait: until the window has been quiet for a while, or time is up. */
  async waited(computer: Computer) {
    const window = computer.window("101")
    await window.type("search")
    const { value } = JSON.parse(JSON.stringify(await window.observe({ settle: { quietMs: 300, timeoutMs: 5000 } })))
    return [value.settle, value.generation]
  },
  /** A cell given as its source, as the eval tool runs it. */
  source: async (computer: Computer, source: string): Promise<unknown> =>
    new Function("computer", `return (async () => {${source}\n})()`)(computer),
  /** The old fixed wait: until the window has been quiet for a while, or time is up. */
  async waited(computer: Computer) {
    const window = computer.window("101")
    await window.type("search")
    const { value } = JSON.parse(JSON.stringify(await window.observe({ settle: { quietMs: 300, timeoutMs: 5000 } })))
    return [value.settle, value.generation]
  },
  cancelledInput: async (computer: Computer) => failed(computer.window("101").batch([type("first"), type("second")])),
  cancelledApp: async (computer: Computer) => failed(computer.getApp("Safari")),
}
export type CellName = keyof typeof cells

/** What a cell puts in front of the model. */
type Show = (image: unknown) => void
const nothing: Show = () => {}

async function inJavaScript(name: CellName, dispatch: Dispatch, argument = "", show = nothing): Promise<unknown> {
  const scope: { computer?: Computer; readonly display: Show } = { display: show }
  const tool = { __eval_binding__: ({ input }: { input: unknown }) => dispatch(input) }
  new Function("tool", "globalThis", KERNEL_SOURCE.javascript)(tool, scope)
  if (!scope.computer) throw new Error("The kernel source installed no computer")
  return cells[name](scope.computer, argument)
}

async function inPython(name: CellName, dispatch: Dispatch, argument = "", show = nothing): Promise<unknown> {
  const child = spawn("python3", ["-B", join(import.meta.dirname, "fixtures/cell.py"), name, argument], {
    stdio: ["pipe", "pipe", "inherit"],
  })
  child.stdin.write(`${JSON.stringify(KERNEL_SOURCE.python)}\n`)
  for await (const line of createInterface({ input: child.stdout })) {
    const message = JSON.parse(line)
    if ("outcome" in message) return message.outcome
    if ("shown" in message) {
      show(message.shown)
      continue
    }
    child.stdin.write(`${JSON.stringify(await dispatch(message.input))}\n`)
  }
  throw new Error("The Python cell ended without an outcome")
}

export const kernels = [
  ["JavaScript", inJavaScript],
  ["Python", inPython],
] as const
