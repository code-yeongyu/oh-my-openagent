import { EngineRefusal, type FakeEngine } from "@oh-my-opencode/omo-computer-sdk"
import { expect, test } from "vitest"

import { callNeeds, createComputerTools, isDiagnosis } from "../src/index.ts"

function fixture() {
  const sent: string[] = []
  const engine: FakeEngine = {
    backend: "fake",
    async request(step) {
      if (step.method === "displays") return []
      if (step.method === "press") sent.push(`${step.params.target}:${step.params.chord}`)
      else if (step.method === "observe") return JSON.parse('{"generation":1,"tree":"- button [ref=s1:e1]","cuts":[]}')
      else if (step.method === "ax.perform") sent.push(`${step.params.ref}:${step.params.action}`)
      else if (step.method === "ax.setValue") sent.push(`${step.params.ref}=${step.params.value}`)
      else if (step.method === "typeText") sent.push(`${step.params.target}:${step.params.text}`)
      else if (step.method === "click") sent.push(`${step.params.target}:${step.params.count}`)
      else if (step.method === "scroll" || step.method === "drag") sent.push(JSON.stringify(step.params))
      else throw new TypeError(step.method)
      return {
        auditIds: [`a${sent.length}`],
        disposition: { delivery: "delivered_unverified", retry: "unsafe" },
        effect: "unverifiable",
        evidence: [],
        observation: { untrustedText: true },
        route: "background_window",
      }
    },
  }
  return { ...createComputerTools(engine), sent }
}

const input = { method: "typeText", args: ["101", "first"] }

test.each([
  ["a picture", { action: "picture", frameId: "f" }, "read"],
  ["capabilities", { action: "capabilities" }, "read"],
  ["a look", { action: "call", chain: [{ method: "observe", args: ["101"] }] }, "read"],
  ["an app that may have to open", { action: "call", chain: [{ method: "getApp", args: ["Notes"] }] }, "exec"],
  ["input behind a look", { action: "call", chain: [{ method: "displays" }, input] }, "exec"],
  ["a batch that looks", { action: "batch", target: "101", actions: [{ action: "screenshot" }] }, "read"],
  ["a batch that types", { action: "batch", target: "101", actions: [{ action: "type", text: "a" }] }, "exec"],
])("the permission of %s", (_name, call, tier) => {
  expect(callNeeds(call)).toEqual({ tier, foreground: false })
})

test.each([
  ["input to the desktop", { action: "call", chain: [{ method: "type", args: ["Desktop", "a"] }] }, true],
  ["input to a display", { action: "call", chain: [{ method: "click", args: ["display:1", 1, 1] }] }, true],
  ["a batch without a target", { action: "batch", actions: [{ action: "press_key", chord: "a" }] }, true],
  ["a look at the desktop", { action: "call", chain: [{ method: "screenshot" }] }, false],
  ["input through an element", { action: "call", chain: [{ method: "ax.perform", args: ["s1:e1", "press"] }] }, false],
])("whether %s takes the user's screen", (_name, call, foreground) => {
  expect(callNeeds(call).foreground).toBe(foreground)
})

test.each([
  [{ action: "diagnose" }, true],
  [{ action: "picture", frameId: "f" }, false],
  [{ action: "call", chain: [{ method: "displays" }] }, false],
  [null, false],
])("whether %j asks what is missing", (input, isAsked) => {
  expect(isDiagnosis(input)).toBe(isAsked)
})

test("a diagnosis takes no other field", () => {
  expect(() => isDiagnosis({ action: "diagnose", grant: true })).toThrow("Unexpected field")
})

test("a malformed call has no permission to ask for", () => {
  for (const call of [
    { action: "call", chain: [] },
    { action: "batch", actions: [] },
    { action: "run", code: "1" },
  ]) {
    expect(() => callNeeds(call)).toThrow(TypeError)
  }
})
const text = `literal \${x} ' \` ; return 7`

test("a window chain sends text as data and retains the action report", async () => {
  const { computer, sent } = fixture()
  const result = await computer("cell-1", {
    action: "call",
    chain: [
      { method: "window", args: ["101"] },
      { method: "type", args: [text] },
    ],
  })
  expect(sent).toEqual([`101:${text}`])
  expect(result).toMatchObject({
    toolCallId: "cell-1",
    report: { disposition: { retry: "unsafe" } },
    auditIds: ["a1"],
  })
})

test("a trailing read keeps the last action report and returns the read value", async () => {
  const result = await fixture().computer("cell-2", {
    action: "call",
    chain: [input, { method: "displays" }],
  })
  expect(result).toMatchObject({ value: [], report: { auditIds: ["a1"] }, auditIds: ["a1"] })
})

