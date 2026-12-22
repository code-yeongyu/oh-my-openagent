// Verdicts of the live cursor-glide leg, from what the engine drew (trace), what a separate process
// saw on the unfiltered display (samples) and what the engine captured meanwhile (stills).
//
// A row is CONFIRMS only when its negative control fired in the same run: taking the overlay down for
// a still must leave a sample without ink, and a still without exclusions must hold ink.

import type { LedgerRow } from "../probes/hosted-macos-live-ledger.ts"

/** One 60 Hz sample; without "fresh" the display still shows the previous one. x, y: the ink's top left. */
export type Sample =
  | { readonly t_ms: number; readonly fresh: true; readonly ink: number; readonly x: number; readonly y: number }
  | { readonly t_ms: number; readonly fresh: false }
export type Drawn = { readonly t_ms: number; readonly x: number; readonly y: number }
export type Still = { readonly from_ms: number; readonly to_ms: number; readonly ink: number }
type Run = { readonly trace: readonly Drawn[]; readonly samples: readonly Sample[] }
export type Glide = Run & {
  readonly panels: readonly Readonly<Record<string, unknown>>[]
  readonly baseline: readonly Sample[]
  readonly scale: number
  readonly stills: readonly Still[]
  readonly unexcludedInk: number
  readonly hidden: Run
}

type Question = "panel-properties" | "glide-frames" | "glide-cadence" | "glide-stills"
type Row = Pick<LedgerRow<Question>, "question" | "verdict" | "evidence">

const PROPERTIES = ["nonactivating", "ignores_mouse", "all_spaces", "transient", "visible"]
const STILLS = 10
/** How far the display may trail the trace, and how far the ink may start from the hotspot. */
const LAG_MS = 100
const NEAR_POINTS = 8
/** 60 Hz with room for one dropped sample in twelve. */
const MIN_HZ = 55

type Seen = { readonly judged: number; readonly missing: number; readonly lagMs: number; readonly times: number[] }

function watch(run: Run, scale: number): Seen {
  const first = run.trace[0]?.t_ms ?? 0
  const last = run.trace.at(-1)?.t_ms ?? 0
  let shown: Sample | undefined
  let missing = 0
  let lagMs = 0
  const times: number[] = []
  for (const sample of run.samples) {
    if (sample.fresh) shown = sample
    if (sample.t_ms < first + LAG_MS || sample.t_ms > last) continue
    times.push(sample.t_ms)
    const ink = shown?.fresh && shown.ink > 0 ? shown : undefined
    const drawn = run.trace.findLast(
      (at) =>
        ink !== undefined &&
        at.t_ms <= sample.t_ms + 1 &&
        at.t_ms >= sample.t_ms - LAG_MS &&
        Math.hypot(ink.x - at.x, ink.y - at.y) <= NEAR_POINTS * scale,
    )
    if (drawn === undefined) missing++
    else lagMs = Math.max(lagMs, sample.t_ms - drawn.t_ms)
  }
  return { judged: times.length, missing, lagMs: Math.round(lagMs), times }
}

function measured(ready: boolean, holds: boolean): Row["verdict"] {
  if (!ready) return "UNMEASURED"
  return holds ? "CONFIRMS" : "CONTRADICTS"
}

export function judge(glide: Glide): Row[] {
  const seen = watch(glide, glide.scale)
  const hidden = watch(glide.hidden, glide.scale)
  const clean = glide.baseline.length > 0 && glide.baseline.every((at) => !at.fresh || at.ink === 0)
  const span = (seen.times.at(-1) ?? 0) - (seen.times[0] ?? 0)
  const hz = span > 0 ? ((seen.judged - 1) * 1000) / span : 0
  const during = glide.stills.map((still) => seen.times.filter((t) => t >= still.from_ms && t <= still.to_ms).length)
  const leaked = glide.stills.map((still) => still.ink)
  const moving = during.length === STILLS && during.every((count) => count > 0)
  const passive =
    glide.panels.length > 0 && glide.panels.every((panel) => PROPERTIES.every((key) => panel[key] === true))
  const desktop = clean
    ? "no new session colour before the overlay"
    : "new session colour or no sample before the overlay"
  return [
    {
      question: "panel-properties",
      verdict: passive ? "CONFIRMS" : "CONTRADICTS",
      evidence: JSON.stringify(glide.panels),
    },
    {
      question: "glide-frames",
      verdict: measured(clean && seen.judged > 0 && hidden.missing > 0, seen.missing === 0),
      evidence: `${seen.missing} of ${seen.judged} display samples without the mark near the trace (${glide.trace.length} drawn, largest lag ${seen.lagMs} ms); hide control ${hidden.missing} of ${hidden.judged}; ${desktop}`,
    },
    {
      question: "glide-cadence",
      verdict: hz >= MIN_HZ ? "CONFIRMS" : "UNMEASURED",
      evidence: `${hz.toFixed(1)} Hz over ${Math.round(span)} ms`,
    },
    {
      question: "glide-stills",
      verdict: measured(
        clean && moving && glide.unexcludedInk > 0,
        leaked.every((ink) => ink === 0),
      ),
      evidence: `session-colour pixels per engine still ${JSON.stringify(leaked)}, display samples during each ${JSON.stringify(during)}; still without exclusions ${glide.unexcludedInk}; ${desktop}`,
    },
  ]
}
