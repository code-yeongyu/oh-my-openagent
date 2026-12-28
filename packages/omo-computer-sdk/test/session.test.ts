import type { ActionReport, AppHandle, Observation } from "@oh-my-opencode/omo-computer-protocol"
import { expect, test } from "vitest"

import { ComputerCellStopped, createComputerSdk, EngineRefusal, type FakeEngine } from "../src/index.ts"

const type = { method: "typeText", params: { target: "101", text: "hello" } } as const

function receipt(id: string): ActionReport {
  return {
    auditIds: [id],
    disposition: { delivery: "delivered_unverified", retry: "unsafe" },
    effect: "unverifiable",
    route: "background_window",
    evidence: [],
    observation: { untrustedText: true },
  }
}

test("concurrent calls own their reports and audit IDs even when replies interleave", async () => {
  const engine: FakeEngine = {
    backend: "fake",
    async request(step) {
      if (step.method !== "typeText") throw new TypeError(step.method)
      return receipt(step.params.text)
    },
  }
  const sdk = createComputerSdk(engine)
  const [left, right] = await Promise.all(
    ["A", "B"].map((id) =>
      sdk.chain(
        id,
        [1, 2].map((i) => ({ method: "typeText", params: { target: "101", text: id + i } })),
      ),
    ),
  )
  expect(left).toMatchObject({ toolCallId: "A", auditIds: ["A1", "A2"], report: receipt("A2") })
  expect(right).toMatchObject({ toolCallId: "B", auditIds: ["B1", "B2"], reports: [receipt("B1"), receipt("B2")] })
})

test("a failed step preserves earlier evidence and never sends the tail", async () => {
  let sent = 0
  const sdk = createComputerSdk({
    backend: "fake",
    async request() {
      if (++sent === 2) throw new RangeError("fixture refusal")
      return receipt("a")
    },
  })
  await expect(sdk.chain("partial", [type, type, type])).rejects.toMatchObject({
    cause: new RangeError("fixture refusal"),
    report: null,
    observation: null,
    step: 2,
    toolCallId: "partial",
    auditIds: ["a"],
    reports: [receipt("a")],
  })
  expect(sent).toBe(2)
})

const observation: Observation = {
  generation: 7,
  complete: true,
  nodesObserved: 1,
  cuts: [],
  observation: { untrustedText: true },
  session: {
    screenLocked: false,
    displayAsleep: false,
    userActive: { active: false },
    secureInputActive: false,
    sessionActive: true,
    screensaverActive: false,
    pauseReasons: [],
    sampledAt: 10,
  },
}

test.each(["suspected_noop", "partial", "refused"] as const)(
  "%s rejects the batch and refunds the unsent tail",
  async (effect) => {
    const sent: string[] = []
    const sink: string[] = []
    const report: ActionReport = {
      ...receipt("b"),
      effect,
      disposition: effect === "refused" ? { delivery: "not_delivered", retry: "safe" } : receipt("b").disposition,
    }
    const sdk = createComputerSdk(
      {
        backend: "fake",
        async request(step) {
          sent.push(step.method)
          if (sent.length === 2) return { report, observation }
          if (sent.length > 2)
            throw Object.assign(new Error("observe first"), { code: "ControlRequired", reason: "needs_observe" })
          sink.push(step.method)
          return receipt("a")
        },
      },
      { callBudget: 4 },
    )
    await expect(sdk.batch("stop", [type, type, type, type])).rejects.toMatchObject({
      code: "COMPUTER_CELL_STOPPED",
      step: 2,
      stop: { step: 2, effect },
      toolCallId: "stop",
      report,
      observation: { generation: observation.generation },
      reports: [receipt("a"), report],
      auditIds: ["a", "b"],
    })
    expect(sent).toEqual(["typeText", "typeText"])
    await expect(sdk.chain("tail", [type, type])).rejects.toMatchObject({
      code: "ControlRequired",
      reason: "needs_observe",
    })
    expect(sent).toEqual(["typeText", "typeText", "typeText"])
    expect(sink).toEqual(["typeText"])
  },
)

test("an ordinary unverifiable click continues but uncertain delivery stops without inventing a snapshot", async () => {
  const click = { method: "click", params: { target: "101", x: 1, y: 2 } } as const
  const uncertain: ActionReport = { ...receipt("b"), disposition: { delivery: "delivery_uncertain", retry: "unsafe" } }
  let sent = 0
  const sdk = createComputerSdk({
    backend: "fake",
    async request() {
      return ++sent === 1 ? receipt("a") : uncertain
    },
  })
  await expect(sdk.chain("clicks", [click, click, type])).rejects.toMatchObject({
    step: 2,
    report: uncertain,
    observation: null,
    reports: [receipt("a"), uncertain],
  })
  expect(sent).toBe(2)
})

test("the session budget refuses a whole oversized chain without spending it", async () => {
  let sent = 0
  const sdk = createComputerSdk(
    {
      backend: "fake",
      async request() {
        return receipt(String(++sent))
      },
    },
    { callBudget: 1 },
  )
  await expect(sdk.chain("two", [type, type])).rejects.toMatchObject({ code: "COMPUTER_CALL_BUDGET_EXCEEDED" })
  await expect(sdk.chain("one", [type])).resolves.toMatchObject({ auditIds: ["1"] })
  await expect(sdk.chain("extra", [type])).rejects.toMatchObject({ code: "COMPUTER_CALL_BUDGET_EXCEEDED" })
  expect(sent).toBe(1)
})

test("a non-fake backend cannot start a session even from untyped callers", () => {
  expect(() => createComputerSdk(JSON.parse('{"backend":"x11"}'))).toThrow(/fake/)
})