test("a batch interprets actions in order with one tool call ID and all receipts", async () => {
  const { computer_actions, sent } = fixture()
  const result = await computer_actions("batch-1", {
    action: "batch",
    target: "101",
    actions: [
      { action: "double_click", x: 10, y: 12 },
      { action: "type", text },
    ],
  })
  expect(sent).toEqual(["101:2", `101:${text}`])
  expect(result).toMatchObject({
    toolCallId: "batch-1",
    auditIds: ["a1", "a2"],
    reports: [{ auditIds: ["a1"] }, { auditIds: ["a2"] }],
  })
})

test("keys go to the batch's window, element actions to their own ref", async () => {
  const { dispatch, sent } = fixture()
  await dispatch("read", { action: "call", chain: [{ method: "observe", args: ["101"] }] })
  const actions = [
    { action: "press_key", chord: "cmd+l" },
    { action: "perform_action", ref: "s1:e1", name: "press" },
    { action: "set_value", ref: "s1:e1", value: "" },
  ]
  expect(await dispatch("k", { action: "batch", target: "101", actions })).toMatchObject({
    stop: null,
  })
  expect(sent).toEqual(["101:cmd+l", "s1:e1:press", "s1:e1="])
})

test("a scroll and a drag reach the engine with every number they were given", async () => {
  const { dispatch, sent } = fixture()
  const from = { x: 1, y: 2 }
  const to = { x: 3, y: 4 }
  const actions = [
    { action: "scroll", x: 5, y: 6, dx: 0, dy: -40 },
    { action: "drag", from, to, button: "middle" },
  ]
  expect(await dispatch("k", { action: "batch", target: "101", actions })).toMatchObject({ stop: null })
  const chain = [{ method: "drag", args: ["101", from, to] }]
  expect(await dispatch("k", { action: "call", chain })).toMatchObject({ stop: null })
  expect(sent.map((params) => JSON.parse(params))).toEqual([
    { target: "101", x: 5, y: 6, dx: 0, dy: -40 },
    { target: "101", from, to, button: "middle" },
    { target: "101", from, to, button: "left" },
  ])
})

test.each([
  { action: "run", code: "return 1" },
  { action: "call", chain: [input], code: "return 1" },
  { action: "call", chain: [] },
  { action: "call", chain: [input, { method: "constructor" }] },
  { action: "call", chain: [input, { method: "control.grant" }] },
  { action: "call", chain: [input, { method: "$/test.advanceClock" }] },
  { action: "call", chain: [input, { method: "click", args: ["101", 3] }] },
  { action: "call", chain: [input, { method: "scroll", args: ["101", 1, 2, 3] }] },
  { action: "call", chain: [input, { method: "scroll", args: ["101", 1, 2, 0, 0] }] },
  { action: "call", chain: [input, { method: "scroll", args: ["101", 1, 2, 0, "40"] }] },
  { action: "call", chain: [input, { method: "drag", args: ["101", { x: 1, y: 2 }] }] },
  { action: "call", chain: [input, { method: "drag", args: ["101", { x: 1, y: 2 }, { x: 1, y: Infinity }] }] },
  { action: "call", chain: [input, { method: "drag", args: ["101", { x: 1, y: 2 }, { x: 1, y: 2, z: 3 }] }] },
  { action: "call", chain: [input, { method: "drag", args: ["101", { x: 1, y: 2 }, { x: 1, y: 2 }, "back"] }] },
  { action: "call", chain: [input, { method: "typeText", args: ["101", {}] }] },
  { action: "call", chain: [input, { method: "pressKey", args: ["101"] }] },
  { action: "call", chain: [input, { method: "ax.setValue", args: ["s1:e1", 3] }] },
  { action: "call", chain: [input, { method: "ax.perform", args: ["s1:e1"] }] },
])("invalid call %# refuses the entire chain before input", async (args) => {
  const { computer, sent } = fixture()
  await expect(computer("bad", args)).rejects.toMatchObject({ code: "COMPUTER_INVALID_ARGUMENTS" })
  expect(sent).toEqual([])
})

test.each([{ action: "batch", actions: [] }, { action: "run" }, { action: "click", x: 1, y: NaN }])(
  "invalid batch tail %# prevents earlier sends",
  async (tail) => {
    const { computer_actions, sent } = fixture()
    await expect(
      computer_actions("bad", { action: "batch", actions: [{ action: "type", text }, tail] }),
    ).rejects.toMatchObject({ code: "COMPUTER_INVALID_ARGUMENTS" })
    expect(sent).toEqual([])
  },
)

test("the argument limit counts UTF-8 bytes before dispatch", async () => {
  const { computer_actions, sent } = fixture()
  await expect(computer_actions("big", { action: "type", text: "界".repeat(350_000) })).rejects.toMatchObject({
    code: "COMPUTER_ARGUMENTS_TOO_LARGE",
  })
  expect(sent).toEqual([])
})

