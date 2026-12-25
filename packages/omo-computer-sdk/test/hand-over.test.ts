import type { ActionReport, Observation } from "@oh-my-opencode/omo-computer-protocol"
import { expect, test } from "vitest"

import { EngineTransportError, NOT_SENT } from "../src/errors.ts"
import { type ComputerStep, createComputerSdk } from "../src/index.ts"

const observe = (since?: number) =>
  ({ method: "observe", params: { target: "101", ...(since === undefined ? {} : { since }) } }) as const
const type = { method: "typeText", params: { target: "101", text: "x" } } as const
const displays = { method: "displays", params: {} } as const

const delivered: ActionReport = {
  auditIds: ["a"],
  disposition: { delivery: "delivered_unverified", retry: "unsafe" },
  effect: "unverifiable",
  route: "background_window",
  evidence: [],
  observation: { untrustedText: true },
}

function read(generation: number, fields: object): Observation {
  return JSON.parse(JSON.stringify({ generation, cuts: [], ...fields }))
}

const tree = (generation: number) => read(generation, { tree: `- window "W" [ref=s${generation}:e1]` })

interface Script {
  /** The step the host compacts the caller's context under. */
  readonly compactOn: ComputerStep["method"]
  /** What the engine answers to the read that replaces the lost diff. */
  readonly replacement?: (generation: number) => Observation
  readonly callBudget?: number
  /** The snapshot the engine says a diff is against, instead of the one it was asked for. */
  readonly baseline?: number
}

/** A session that has returned one observation. Its context is compacted during the next `compactOn`. */
async function opened({ compactOn, replacement = tree, callBudget = 100, baseline }: Script) {
  const sent: string[] = []
  let armed = false
  const sdk = createComputerSdk(
    {
      backend: "fake",
      async request(step) {
        sent.push(step.method)
        if (sent.length > 20) throw new Error("The reads have no bound")
        if (armed && step.method === compactOn) sdk.contextCompacted()
        if (step.method === "typeText") return delivered
        if (step.method === "displays") return []
        if (step.method !== "observe") throw new TypeError(step.method)
        const { since } = step.params
        if (since !== undefined) return read(sent.length, { diff: "no changes", baseline: baseline ?? since })
        return armed ? replacement(sent.length) : tree(sent.length)
      },
    },
    { callBudget },
  )
  await sdk.chain("first", [observe()])
  armed = true
  sent.length = 0
  return { sdk, sent }
}

test("a replacement read says after which step it was taken", async () => {
  const { sdk, sent } = await opened({ compactOn: "typeText" })
  const { value } = await sdk.batch("late", [observe(1), type, type])
  expect(value[0]).toMatchObject({ generation: 4, tree: expect.any(String), readAfterStep: 3 })
  expect(sent).toEqual(["observe", "typeText", "typeText", "observe"])
})

test("a replacement read at its own place carries no mark", async () => {
  const { sdk, sent } = await opened({ compactOn: "observe" })
  const { value } = await sdk.batch("in place", [type, observe(1)])
  expect(value[1]).toMatchObject({ generation: 3, tree: expect.any(String), diffFallback: "since_expired" })
  expect(value[1]).not.toHaveProperty("readAfterStep")
  expect(sent).toEqual(["typeText", "observe", "observe"])
})

test("a replacement read that fails after delivered input is not safe to retry", async () => {
  const { sdk } = await opened({
    compactOn: "typeText",
    replacement: () => {
      throw new EngineTransportError("COMPUTER_CANCELLED", "The call was cancelled", NOT_SENT)
    },
  })
  await expect(sdk.batch("failed", [observe(1), type])).rejects.toMatchObject({
    code: "COMPUTER_CANCELLED",
    disposition: delivered.disposition,
    report: delivered,
    reports: [delivered],
    auditIds: ["a"],
  })
})

test("a replacement read that fails in a cell without input keeps its own disposition", async () => {
  const { sdk } = await opened({
    compactOn: "displays",
    replacement: () => {
      throw new EngineTransportError("COMPUTER_CANCELLED", "The call was cancelled", NOT_SENT)
    },
  })
  await expect(sdk.batch("failed", [observe(1), displays])).rejects.toMatchObject({
    disposition: NOT_SENT,
    report: null,
  })
})

test("a replacement read is charged to the call budget", async () => {
  const { sdk } = await opened({ compactOn: "typeText", callBudget: 4 })
  await sdk.batch("charged", [observe(1), type])
  await expect(sdk.chain("next", [displays])).rejects.toMatchObject({ code: "COMPUTER_CALL_BUDGET_EXCEEDED" })
})

test("a diff nobody asked for is refused", async () => {
  const diff = (generation: number) => read(generation, { diff: "no changes", baseline: 1 })
  const late = await opened({ compactOn: "typeText", replacement: diff })
  await expect(late.sdk.batch("late", [observe(1), type])).rejects.toMatchObject({
    code: "COMPUTER_PROTOCOL_ERROR",
    disposition: delivered.disposition,
    reports: [delivered],
  })
  expect(late.sent).toEqual(["observe", "typeText", "observe"])

  const plain = await opened({ compactOn: "displays", replacement: diff })
  await expect(plain.sdk.chain("plain", [observe()])).rejects.toMatchObject({ code: "COMPUTER_PROTOCOL_ERROR" })

  const other = await opened({ compactOn: "displays", baseline: 2 })
  await expect(other.sdk.chain("other", [observe(1)])).rejects.toMatchObject({ code: "COMPUTER_PROTOCOL_ERROR" })
})

test("a compaction while the caller takes the result marks the read that replaces the diff", async () => {
  const { sdk, sent } = await opened({ compactOn: "displays" })
  const taken: unknown[] = []
  const { value } = await sdk.batch("accepting", [observe(1), type], undefined, (result) => {
    if (taken.push(result.value) === 1) sdk.contextCompacted()
  })
  expect(taken).toMatchObject([
    [{ diff: "no changes" }, delivered],
    [{ readAfterStep: 2 }, delivered],
  ])
  expect(value[0]).toMatchObject({ generation: 3, readAfterStep: 2 })
  expect(sent).toEqual(["observe", "typeText", "observe"])
})
