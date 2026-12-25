import { expect, test } from "bun:test"
import { type Glide, judge, pickColour, type Sample } from "./cursor-glide-judge.ts"

const START = 10_000
const HIDDEN = 20_000
const FRAME = 1000 / 60
const WIDTH = 1024

const at = (x: number, y: number) => y * WIDTH + x
// The desktop's own pixels in the session colour, far below the path.
const patch = [at(318, 730), at(319, 730)]
const mark = (x: number, y: number) => [at(x + 1, y + 2), at(x + 5, y + 8), at(x + 2, y + 15)]

// Forty refreshes to the right at 12 px each.
const path = (start: number) =>
  Array.from({ length: 40 }, (_, i) => ({ t_ms: start + i * FRAME, x: 100 + 12 * i, y: 50 }))
const trace = path(START)
const hiddenTrace = path(HIDDEN)
const shown = trace.map((p): Sample => ({ t_ms: p.t_ms + 20, fresh: true, ink: [...patch, ...mark(p.x, p.y)] }))
const flicker = hiddenTrace.map((p, i): Sample => ({
  t_ms: p.t_ms + 20,
  fresh: true,
  ink: i >= 20 && i < 25 ? patch : [...patch, ...mark(p.x, p.y)],
}))
const first: Sample = { t_ms: 1, fresh: true, ink: patch }
const panel = { nonactivating: true, ignores_mouse: true, all_spaces: true, transient: true, visible: true }
const stills = Array.from({ length: 10 }, (_, i) => ({
  from_ms: START + 150 + i * 40,
  to_ms: START + 190 + i * 40,
  ink: patch,
}))

function glide(change: Partial<Glide> = {}): Glide {
  return {
    panels: [panel],
    colour: "#e60076",
    refreshHz: 60,
    width: WIDTH,
    scale: 1,
    before: { display: patch, still: patch },
    trace,
    samples: [first, ...shown, ...flicker],
    stills,
    unexcluded: [...patch, ...mark(568, 50)],
    hiddenTrace,
    after: patch,
    ...change,
  }
}

const during = (samples: readonly Sample[]) => glide({ samples: [first, ...samples, ...flicker] })
const read = (run: Glide) => Object.fromEntries(judge(run).map((row) => [row.question, row]))
const pixelRows = (run: Glide) => [read(run)["glide-frames"], read(run)["glide-stills"]].map((row) => row?.verdict)
const refused: ReturnType<typeof pixelRows> = ["UNMEASURED", "UNMEASURED"]

test("a glide that is always drawn and never captured confirms every row beside the desktop's own colour", () => {
  expect(judge(glide()).map((row) => [row.question, row.verdict])).toEqual([
    ["panel-properties", "CONFIRMS"],
    ["glide-frames", "CONFIRMS"],
    ["glide-cadence", "CONFIRMS"],
    ["glide-stills", "CONFIRMS"],
  ])
})

test("one display frame without the mark contradicts the glide, whatever the desktop's own pixels show", () => {
  const blank: Sample = { t_ms: START + 20 * FRAME + 20, fresh: true, ink: patch }
  expect(read(during(shown.with(20, blank)))["glide-frames"]?.verdict).toBe("CONTRADICTS")
})

test("a mark away from the trace or a frozen display contradicts; one unchanged frame does not", () => {
  const away = trace.map((p): Sample => ({ t_ms: p.t_ms + 20, fresh: true, ink: [...patch, ...mark(p.x, 400)] }))
  expect(read(during(away))["glide-frames"]?.verdict).toBe("CONTRADICTS")
  const idle = (sample: Sample): Sample => ({ t_ms: sample.t_ms, fresh: false })
  const frozen = shown.map((sample, i) => (i < 10 ? sample : idle(sample)))
  expect(read(during(frozen))["glide-frames"]?.verdict).toBe("CONTRADICTS")
  const once = shown.map((sample, i) => (i === 20 ? idle(sample) : sample))
  expect(read(during(once))["glide-frames"]?.verdict).toBe("CONFIRMS")
})

test("the mark in one engine still contradicts the exclusion", () => {
  const leak = { ...stills[3], from_ms: START + 270, to_ms: START + 310, ink: [...patch, at(100 + 12 * 17 + 1, 52)] }
  expect(read(glide({ stills: stills.with(3, leak) }))["glide-stills"]?.verdict).toBe("CONTRADICTS")
})

test("a baseline pixel that moves during the run refuses both pixel rows", () => {
  const moved = [at(318, 730), at(320, 730)]
  const p = trace[20]
  if (p === undefined) throw new Error("no sample 20")
  const sample: Sample = { t_ms: p.t_ms + 20, fresh: true, ink: [at(318, 730), ...mark(p.x, p.y)] }
  expect(pixelRows(during(shown.with(20, sample)))).toEqual(refused)
  expect(pixelRows(glide({ stills: stills.with(3, { from_ms: 10_270, to_ms: 10_310, ink: [at(318, 730)] }) }))).toEqual(
    refused,
  )
  expect(pixelRows(glide({ after: moved }))).toEqual(refused)
})