test("batch results retain method-specific types and snapshot the validated tail", async () => {
  const sdk = createComputerSdk({
    backend: "fake",
    async request(step) {
      if (step.method === "typeText") return receipt(step.params.text)
      return []
    },
  })
  const params = { target: "101", text: "original" }
  const pending = sdk.batch("snapshot", [
    { method: "displays", params: {} },
    { method: "typeText", params },
  ])
  params.text = "changed"
  const {
    value: [displays, report],
  } = await pending
  expect(displays.length).toBe(0)
  expect(report.auditIds).toEqual(["original"])
})

test("read-only sessions classify the whole chain before the first read", async () => {
  let sent = 0
  const sdk = createComputerSdk(
    {
      backend: "fake",
      async request() {
        return receipt(String(++sent))
      },
    },
    { readOnly: true },
  )
  await expect(sdk.chain("mixed", [{ method: "displays", params: {} }, type])).rejects.toMatchObject({
    code: "COMPUTER_INVALID_ARGUMENTS",
  })
  expect(sent).toBe(0)
})

test("a bare partial report cannot resolve as a truncated batch", async () => {
  const report: ActionReport = { ...receipt("p"), effect: "partial" }
  const sdk = createComputerSdk({
    backend: "fake",
    async request() {
      return report
    },
  })
  await expect(sdk.batch("bare", [type, type])).rejects.toMatchObject({ report, observation: null, step: 1 })
})

const generationCases: readonly (readonly [number, { readonly generation: number } | null])[] = [
  [7, { generation: 7 }],
  [0, { generation: 0 }],
  [-1, null],
  [Number.NaN, null],
  [2 ** 53, null],
]

test.each(generationCases)(
  "stop observations retain only a nonnegative safe integer generation (%s)",
  async (generation, expected) => {
    const snapshot = { ...observation, generation }
    for (const throws of [false, true]) {
      const sdk = createComputerSdk({
        backend: "fake",
        async request() {
          if (throws) throw Object.assign(new Error("refused"), { observation: snapshot, code: "InputFailed" })
          return { report: { ...receipt("b"), effect: "refused" }, observation: snapshot }
        },
      })
      await expect(sdk.chain("stop", [type])).rejects.toHaveProperty("observation", expected)
    }
  },
)

test.each([false, true])(
  "stop observations omit capture content, including on host errors (throw: %s)",
  async (throws) => {
    const snapshot = { ...observation, selectedText: "private selection", tree: "x".repeat(100_000) }
    const sdk = createComputerSdk({
      backend: "fake",
      async request() {
        if (throws) throw Object.assign(new Error("refused"), { observation: snapshot, code: "InputFailed" })
        return { report: { ...receipt("b"), effect: "refused" }, observation: snapshot }
      },
    })
    const failure = sdk.batch("bounded", [type])
    if (!throws) await expect(failure).rejects.toBeInstanceOf(ComputerCellStopped)
    await expect(failure).rejects.toHaveProperty("observation", { generation: 7 })
    if (throws) await expect(failure).rejects.not.toHaveProperty("cause.observation")
  },
)

const notes: AppHandle = {
  id: "app:1",
  window: JSON.parse('{"id":"101","app":"Notes","appKey":"notes"}'),
  reused: false,
  launch: null,
  observation,
}
const getNotes = { method: "apps.get", params: { name: "Notes" } } as const
const displays = { method: "displays", params: {} } as const

/** Gives out the app, answers the next step with `reply` and refuses to take the app back. */
function keepsApps(reply: () => ActionReport | never[]) {
  const sent: string[] = []
  const sdk = createComputerSdk({
    backend: "fake",
    async request({ method }) {
      sent.push(method)
      if (method === "apps.get") return notes
      if (method === "apps.release") {
        throw new EngineRefusal({ code: "Internal", reason: "invariant_violation", disposition: null })
      }
      return reply()
    },
  })
  return { sdk, sent }
}
const unreleased = [{ app: "Notes", code: "Internal", message: "Internal: invariant_violation" }]

test("a refused release does not turn input that was sent into a failure", async () => {
  const { sdk, sent } = keepsApps(() => receipt("sent"))
  await expect(sdk.chain("k", [getNotes, type])).resolves.toMatchObject({
    value: receipt("sent"),
    auditIds: ["sent"],
    unreleased,
  })
  expect(sent).toEqual(["apps.get", "typeText", "apps.release"])
})

test("a refused release does not replace the error of the call", async () => {
  const { sdk } = keepsApps(() => {
    throw new EngineRefusal({ code: "InvalidTarget", reason: null, disposition: null })
  })
  await expect(sdk.chain("k", [getNotes, displays])).rejects.toMatchObject({
    code: "InvalidTarget",
    step: 2,
    unreleased,
  })
})

test("a refused release does not replace a stop", async () => {
  const { sdk } = keepsApps(() => ({ ...receipt("half"), effect: "partial" }))
  const stopped = sdk.chain("k", [getNotes, type])
  await expect(stopped).rejects.toBeInstanceOf(ComputerCellStopped)
  await expect(stopped).rejects.toMatchObject({ step: 2, auditIds: ["half"], unreleased })
})

test("one refused release does not keep the other apps", async () => {
  const { sdk, sent } = keepsApps(() => [])
  await expect(sdk.chain("k", [getNotes, getNotes, displays])).resolves.toMatchObject({
    unreleased: [...unreleased, ...unreleased],
  })
  expect(sent.filter((method) => method === "apps.release")).toHaveLength(2)
})
