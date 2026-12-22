import { dialogHits, type SentinelEvent, type Signal, SIGNALS } from "./summary.ts"

// What a recording says about a lease: who was in front, and the eight signals before and after it. The recorder is a
// process of its own, so none of this is the engine's word.

export type Front = "user" | "target" | "other"

const markerAt = (events: readonly SentinelEvent[], kind: "start" | "stop"): number => {
  const marker = events.find((event) => event.kind === kind)
  if (marker === undefined) throw new Error(`the recording has no ${kind} marker`)
  return marker.t
}

const inOrder = (events: readonly SentinelEvent[]): SentinelEvent[] => [...events].sort((a, b) => a.t - b.t)

/** Who had the front from the start of the recording to its stop, each change once. */
export function frontsOf(events: readonly SentinelEvent[], user: number, target: number): Front[] {
  const from = markerAt(events, "start")
  const until = markerAt(events, "stop")
  let before: Front | undefined
  const fronts: Front[] = []
  for (const event of inOrder(events)) {
    if (event.kind !== "activation" || event.t > until) continue
    const front = event.pid === user ? "user" : event.pid === target ? "target" : "other"
    if (event.t <= from) before = front
    else if (front !== (fronts.at(-1) ?? before)) fronts.push(front)
  }
  return before === undefined ? fronts : [before, ...fronts]
}

/** The signal's value in this event, or undefined when the event says nothing about it. */
function valueIn(event: SentinelEvent, signal: Signal): string | undefined {
  switch (signal) {
    case "key_focus":
      return event.kind === "focus" ? event.value : undefined
    case "window_raised":
      return event.kind === "order" ? event.windows.join(",") : undefined
    case "typing":
      return event.kind === "field" ? `text=${event.text}` : undefined
    // A lease puts the pointer back to the point, not to the fraction of one.
    case "pointer":
      return event.kind === "pointer" ? `${Math.round(event.x)},${Math.round(event.y)}` : undefined
    case "clipboard":
      return event.kind === "clipboard" ? String(event.changeCount) : undefined
    case "space":
      return event.kind === "space" ? event.value : undefined
    case "activation":
      return event.kind === "activation" ? String(event.pid) : undefined
    case "dialog":
      return undefined
  }
}

function signalsAt(events: readonly SentinelEvent[], at: number, dialogs: number): Record<Signal, string> {
  const values: Record<Signal, string> = {
    key_focus: "unreadable",
    window_raised: "unreadable",
    typing: "unreadable",
    pointer: "unreadable",
    clipboard: "unreadable",
    space: "unreadable",
    dialog: `opened=${dialogs}`,
    activation: "unreadable",
  }
  for (const event of inOrder(events)) {
    if (event.t > at) break
    for (const signal of SIGNALS) values[signal] = valueIn(event, signal) ?? values[signal]
  }
  return values
}

export function leaseEvidence(events: readonly SentinelEvent[]): {
  readonly origin: Record<Signal, string>
  readonly afterLease: Record<Signal, string>
} {
  return {
    origin: signalsAt(events, markerAt(events, "start"), 0),
    afterLease: signalsAt(events, markerAt(events, "stop"), dialogHits(events).length),
  }
}
