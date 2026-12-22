// A foreground lease ends once, by release, idle expiry or stop, and emits exactly one
// content-free lease_end observation. A second end call after the lease already ended, or an
// end call with no lease held, emits nothing.
type Phase = "idle" | "held" | "released" | "expired" | "stopped"

let phase: Phase = "idle"
let ended = 0
let observations = 0

function emit() {
  observations = observations + 1
}

export function acquire() {
  if (phase !== "idle") return
  phase = "held"
}

export function release() {
  if (phase !== "held") return
  phase = "released"
  ended = ended + 1
  emit()
}

export function expire() {
  if (phase !== "held") return
  phase = "expired"
  ended = ended + 1
  emit()
}

export function stop() {
  if (phase !== "held") return
  phase = "stopped"
  ended = ended + 1
  emit()
}

// Exactly one observation per lease that actually ended, and never one for an end that ended nothing.
export const exactlyOneObservationPerEndedLease = () => observations === ended
