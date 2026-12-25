import type { ActionReport } from "@oh-my-opencode/omo-computer-protocol"
import { expect, test } from "vitest"

import {
  type ComputerEngine,
  createComputerSdk,
  EngineRefusal,
  EngineTransportError,
  InputLatch,
} from "../src/index.ts"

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
    async request({ method, params }) {
      if (method === "observe" && params.target === "closed") {
        throw new EngineRefusal({ code: "WindowNotFound", reason: null, disposition: null })
      }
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

const lost = () => {
  throw new EngineTransportError("COMPUTER_ENGINE_EXITED", "gone", { delivery: "delivery_uncertain", retry: "unsafe" })
}
const setValue = { method: "ax.setValue", params: { ref: "s1:e1", value: "9" } } as const
const perform = { method: "ax.perform", params: { ref: "s1:e1", action: "press" } } as const
const blocked = { code: "ControlRequired", reason: "needs_observe" }

test.each([setValue, perform])("a lost $method waits for the window its ref came from", async (step) => {
  const { sdk, sent } = answering(lost)
  await sdk.chain("read", [observe("101")])
  await expect(sdk.chain("lost", [step])).rejects.toMatchObject({ code: "COMPUTER_ENGINE_EXITED" })
  await sdk.chain("other", [observe("102")])
  await expect(sdk.chain("again", [step])).rejects.toMatchObject(blocked)
  await sdk.chain("read", [observe("101")])
  await sdk.chain("after", [press("101")])
  expect(sent).toEqual([step.method, "press"])
})

test.each([
  { name: "the context was compacted", ends: "contextCompacted", step: setValue },
  { name: "the turn ended", ends: "dropApps", step: press("app:1") },
] as const)("a lost answer keeps its window although $name meanwhile", async ({ ends, step }) => {
  const { sdk, sent } = answering(() => {
    sdk[ends]()
    return lost()
  })
  await sdk.chain("app", [getApp])
  await expect(sdk.chain("lost", [step])).rejects.toMatchObject({ code: "COMPUTER_ENGINE_EXITED" })
  await sdk.chain("other", [observe("102")])
  await expect(sdk.chain("caught", [press("101")])).rejects.toMatchObject(blocked)
  await sdk.chain("read", [observe("101")])
  await sdk.chain("after", [press("101")])
  expect(sent).toHaveLength(2)
})

test("an input refused on this side does not widen an earlier stop to any window", async () => {
  const latch = new InputLatch()
  const first = answering(() => ({ ...unknown, cellStop: { generation: 7 } }), latch)
  await expect(first.sdk.chain("stop", [press("101")])).rejects.toMatchObject({ code: "COMPUTER_CELL_STOPPED" })
  await expect(first.sdk.chain("stale", [setValue])).rejects.toMatchObject({ code: "COMPUTER_STALE_REF" })
  const next = answering(() => plain, latch)
  await next.sdk.chain("other", [observe("102")])
  await expect(next.sdk.chain("caught", [press("101")])).rejects.toMatchObject(blocked)
  await next.sdk.chain("read", [observe("101")])
  await next.sdk.chain("after", [press("101")])
})

test.each(["app:gone", "desktop", "display:1"])(
  "a stop on %s opens with any read, because none names it",
  async (target) => {
    const { sdk, sent } = answering(target === "app:gone" ? () => plain : lost)
    await expect(sdk.chain("lost", [press(target)])).rejects.toHaveProperty("code")
    await expect(sdk.chain("caught", [press("101")])).rejects.toMatchObject(blocked)
    await sdk.chain("read", [observe("101")])
    await sdk.chain("after", [press("101")])
    expect(sent).toHaveLength(target === "app:gone" ? 1 : 2)
  },
)

test("a stop ends when its window turns out to be closed", async () => {
  const { sdk, sent } = answering(lost)
  await expect(sdk.chain("lost", [press("closed")])).rejects.toMatchObject({ code: "COMPUTER_ENGINE_EXITED" })
  await expect(sdk.chain("look", [observe("closed")])).rejects.toMatchObject({ code: "WindowNotFound" })
  await sdk.chain("after", [press("101")])
  expect(sent).toEqual(["press", "press"])
})

test("a read the caller never got does not let input through", async () => {
  const { sdk, sent } = answering(lost)
  await expect(sdk.chain("lost", [press("101")])).rejects.toMatchObject({ code: "COMPUTER_ENGINE_EXITED" })
  const refuse = () => {
    throw new Error("too large")
  }
  await expect(sdk.chain("read", [observe("101")], undefined, refuse)).rejects.toThrow("too large")
  await expect(sdk.chain("caught", [press("101")])).rejects.toMatchObject(blocked)
  await sdk.chain("look and go on", [observe("101"), press("101")])
  await sdk.chain("after", [press("101")])
  expect(sent).toHaveLength(3)
})

test("a read taken before an answer was lost does not answer for it, however late the caller gets it", async () => {
  const { sdk, sent } = answering(lost)
  const loseMeanwhile = async () => {
    await expect(sdk.chain("lost", [press("101")])).rejects.toMatchObject({ code: "COMPUTER_ENGINE_EXITED" })
  }
  await sdk.chain("read", [observe("101")], undefined, loseMeanwhile)
  await expect(sdk.chain("caught", [press("101")])).rejects.toMatchObject(blocked)
  expect(sent).toHaveLength(1)
})

test("an engine's stop outlives a read that cleared it there and never reached the caller", async () => {
  // The engine drops its own rule with the read, so it would take the next input.
  const { sdk, sent } = answering(() => ({ ...unknown, cellStop: { generation: 7 } }))
  await expect(sdk.chain("stop", [press("101")])).rejects.toMatchObject({ code: "COMPUTER_CELL_STOPPED" })
  const refuse = () => {
    throw new Error("too large")
  }
  await expect(sdk.chain("read", [observe("101")], undefined, refuse)).rejects.toThrow("too large")
  await expect(sdk.chain("caught", [press("101")])).rejects.toMatchObject(blocked)
  await sdk.chain("read", [observe("101")])
  await sdk.chain("after", [press("101")])
  expect(sent).toHaveLength(2)
})
