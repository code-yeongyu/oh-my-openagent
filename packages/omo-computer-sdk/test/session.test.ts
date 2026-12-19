import type { ActionReport } from "@oh-my-opencode/omo-computer-protocol"
import { expect, test } from "vitest"

import { createComputerSdk, type FakeEngine } from "../src/index.ts"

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
    step: 2,
    toolCallId: "partial",
    auditIds: ["a"],
    reports: [receipt("a")],
  })
  expect(sent).toBe(2)
})

test("the cell stops at the first step whose effect did not hold and refunds the unsent tail", async () => {
  let sent = 0
  const noop: ActionReport = { ...receipt("b"), effect: "suspected_noop" }
  const sdk = createComputerSdk(
    {
      backend: "fake",
      async request() {
        return ++sent === 2 ? noop : receipt(String(sent))
      },
    },
    { callBudget: 4 },
  )
  await expect(sdk.batch("stop", [type, type, type])).resolves.toMatchObject({
    stop: { step: 2, effect: "suspected_noop" },
    value: [receipt("1"), noop],
    report: noop,
    auditIds: ["1", "b"],
  })
  expect(sent).toBe(2)
  await expect(sdk.chain("tail", [type, type])).resolves.toMatchObject({ stop: null })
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
