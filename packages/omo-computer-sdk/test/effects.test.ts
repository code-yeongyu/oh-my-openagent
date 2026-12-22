import type { ActionReport } from "@oh-my-opencode/omo-computer-protocol"
import { afterEach, beforeAll, expect, test } from "vitest"

import { createComputerTools } from "../../omo-computer-tool/src/index.ts"
import { type ComputerEngine, createComputerSdk, EngineTransportError, InputLatch } from "../src/index.ts"
import { type CellName, kernels } from "./cells.ts"
import { buildEngine, realEngine } from "./real-engine.ts"

let binary = ""
beforeAll(() => {
  binary = buildEngine()
}, 600_000)

type Options = Parameters<typeof realEngine>[1]
type Subject = Awaited<ReturnType<typeof realEngine>>
const open: Subject[] = []
afterEach(async () => {
  for (const subject of open.splice(0)) await subject.dispose()
})

async function start(options?: Options) {
  const subject = await realEngine(binary, options)
  open.push(subject)
  return subject
}

/** A form in a browser window: an address field with the focus, an amount, a button and a page. */
const form = (amount: object, onReturn: readonly object[] = []) => ({
  ax: {
    "101": {
      role: "window",
      title: "Shop",
      on_return: onReturn,
      children: [
        { role: "textfield", title: "Smart search", value: "shop.example", focused: true },
        { role: "webarea", title: "Old page" },
        { role: "textfield", title: "Amount", value: "1", ...amount },
        { role: "button", title: "Save", actions: ["press"] },
      ],
    },
  },
})

/** Runs the same cell in both kernels, each on its own engine, and expects one outcome. */
async function both(cell: CellName, options: Options, argument?: string) {
  const outcomes: { readonly outcome: unknown; readonly delivered: string[] }[] = []
  for (const [language, run] of kernels) {
    const subject = await start(options)
    const { dispatch } = createComputerTools(subject.engine)
    const outcome = await run(cell, (input) => dispatch(language, input), argument)
    const ids = await subject.audited()
    const text = ids.reduce((all, id, index) => all.replaceAll(id, `audit-${index}`), JSON.stringify(outcome))
    outcomes.push({ outcome: JSON.parse(text), delivered: await subject.delivered() })
  }
  const [javascript, python] = outcomes
  if (!javascript) throw new Error("No kernel ran")
  expect(python).toEqual(javascript)
  return javascript
}

const typed = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => `text ${from + index}`)
const set = 'ax_set node="Amount" value="9"'

test("a value, an action and a key are three calls, each with what was proven about it", async () => {
  const { outcome, delivered } = await both("mixed", {
    extra: form({}, [{ title: "New page", after_ms: 1500, event: "AXTitleChanged" }]),
  })
  expect(outcome).toMatchObject([
    ["confirmed", "delivered_verified", [{ kind: "value_readback", intended: "12", value: "12", baseline: "1" }]],
    ["unverifiable", "delivered_unverified", []],
    ["observed", "delivered_unverified", [{ value: "Shop | New page", baseline: "Shop | Old page" }]],
  ])
  expect(delivered).toEqual(['ax_set node="Amount" value="12"', 'ax_act node="Save" action="press"', "key enter"])
})

test.each([1, 2, 14])("14 steps whose step %i does not hold send nothing after it", async (bad) => {
  const { outcome, delivered } = await both("fourteen", { extra: form({ on_set: "keeps" }) }, String(bad))
  expect(outcome).toMatchObject([
    {
      code: "COMPUTER_CELL_STOPPED",
      stop: { step: bad, effect: "observed" },
      step: bad,
      sent: bad,
      report: { evidence: [{ intended: "9", value: "1" }] },
      observation: { generation: 2 },
    },
    ...Array.from({ length: 14 - bad }, () => ({
      code: "ControlRequired",
      reason: "needs_observe",
    })),
  ])
  expect(outcome).toHaveLength(15 - bad)
  expect(delivered).toEqual([...typed(1, bad), set])
})

test.each([1, 2, 14])(
  "14 calls whose call %i does not hold send nothing after it, though each error is caught",
  async (bad) => {
    const { outcome, delivered } = await both("fourteenCalls", { extra: form({ on_set: "hides" }) }, String(bad))
    expect(outcome).toEqual([
      ...Array.from({ length: bad - 1 }, () => "sent"),
      "COMPUTER_CELL_STOPPED",
      ...Array.from({ length: 14 - bad }, () => "ControlRequired"),
    ])
    expect(delivered).toEqual([...typed(1, bad), set])
  },
)

