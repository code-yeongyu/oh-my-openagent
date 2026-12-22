import { afterEach, beforeAll, expect, test } from "vitest"

import { createComputerTools } from "../../omo-computer-tool/src/index.ts"
import type { ComputerEngine } from "../src/index.ts"
import { type CellName, kernels } from "./cells.ts"
import { buildEngine, isRunning, realEngine, windowsReserved } from "./real-engine.ts"

let binary = ""
beforeAll(() => {
  binary = buildEngine()
}, 600_000)

type Subject = Awaited<ReturnType<typeof realEngine>>
const open: Subject[] = []
afterEach(async () => {
  for (const subject of open.splice(0)) await subject.dispose()
})

async function start(options?: Parameters<typeof realEngine>[1]) {
  const subject = await realEngine(binary, options)
  open.push(subject)
  return subject
}

/** Audit IDs and session IDs differ from run to run; where they stand does not. */
function comparable(outcome: unknown, ids: readonly string[]): unknown {
  const text = JSON.stringify(outcome).replaceAll(/app:[0-9a-f]{16}/g, "app:session")
  return JSON.parse(ids.reduce((result, id, index) => result.replaceAll(id, `audit-${index}`), text))
}

/** Runs the same cell in both kernels, each on its own engine. */
async function both(cell: CellName, options: Parameters<typeof realEngine>[1]) {
  const outcomes: { language: string; outcome: unknown; delivered: string[] }[] = []
  for (const [language, run] of kernels) {
    const subject = await start(options)
    const { dispatch } = createComputerTools(subject.engine)
    const outcome = await run(cell, (input) => dispatch(language, input))
    outcomes.push({
      language,
      outcome: comparable(outcome, await subject.audited()),
      delivered: await subject.delivered(),
    })
  }
  const [javascript, python] = outcomes
  expect(python?.outcome).toEqual(javascript?.outcome)
  expect(python?.delivered).toEqual(javascript?.delivered)
  return { outcome: javascript?.outcome, delivered: javascript?.delivered }
}

test("a cell stops at its second step and stays stopped until it observes", async () => {
  const { outcome, delivered } = await both("stopped", {})
  expect(outcome).toMatchObject([
    {
      code: "InvalidCoordinateFrame",
      reason: "frame_required",
      step: 2,
      reports: [{ auditIds: ["audit-0"] }],
      observation: { generation: expect.any(Number) },
    },
    { code: "ControlRequired", reason: "needs_observe", step: 1, reports: [] },
  ])
  expect(delivered).toEqual(["text one", "text four"])
})

test("the first cell gets an app with its first state and types into it", async () => {
  const { outcome, delivered } = await both("app", { scenario: "v3-apps.json" })
  expect(outcome).toMatchObject([
    {
      window: { id: "201", focused: false },
      launch: { auditIds: ["audit-0"] },
      observation: { tree: expect.stringContaining('"Address"') },
      tips: expect.arrayContaining([expect.any(String)]),
    },
    true,
    { code: "Internal", reason: "launch_needs_user" },
  ])
  expect(delivered).toEqual(["open_app app=com.apple.Safari", "text typed"])
})

test("two fitting windows ask the cell for a choice", async () => {
  const window = (id: string, focused: boolean) => ({
    ...{ id, title: id, app: "Safari", pid: 7, x: 0, y: 0, width: 9, height: 9 },
    ...{ focused, elevated: null },
  })
  const { outcome, delivered } = await both("choice", {
    scenario: "v3-apps.json",
    extra: { windows: [window("101", true), window("102", false)], ax: { "102": { role: "window" } } },
  })
  expect(outcome).toMatchObject([{ reason: "ambiguous", candidates: [{ id: "101" }, { id: "102" }] }, "102"])
  expect(delivered).toEqual([])
})

test("since, query and settle reach the engine", async () => {
  const { outcome } = await both("observed", { scenario: "v3-ax-diff-one-title-change.json" })
  expect(outcome).toMatchObject([
    { baseline: 1, diff: expect.any(String) },
    { tree: expect.stringContaining("Italic") },
  ])
})

test("a cell waits for a quiet window in place of a fixed time", async () => {
  const { outcome } = await both("waited", {
    extra: { ax_notification_timeline: [{ t_ms: 900, window: "101", kind: "AXValueChanged" }] },
  })
  expect(outcome).toMatchObject([{ outcome: "settled", quietMs: 300 }, 1])
  // The change at 900 ms starts the quiet time again.
  const [{ waitedMs }] = JSON.parse(JSON.stringify(outcome))
  expect(waitedMs).toBeGreaterThanOrEqual(300)
})

test.each(
  kernels.flatMap(([language, run]) => [
    { language, run, cell: "cancelledInput", held: '"first"', effect: "text first" } as const,
    { language, run, cell: "cancelledApp", held: "apps.get", effect: "open_app app=com.apple.Safari" } as const,
  ]),
)("$language: $cell ends with its receipt although the reply came late", async ({ run, cell, held, effect }) => {
  const subject = await start({ scenario: "v3-apps.json", heldUntilCancel: held, cancelGraceMs: 30_000 })
  const controller = new AbortController()
  const engine: ComputerEngine = {
    backend: "child",
    request(step, signal) {
      const reply = subject.engine.request(step, signal)
      // The request is on its way and the engine cannot have answered it.
      if (JSON.stringify(step).includes(held)) controller.abort()
      return reply
    },
  }
  const { dispatch } = createComputerTools(engine)
  const outcome = await run(cell, (input) => dispatch("cell", input, controller.signal))
  const ids = await subject.audited()
  expect(ids).toHaveLength(1)
  expect(outcome).toMatchObject({
    code: "COMPUTER_CANCELLED",
    step: 1,
    auditIds: ids,
    reports: [{ auditIds: ids }],
    disposition: { delivery: "delivered_unverified", retry: "unsafe" },
  })
  expect(await subject.delivered()).toEqual([effect])

  // The late reply answered nobody: the next cell gets its own.
  const next = await dispatch("next", { action: "call", chain: [{ method: "displays" }] })
  expect(next).toMatchObject({ toolCallId: "next", value: expect.any(Array) })
  expect(await subject.delivered()).toEqual([effect])
  expect(await windowsReserved(subject.root)).toEqual(cell === "cancelledApp" ? [] : ["101.json"])

  await subject.engine.close()
  expect(isRunning(subject.pid)).toBe(false)
})
