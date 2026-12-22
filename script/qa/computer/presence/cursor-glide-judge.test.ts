import { expect, test } from "bun:test"
import { type Glide, judge, type Sample } from "./cursor-glide-judge.ts"

const START = 10_000
const FRAME = 1000 / 60

// Forty refreshes to the right at 12 px each; the ink starts 1 px inside the arrow's tip.
const trace = Array.from({ length: 40 }, (_, i) => ({ t_ms: START + i * FRAME, x: 100 + 12 * i, y: 50 }))
const samples: Sample[] = trace.map((at) => ({ t_ms: at.t_ms + 20, fresh: true, ink: 90, x: at.x + 1, y: 52 }))
const blank = (at: number): Sample => ({ t_ms: START + at * FRAME + 20, fresh: true, ink: 0, x: 0, y: 0 })
const panel = { nonactivating: true, ignores_mouse: true, all_spaces: true, transient: true, visible: true }

function glide(change: Partial<Glide> = {}): Glide {
  return {
    panels: [panel],
    baseline: [{ t_ms: 1, fresh: true, ink: 0, x: 0, y: 0 }],
    scale: 1,
    trace,
    samples,
    stills: Array.from({ length: 10 }, (_, i) => ({
      from_ms: START + 150 + i * 40,
      to_ms: START + 190 + i * 40,
      ink: 0,
    })),
    unexcludedInk: 90,
    hidden: { trace, samples: samples.toSpliced(20, 5, blank(20), blank(21), blank(22), blank(23), blank(24)) },
    ...change,
  }
}

const verdicts = (change?: Partial<Glide>) =>
  Object.fromEntries(judge(glide(change)).map((row) => [row.question, row.verdict]))

test("a glide that is always drawn and never captured confirms every row", () => {
  expect(verdicts()).toEqual({
    "panel-properties": "CONFIRMS",
    "glide-frames": "CONFIRMS",
    "glide-cadence": "CONFIRMS",
    "glide-stills": "CONFIRMS",
  })
})

test("one display frame without the mark contradicts the glide", () => {
  expect(verdicts({ samples: samples.with(20, blank(20)) })["glide-frames"]).toBe("CONTRADICTS")
})

test("ink away from the trace is not the mark, and an unchanged display keeps showing the old frame", () => {
  const away = samples.map((at) => ({ ...at, y: 400 }))
  expect(verdicts({ samples: away })["glide-frames"]).toBe("CONTRADICTS")
  const frozen = samples.map((at, i): Sample => (i < 10 ? at : { t_ms: at.t_ms, fresh: false }))
  expect(verdicts({ samples: frozen })["glide-frames"]).toBe("CONTRADICTS")
  const idleOnce = samples.with(20, { t_ms: START + 20 * FRAME + 20, fresh: false })
  expect(verdicts({ samples: idleOnce })["glide-frames"]).toBe("CONFIRMS")
})

test("session colour in one engine still contradicts the exclusion", () => {
  const stills = glide().stills.with(3, { from_ms: START + 300, to_ms: START + 340, ink: 1 })
  expect(verdicts({ stills })["glide-stills"]).toBe("CONTRADICTS")
})

test("a control that does not fire, a dirty desktop or a missing still leaves the pixel rows unmeasured", () => {
  const nineStills = glide().stills.slice(1)
  const idleStills = glide().stills.with(0, { from_ms: 1, to_ms: 2, ink: 0 })
  expect(verdicts({ hidden: { trace, samples } })["glide-frames"]).toBe("UNMEASURED")
  expect(verdicts({ unexcludedInk: 0 })["glide-stills"]).toBe("UNMEASURED")
  expect(verdicts({ stills: nineStills })["glide-stills"]).toBe("UNMEASURED")
  expect(verdicts({ stills: idleStills })["glide-stills"]).toBe("UNMEASURED")
  for (const baseline of [[], [{ t_ms: 1, fresh: true, ink: 5, x: 0, y: 0 } as const]]) {
    const rows = verdicts({ baseline })
    expect([rows["glide-frames"], rows["glide-stills"]]).toEqual(["UNMEASURED", "UNMEASURED"])
  }
})

test("half the refresh rate is not a 60 Hz observation", () => {
  expect(verdicts({ samples: samples.filter((_, i) => i % 2 === 0) })["glide-cadence"]).toBe("UNMEASURED")
})

test("a panel that lost one property contradicts the window row", () => {
  expect(verdicts({ panels: [panel, { ...panel, transient: false }] })["panel-properties"]).toBe("CONTRADICTS")
  expect(verdicts({ panels: [] })["panel-properties"]).toBe("CONTRADICTS")
})