test("a baseline that grows during the run refuses both pixel rows", () => {
  const extra = at(900, 700)
  const grown = shown.map((sample, i): Sample =>
    sample.fresh && i === 20 ? { ...sample, ink: [...sample.ink, extra] } : sample,
  )
  expect(pixelRows(during(grown))).toEqual(refused)
  const early: Sample = { t_ms: 500, fresh: true, ink: [...patch, extra] }
  expect(pixelRows(glide({ samples: [first, early, ...shown, ...flicker] }))).toEqual(refused)
  const still = { from_ms: START + 270, to_ms: START + 310, ink: [...patch, extra] }
  expect(pixelRows(glide({ stills: stills.with(3, still) }))).toEqual(refused)
  expect(pixelRows(glide({ after: [...patch, extra] }))).toEqual(refused)
})

test("a path that takes any part of the mark over a baseline pixel refuses both pixel rows", () => {
  // Under the badge, 60 px right of and 20 px below the hotspot: the arrow itself never touches it.
  const under = at(568 + 60, 70)
  const over = (ink: readonly number[]) => [...ink, under]
  const samples = glide().samples.map((s): Sample => (s.fresh ? { ...s, ink: over(s.ink) } : s))
  const all = { samples, stills: stills.map((s) => ({ ...s, ink: over(s.ink) })), after: over(patch) }
  expect(pixelRows(glide({ ...all, before: { display: over(patch), still: over(patch) } }))).toEqual(refused)
})

test("a baseline pixel under the arrow is never counted as the mark", () => {
  const under = [...patch, at(569, 52)]
  const addUnder = (sample: Sample): Sample =>
    sample.fresh ? { ...sample, ink: [...sample.ink, at(569, 52)] } : sample
  const blank: Sample = { t_ms: START + 37 * FRAME + 20, fresh: true, ink: patch }
  const rows = read(
    glide({
      before: { display: under, still: under },
      samples: [first, ...shown.with(37, blank), ...flicker].map(addUnder),
      unexcluded: under,
    }),
  )
  expect(rows["glide-frames"]?.evidence).toStartWith("1 of ")
  expect(rows["glide-stills"]?.evidence).toContain("still without exclusions 0;")
})

test("a control that does not fire or a missing still leaves its row unmeasured", () => {
  const steady = hiddenTrace.map((p): Sample => ({
    t_ms: p.t_ms + 20,
    fresh: true,
    ink: [...patch, ...mark(p.x, p.y)],
  }))
  expect(read(glide({ samples: [first, ...shown, ...steady] }))["glide-frames"]?.verdict).toBe("UNMEASURED")
  const verdict = (change: Partial<Glide>) => read(glide(change))["glide-stills"]?.verdict
  expect(verdict({ unexcluded: patch })).toBe("UNMEASURED")
  expect(verdict({ stills: stills.slice(1) })).toBe("UNMEASURED")
  expect(verdict({ stills: stills.with(0, { from_ms: 1, to_ms: 2, ink: patch }) })).toBe("UNMEASURED")
})

test("cadence needs a display that refreshes at 60 Hz and delivers it, and names the display's rate", () => {
  const cadence = (run: Glide) => read(run)["glide-cadence"]
  expect(cadence(during(shown.filter((_, i) => i % 2 === 0)))?.verdict).toBe("UNMEASURED")
  const slow = cadence(glide({ refreshHz: 50 }))
  expect(slow?.verdict).toBe("UNMEASURED")
  expect(slow?.evidence).toContain("50 Hz")
  expect(cadence(glide({ refreshHz: 0 }))?.verdict).toBe("UNMEASURED")
  expect(cadence(glide({ refreshHz: 59.94 }))?.verdict).toBe("CONFIRMS")
})

test("a panel that lost one property contradicts the window row", () => {
  const verdict = (panels: Glide["panels"]) => read(glide({ panels }))["panel-properties"]?.verdict
  expect(verdict([panel, { ...panel, transient: false }])).toBe("CONTRADICTS")
  expect(verdict([])).toBe("CONTRADICTS")
})

test("the glide takes the first colour absent from both baselines, else the rarest", () => {
  expect(pickColour({ a: [1], b: [], c: [] }, { a: [], b: [2], c: [] })).toBe("c")
  expect(pickColour({ a: [], b: [] }, { a: [], b: [] })).toBe("a")
  expect(pickColour({ a: [1, 2], b: [3] }, { a: [1, 2], b: [3, 4, 5] })).toBe("a")
})
