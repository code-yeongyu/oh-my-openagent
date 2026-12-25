// Leases are acquired and ended one at a time, up to two leases per trace. Ending the active
// lease emits exactly one lease_end observation; an end call with no held lease and a late end
// signal for an already-ended lease arriving after a new acquire emit nothing.
let used = 0
let active = 0
let ended = 0
let observations = 0
let lastEnd = "none"
let lateUsed = false

function emit() {
  observations = observations + 1
}

export function acquire() {
  if (active !== 0 || used === 2) return
  used = used + 1
  active = used
  lateUsed = false
}

export function release() {
  if (active === 0) return
  active = 0
  lastEnd = "released"
  ended = ended + 1
  emit()
}

export function expire() {
  if (active === 0) return
  active = 0
  lastEnd = "expired"
  ended = ended + 1
  emit()
}

export function stop() {
  if (active === 0) return
  active = 0
  lastEnd = "stopped"
  ended = ended + 1
  emit()
}

// A late end signal for an earlier lease arrives while a new lease is held: it is ignored.
export function lateEnd() {
  if (active === 0 || ended === 0 || lateUsed) return
  lateUsed = true
}

// Exactly one observation per lease that actually ended, and never one for a late or lease-less end.
export const exactlyOneObservationPerEndedLease = () => observations === ended
