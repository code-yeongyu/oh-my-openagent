// Verdicts of the live cursor-glide leg, from what the engine drew (trace), what a separate process
// saw on the unfiltered display (samples) and what the engine captured meanwhile (stills).
//
// The desktop may show the session colour itself. Those pixels are known by position from before the
// overlay opened, and only they are ignored. When they do not hold still, or the mark passes over
// them, new colour can no longer be told from old and both pixel rows are refused.
//
// A pixel row is CONFIRMS only when its negative control fired in the same run: taking the overlay
// down for a still must leave a sample without the mark, and a still without exclusions must hold it.

import type { LedgerRow } from "../probes/hosted-macos-live-ledger.ts"

/** Positions of the pixels in the session colour, each y * width + x. */
type Ink = readonly number[]
/** One display sample; without "fresh" the display still shows the previous one. */
export type Sample =
  { readonly t_ms: number; readonly fresh: true; readonly ink: Ink } | { readonly t_ms: number; readonly fresh: false }
export type Drawn = { readonly t_ms: number; readonly x: number; readonly y: number }
export type Still = { readonly from_ms: number; readonly to_ms: number; readonly ink: Ink }
/** The positions of every session colour in one picture. */
export type Palette = Readonly<Record<string, Ink>>
export type Glide = {
  readonly panels: readonly Readonly<Record<string, unknown>>[]
  readonly colour: string
  /** What the display says it refreshes at; 0 when it says nothing. */
  readonly refreshHz: number
  readonly width: number
  readonly scale: number
  readonly before: { readonly display: Ink; readonly still: Ink }
  readonly trace: readonly Drawn[]
  readonly samples: readonly Sample[]
  readonly stills: readonly Still[]
  readonly unexcluded: Ink
  /** The run that takes the overlay down around every still. */
  readonly hiddenTrace: readonly Drawn[]
  /** A still after the overlay closed for good. */
  readonly after: Ink
}

type Question = "panel-properties" | "glide-frames" | "glide-cadence" | "glide-stills"
type Row = Pick<LedgerRow<Question>, "question" | "verdict" | "evidence">
type Box = { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number }

const PROPERTIES = ["nonactivating", "ignores_mouse", "all_spaces", "transient", "visible"]
const STILLS = 10
/** How far the display may trail the trace. */
const LAG_MS = 100
/** In points from the hotspot: where the arrow has ink, and all that the halo and the badge cover. */
const ARROW: Box = { left: -2, top: -2, right: 17, bottom: 24 }
const MARK: Box = { left: -30, top: -30, right: 110, bottom: 40 }
/** A 60 Hz display may call itself 59.94. */
const REFRESH_HZ = 59
/** 60 Hz with room for one dropped sample in twelve. */
const MIN_HZ = 55

/** The first colour absent from both pictures, else the one with the fewest pixels. */
export function pickColour(display: Palette, still: Palette): string {
  const size = (colour: string) => (display[colour]?.length ?? 0) + (still[colour]?.length ?? 0)
  const [best] = Object.keys(display).toSorted((a, b) => size(a) - size(b))
  if (best === undefined) throw new Error("the palette is empty")
  return best
}

const without = (ink: Ink, other: Ink): Ink => {
  const known = new Set(other)
  return ink.filter((pixel) => !known.has(pixel))
}

const between = (trace: readonly Drawn[], from: number, to: number) =>
  trace.filter((p) => p.t_ms >= from && p.t_ms <= to)

class Judge {
  readonly #glide: Glide
  constructor(glide: Glide) {
    this.#glide = glide
  }