test.each([1, 2, 14])("14 steps whose step %i the element refuses never send it either", async (bad) => {
  const { dispatch, subject } = await tools({ extra: form({ value: undefined }) })
  const observed = JSON.stringify(
    await dispatch("read", { action: "call", chain: [{ method: "observe", args: ["101"] }] }),
  )
  const ref = /Amount[^[]*\[ref=([^\]]+)/.exec(observed)?.[1]
  const actions = Array.from({ length: 14 }, (_, index) =>
    index + 1 === bad ? { action: "set_value", ref, value: "9" } : { action: "type", text: String(index + 1) },
  )
  expect(await dispatch("cell", { action: "batch", target: "101", actions })).toMatchObject({
    step: bad,
    observation: { generation: 2 },
    failure: { code: "AxUnsupported", reason: "perform_unsupported" },
  })
  expect(await subject.delivered()).toEqual(typed(1, bad))
})

async function tools(options: Options) {
  const subject = await start(options)
  return { subject, dispatch: createComputerTools(subject.engine).dispatch }
}

/** A session whose engine is replaced when it is gone, as the host does it. */
function replacing(first: Subject, signal: AbortSignal) {
  const latch = new InputLatch()
  let current = { subject: first, tools: createComputerTools(first.engine, { latch }) }
  let gone = false
  void first.engine.exited.then(() => {
    gone = true
  })
  return {
    async dispatch(input: unknown) {
      if (gone && current.subject === first) {
        const subject = await start()
        current = { subject, tools: createComputerTools(subject.engine, { latch }) }
      }
      const answer = await current.tools.dispatch("cell", input, current.subject === first ? signal : undefined)
      // The next call comes once the process that lost the answer is gone.
      if (current.subject === first && "failure" in answer) await first.engine.exited
      return answer
    },
    delivered: async () => [
      ...(await first.delivered()),
      ...(current.subject === first ? [] : await current.subject.delivered()),
    ],
  }
}

test.each(
  kernels.flatMap(([language, run]) => [
    { language, run, fault: "die", ends: undefined, code: "COMPUTER_ENGINE_EXITED" } as const,
    { language, run, fault: "mute", ends: "cancel", code: "COMPUTER_CANCELLED" } as const,
    { language, run, fault: "mute", ends: "timeout", code: "COMPUTER_CANCELLED" } as const,
  ]),
)("$language: an answer lost to $fault and $ends is never sent again", async ({ run, fault, ends, code }) => {
  const subject = await start({ loses: { text: '"lost"', fault }, cancelGraceMs: 50 })
  const controller = new AbortController()
  const session = replacing(subject, controller.signal)
  if (ends !== undefined) {
    // The desktop has the input and the caller will never hear of it.
    void subject.lost.then(() =>
      controller.abort(ends === "timeout" ? new DOMException("", "TimeoutError") : undefined),
    )
  }
  const outcome = await run("lost", session.dispatch)
  expect(outcome).toMatchObject([
    {
      code,
      step: 1,
      reports: [],
      disposition: { delivery: "delivery_uncertain", retry: "unsafe" },
    },
    { code: "ControlRequired", reason: "needs_observe", step: 1, reports: [] },
  ])
  expect(await session.delivered()).toEqual(["text lost", "text after a look"])
})

const unknown: ActionReport = {
  auditIds: ["a"],
  disposition: { delivery: "unknown", retry: "unknown" },
  effect: "unverifiable",
  evidence: [],
  observation: { untrustedText: true },
  route: "background_window",
}
const plain: ActionReport = {
  ...unknown,
  disposition: { delivery: "delivered_unverified", retry: "unsafe" },
}
const press = (target: string) => ({ method: "press", params: { target, chord: "Return" } }) as const
const observe = (target: string) => ({ method: "observe", params: { target } }) as const
const getApp = { method: "apps.get", params: { name: "Notes" } } as const

/** Answers reads of any window and gives `reply` to the first input, then a plain report to every other. */
function answering(reply: () => ActionReport, latch?: InputLatch) {
  const sent: string[] = []
  const observation = { generation: 1, tree: "- button [ref=s1:e1]", cuts: [] }
  const window = { id: "101", app: "Notes", appKey: "notes" }
  const engine: ComputerEngine = {
    backend: "fake",
    async request({ method }) {
      if (method === "observe") return JSON.parse(JSON.stringify(observation))
      if (method === "apps.get") return JSON.parse(JSON.stringify({ id: "app:1", window, reused: false, observation }))
      if (method === "apps.release") return null
      sent.push(method)
      return sent.length === 1 ? reply() : plain
    },
  }
  return { sdk: createComputerSdk(engine, latch === undefined ? {} : { latch }), sent }
}

test.each([
  { report: unknown, observation: null },
  { report: { ...unknown, cellStop: { generation: 7 } }, observation: { generation: 7 } },
])("an unknown result stops the chain with whatever read came with it", async ({ report, observation }) => {
  const { sdk, sent } = answering(() => report)
  await expect(sdk.chain("k", [press("101"), press("101")])).rejects.toMatchObject({
    code: "COMPUTER_CELL_STOPPED",
    step: 1,
    observation,
  })
  expect(sent).toEqual(["press"])
})

test.each([
  { name: "its window", read: observe("101"), opens: true },
  { name: "its app again", read: getApp, opens: true },
  { name: "its app's handle", read: observe("app:1"), opens: true },
  { name: "another window", read: observe("102"), opens: false },
])("after a lost answer, a read of $name lets input through: $opens", async ({ read, opens }) => {
  const { sdk, sent } = answering(() => {
    throw new EngineTransportError("COMPUTER_ENGINE_EXITED", "gone", {
      delivery: "delivery_uncertain",
      retry: "unsafe",
    })
  })
  await sdk.chain("app", [getApp])
  await expect(sdk.chain("lost", [press("app:1")])).rejects.toMatchObject({ code: "COMPUTER_ENGINE_EXITED" })
  await sdk.chain("read", [read])
  const next = sdk.chain("next", [press("101")])
  if (opens) await next
  else await expect(next).rejects.toMatchObject({ code: "ControlRequired", reason: "needs_observe" })
  expect(sent).toHaveLength(opens ? 2 : 1)
})

test("input on a ref the caller lost is refused here, and so is what follows it", async () => {
  const { sdk, sent } = answering(() => unknown)
  await sdk.chain("read", [observe("101")])
  sdk.contextCompacted()
  const set = { method: "ax.setValue", params: { ref: "s1:e1", value: "9" } } as const
  await expect(sdk.chain("set", [set])).rejects.toMatchObject({ code: "COMPUTER_STALE_REF" })
  await expect(sdk.chain("next", [press("101")])).rejects.toMatchObject({ reason: "needs_observe" })
  expect(sent).toEqual([])
})

test.each([
  { name: "a read of its window", read: "101", opens: true },
  { name: "a read of another window", read: "102", opens: false },
])("a stop outlives the engine that made it until $name", async ({ read, opens }) => {
  const latch = new InputLatch()
  const stopping = answering(() => ({ ...unknown, cellStop: { generation: 7 } }), latch)
  await stopping.sdk.chain("read", [observe("101")])
  const set = { method: "ax.setValue", params: { ref: "s1:e1", value: "9" } } as const
  await expect(stopping.sdk.chain("set", [set])).rejects.toMatchObject({ code: "COMPUTER_CELL_STOPPED" })

  const next = answering(() => plain, latch)
  await expect(next.sdk.chain("caught", [press("101")])).rejects.toMatchObject({ reason: "needs_observe" })
  await next.sdk.chain("read", [observe(read)])
  const after = next.sdk.chain("after", [press("101")])
  if (opens) await after
  else await expect(after).rejects.toMatchObject({ reason: "needs_observe" })
  expect(next.sent).toHaveLength(opens ? 1 : 0)
})

const NOT_SENT = { delivery: "not_delivered", retry: "safe" } as const
test.each([
  { name: "never left the queue", disposition: NOT_SENT, report: null, blocks: false },
  { name: "was sent and reported", disposition: plain.disposition, report: plain, blocks: false },
  {
    name: "stopped its cell",
    disposition: plain.disposition,
    report: { ...plain, cellStop: { generation: 7 } },
    blocks: true,
  },
])("a cancelled input that $name blocks the next engine's input: $blocks", async ({ disposition, report, blocks }) => {
  const latch = new InputLatch()
  const cancelled = answering(() => {
    throw new EngineTransportError("COMPUTER_CANCELLED", "cancelled", disposition, { report })
  }, latch)
  await expect(cancelled.sdk.chain("k", [press("101")])).rejects.toMatchObject({ code: "COMPUTER_CANCELLED" })
  const next = answering(() => plain, latch).sdk.chain("next", [press("101")])
  if (blocks) await expect(next).rejects.toMatchObject({ reason: "needs_observe" })
  else await next
})
