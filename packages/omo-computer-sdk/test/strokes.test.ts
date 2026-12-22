import { afterEach, beforeAll, expect, test } from "vitest"

import { createComputerTools } from "../../omo-computer-tool/src/index.ts"
import { type CellName, kernels } from "./cells.ts"
import { buildEngine, realEngine } from "./real-engine.ts"

let binary = ""
beforeAll(() => {
  binary = buildEngine()
}, 600_000)

type Subject = Awaited<ReturnType<typeof realEngine>>
type Options = Parameters<typeof realEngine>[1]
const open: Subject[] = []
afterEach(async () => {
  for (const subject of open.splice(0)) await subject.dispose()
})

async function start(options: Options) {
  const subject = await realEngine(binary, options)
  open.push(subject)
  return subject
}

const press = ["pointer_move x=110 y=130", "button left down=true"]
const up = "button left down=false"
const wholeDrag = [...press, "pointer_move x=150 y=180", up]

/** One case per kernel, so that both have to come out the same. */
const each = <C extends { readonly cell: CellName }>(...cases: readonly C[]) =>
  kernels.flatMap(([language, run]) => cases.map((one) => ({ ...one, language, run })))

test.each(each({ cell: "strokes" }))("$language: a scroll and a drag are one report each", async ({ run, cell }) => {
  const subject = await start({})
  const { dispatch } = createComputerTools(subject.engine)
  const report = (count: number) => ({
    effect: "unverifiable",
    route: "background_window",
    delivered: { count, of: count },
    settle: { outcome: "settled" },
  })
  expect(await run(cell, (input) => dispatch("cell", input))).toMatchObject([
    [report(2)],
    [report(4)],
    [report(2), report(4)],
  ])
  expect(await subject.pointed()).toEqual([
    "pointer_move x=110 y=140",
    "scroll dx=0 dy=80",
    ...wholeDrag.map((event) => event.replace("left", "right")),
    "pointer_move x=110 y=140",
    "scroll dx=-40 dy=0",
    ...wholeDrag,
  ])
  expect(await subject.audited()).toHaveLength(4)
})

const noFrame = [
  { code: "InvalidCoordinateFrame", reason: "frame_required" },
  { code: "ControlRequired", reason: "needs_observe" },
]
const noWheel = { code: "BackgroundUnavailable", reason: "pointer_hw", reports: [] }

test.each(
  each(
    { cell: "unaimed", what: "a stroke without a frame", extra: {}, outcome: noFrame },
    {
      cell: "scrolled",
      what: "a scroll the system cannot do in the background",
      extra: { background_wheel_refused: true },
      outcome: noWheel,
    },
  ),
)("$language: $what sends nothing", async ({ run, cell, extra, outcome }) => {
  const subject = await start({ extra })
  const { dispatch } = createComputerTools(subject.engine)
  expect(await run(cell, (input) => dispatch("cell", input))).toMatchObject(outcome)
  expect(await subject.pointed()).toEqual([])
})

test.each(
  each(
    {
      cell: "dragged",
      what: "the user works in the window",
      extra: { delay_ms: { click: 5 }, user_presses: [{ before: "click", pid: 4242, kind: "key" }] },
      code: "UserIntervened",
      pointed: [...press, up],
    },
    {
      cell: "dragged",
      what: "the app ends, which holds no button any more",
      extra: { target_exit: [{ after_call: "click", window: "101" }] },
      code: "WindowNotFound",
      pointed: press,
    },
  ),
)("$language: no button stays down when $what in a drag", async ({ run, cell, extra, code, pointed }) => {
  const subject = await start({ extra })
  const { dispatch } = createComputerTools(subject.engine)
  expect(await run(cell, (input) => dispatch("cell", input))).toMatchObject([
    { code, step: 1 },
    { code: "ControlRequired", reason: "needs_observe" },
  ])
  expect(await subject.pointed()).toEqual(pointed)
  expect(await subject.delivered()).not.toContain("text next")
})

test.each(each({ cell: "dragged" }))("$language: a cancelled drag ends with its button up", async ({ run, cell }) => {
  const subject = await start({ heldUntilCancel: '"drag"', cancelGraceMs: 30_000 })
  const controller = new AbortController()
  const { dispatch } = createComputerTools({
    backend: "child",
    request(step, signal) {
      const reply = subject.engine.request(step, signal)
      if (step.method === "drag") controller.abort()
      return reply
    },
  })
  const outcome = await run(cell, (input) => dispatch("cell", input, controller.signal))
  expect(outcome).toMatchObject([
    {
      code: "COMPUTER_CANCELLED",
      reports: [{ delivered: { count: 4, of: 4 } }],
      disposition: { delivery: "delivered_unverified", retry: "unsafe" },
    },
    { code: "COMPUTER_CANCELLED", reports: [] },
  ])
  expect(await subject.pointed()).toEqual(wholeDrag)
})

test.each(each({ cell: "dragged" }))(
  "$language: a drag whose answer is lost is not sent again",
  async ({ run, cell }) => {
    const subject = await start({ loses: { text: '"drag"', fault: "die" } })
    const { dispatch } = createComputerTools(subject.engine)
    expect(await run(cell, (input) => dispatch("cell", input))).toMatchObject([
      { code: "COMPUTER_ENGINE_EXITED", disposition: { delivery: "delivery_uncertain", retry: "unsafe" } },
      { code: "ControlRequired", reason: "needs_observe" },
    ])
    expect(await subject.pointed()).toEqual(wholeDrag)
  },
)