  /** The most of `ink` that one mark, drawn at one of `points`, accounts for. */
  #held(ink: Ink, points: readonly Drawn[], box: Box): number {
    const { width, scale } = this.#glide
    const inside = (pixel: number, p: Drawn) => {
      const x = (pixel % width) - p.x
      const y = Math.floor(pixel / width) - p.y
      return x >= box.left * scale && x <= box.right * scale && y >= box.top * scale && y <= box.bottom * scale
    }
    return points.reduce((most, p) => Math.max(most, ink.filter((pixel) => inside(pixel, p)).length), 0)
  }

  /** Why new colour cannot be told from the desktop's own; undefined when it can. */
  refusal(): string | undefined {
    const { before, trace, hiddenTrace, samples, stills, after } = this.#glide
    const drawn = [...trace, ...hiddenTrace]
    const opened = (trace[0]?.t_ms ?? 0) - LAG_MS
    if (this.#held([...before.display, ...before.still], drawn, MARK) > 0) return "the mark passes over baseline pixels"
    for (const sample of samples) {
      if (!sample.fresh) continue
      if (without(before.display, sample.ink).length > 0) return "a baseline pixel moved on the display"
      const added = without(sample.ink, before.display)
      const points = between(drawn, opened, sample.t_ms + 1)
      // A late mark still fits one place it was drawn at; colour beside a mark is the desktop's.
      const beside =
        this.#held(added, between(points, sample.t_ms - LAG_MS, sample.t_ms + 1), ARROW) > 0 &&
        this.#held(added, points, ARROW) < added.length
      if (beside || (added.length > 0 && sample.t_ms < opened)) return "the baseline grew on the display"
    }
    for (const still of [...stills, { from_ms: 0, to_ms: -1, ink: after }]) {
      if (without(before.still, still.ink).length > 0) return "a baseline pixel moved in an engine still"
      const added = without(still.ink, before.still)
      const points = between(trace, still.from_ms - LAG_MS, still.to_ms)
      if (this.#held(added, points, ARROW) < added.length) return "the baseline grew in an engine still"
    }
    return undefined
  }

  /** The display samples during `trace`, and how many show no mark near it. */
  watch(trace: readonly Drawn[]): { readonly times: readonly number[]; readonly missing: number } {
    const { before, samples } = this.#glide
    const from = (trace[0]?.t_ms ?? 0) + LAG_MS
    const to = trace.at(-1)?.t_ms ?? 0
    let added: Ink = []
    let missing = 0
    const times: number[] = []
    for (const sample of samples) {
      if (sample.fresh) added = without(sample.ink, before.display)
      if (sample.t_ms < from || sample.t_ms > to) continue
      times.push(sample.t_ms)
      if (this.#held(added, between(trace, sample.t_ms - LAG_MS, sample.t_ms + 1), ARROW) === 0) missing++
    }
    return { times, missing }
  }

  /** Mark pixels in the still taken without exclusions, right after the ten. */
  control(): number {
    const { trace, stills, unexcluded, before } = this.#glide
    const points = between(trace, (stills.at(-1)?.to_ms ?? 0) - LAG_MS, Number.POSITIVE_INFINITY)
    return this.#held(without(unexcluded, before.still), points, ARROW)
  }
}

function measured(ready: boolean, holds: boolean): Row["verdict"] {
  if (!ready) return "UNMEASURED"
  return holds ? "CONFIRMS" : "CONTRADICTS"
}

function cadence(refreshHz: number, times: readonly number[]): Row {
  const span = (times.at(-1) ?? 0) - (times[0] ?? 0)
  const hz = span > 0 ? ((times.length - 1) * 1000) / span : 0
  const display = refreshHz > 0 ? `the display refreshes at ${refreshHz} Hz` : "the display names no refresh rate"
  const seen = `${hz.toFixed(1)} Hz sampled over ${Math.round(span)} ms; ${display}`
  const row = (verdict: Row["verdict"], reason: string): Row => ({
    question: "glide-cadence",
    verdict,
    evidence: `${seen}${reason}`,
  })
  if (refreshHz < REFRESH_HZ)
    return row("UNMEASURED", refreshHz > 0 ? ", so it cannot show 60 Hz" : ", so nothing says it can show 60 Hz")
  if (hz < MIN_HZ) return row("UNMEASURED", ` but delivered fewer than ${MIN_HZ} samples per second`)
  return row("CONFIRMS", "")
}

export function judge(glide: Glide): Row[] {
  const judged = new Judge(glide)
  const refusal = judged.refusal()
  const seen = judged.watch(glide.trace)
  const hidden = judged.watch(glide.hiddenTrace)
  const control = judged.control()
  const during = glide.stills.map((still) => seen.times.filter((t) => t >= still.from_ms && t <= still.to_ms).length)
  const leaked = glide.stills.map((still) => without(still.ink, glide.before.still).length)
  const moving = during.length === STILLS && during.every((count) => count > 0)
  const passive =
    glide.panels.length > 0 && glide.panels.every((panel) => PROPERTIES.every((key) => panel[key] === true))
  const { display, still } = glide.before
  const ground = `${glide.colour}, baseline ${display.length} display and ${still.length} still pixels, ${refusal === undefined ? "unchanged" : `REFUSED: ${refusal}`}`
  return [
    {
      question: "panel-properties",
      verdict: passive ? "CONFIRMS" : "CONTRADICTS",
      evidence: JSON.stringify(glide.panels),
    },
    {
      question: "glide-frames",
      verdict: measured(refusal === undefined && seen.times.length > 0 && hidden.missing > 0, seen.missing === 0),
      evidence: `${seen.missing} of ${seen.times.length} display samples without the mark near the trace (${glide.trace.length} drawn); hide control ${hidden.missing} of ${hidden.times.length}; ${ground}`,
    },
    cadence(glide.refreshHz, seen.times),
    {
      question: "glide-stills",
      verdict: measured(
        refusal === undefined && moving && control > 0,
        leaked.every((count) => count === 0),
      ),
      evidence: `new session-colour pixels per engine still ${JSON.stringify(leaked)}, display samples during each ${JSON.stringify(during)}; still without exclusions ${control}; ${ground}`,
    },
  ]
}