test("a large read cannot hide evidence that the preceding input was sent", async () => {
  const { computer } = createComputerTools({
    backend: "fake",
    async request(step) {
      if (step.method === "displays") {
        return [
          {
            id: "x".repeat(8 * 1024 * 1024),
            bounds: { x: 0, y: 0, width: 1, height: 1 },
            scale: 1,
            primary: true,
          },
        ]
      }
      return {
        disposition: { delivery: "delivered_unverified", retry: "unsafe" },
        auditIds: ["sent"],
        effect: "unverifiable",
        observation: { untrustedText: true },
        evidence: [],
        route: "background_window",
      }
    },
  })
  await expect(
    computer("large", {
      action: "call",
      chain: [input, { method: "displays" }],
    }),
  ).rejects.toMatchObject({
    code: "COMPUTER_RESULT_TOO_LARGE",
    toolCallId: "large",
    auditIds: ["sent"],
  })
})

test("the binding answers a value it cannot carry with the receipt of the input", async () => {
  const { dispatch } = createComputerTools(
    {
      backend: "fake",
      async request(step) {
        if (step.method === "displays") {
          return [
            {
              id: "x".repeat(1000),
              bounds: { x: 0, y: 0, width: 1, height: 1 },
              scale: 1,
              primary: true,
            },
          ]
        }
        return {
          disposition: { delivery: "delivered_unverified", retry: "unsafe" },
          auditIds: ["sent"],
          effect: "unverifiable",
          observation: { untrustedText: true },
          evidence: [],
          route: "background_window",
        }
      },
    },
    { maxResultBytes: 1000 },
  )
  const answer = await dispatch("k", { action: "call", chain: [input, { method: "displays" }] })
  expect(answer).toMatchObject({
    value: null,
    toolCallId: "k",
    auditIds: ["sent"],
    failure: { code: "COMPUTER_RESULT_TOO_LARGE" },
  })
  expect(await dispatch("k", { action: "call", chain: [{ method: "nope" }] })).toMatchObject({
    value: null,
    auditIds: [],
    failure: { code: "COMPUTER_INVALID_ARGUMENTS" },
  })
})

test("the binding's answer to a failed call names an app the engine did not take back", async () => {
  const { dispatch } = createComputerTools({
    backend: "fake",
    async request({ method }) {
      if (method === "apps.get") {
        return JSON.parse('{"id":"app:1","window":{"id":"101","app":"Notes"},"observation":{"generation":1,"cuts":[]}}')
      }
      throw new EngineRefusal({ code: method, reason: null, disposition: null })
    },
  })
  const chain = [{ method: "getApp", args: ["Notes"] }, { method: "displays" }]
  expect(await dispatch("k", { action: "call", chain })).toMatchObject({
    failure: { code: "displays" },
    unreleased: [{ app: "Notes", code: "apps.release" }],
  })
})

/** An engine with one app whose first state has `size` bytes of text. */
function appEngine(size: number, release: () => null = () => null) {
  const sent: string[] = []
  const engine: FakeEngine = {
    backend: "fake",
    async request({ method }) {
      sent.push(method)
      if (method === "apps.release") return release()
      if (method !== "apps.get") return []
      return {
        ...JSON.parse('{"id":"app:1","window":{"id":"101","app":"Notes","appKey":"Notes"},"reused":false}'),
        observation: { generation: 1, cuts: [], tree: "x".repeat(size) },
      }
    },
  }
  return { sent, ...createComputerTools(engine, { maxResultBytes: 1000 }) }
}

const getNotes = { action: "call", chain: [{ method: "getApp", args: ["Notes"] }] }

test("an app whose first state the host cannot carry is given back and its handle is refused", async () => {
  const { dispatch, sent } = appEngine(1000)
  expect(await dispatch("k", getNotes)).toMatchObject({ value: null, failure: { code: "COMPUTER_RESULT_TOO_LARGE" } })
  expect(sent).toEqual(["apps.get", "apps.release"])
  const typing = { action: "call", chain: [{ method: "type", args: ["app:1", "x"] }] }
  expect(await dispatch("k", typing)).toMatchObject({ failure: { code: "COMPUTER_STALE_HANDLE" } })
})

test("an answer too large names the app the engine did not take back", async () => {
  const { dispatch } = appEngine(1000, () => {
    throw new EngineRefusal({ code: "Internal", reason: null, disposition: null })
  })
  expect(await dispatch("k", getNotes)).toMatchObject({
    failure: { code: "COMPUTER_RESULT_TOO_LARGE", message: "Result exceeds 1000 bytes" },
    unreleased: [{ app: "Notes", code: "Internal" }],
  })
})
