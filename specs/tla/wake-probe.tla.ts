// #17221. Two contenders. One probe pauses outside the transaction. The owner
// can renew, release, end or be replaced at expiry. Expiry is boolean.
// At most one recreation and three subsequent grants. An aborted
// deletion is an atomic stutter. Writers eventually acquire the lock.
// Foreground endpoint registration is process-local and intentionally outside
// this durable-row probe; carrier.ts waits for registration before open_session.
let phase = 2 // absent, requested, leased
let gen = 1
let expires = true
let seen = 0
let epoch = 1
let probedEpoch = 0
let taken = 0
let grants = 0
let recreated = false
let floor = 0
let wrong = false
let stolenLive = false
let stolenRequest = false
let resolved = false

export function probe() {
  if (resolved || seen !== 0 || phase !== 2 || !expires) return
  seen = gen
  probedEpoch = epoch
}

export function renew() {
  if (phase !== 2) return
  expires = false
}

export function expire() {
  if (phase !== 2) return
  expires = true
}

export function defer() {
  if (phase !== 2) return
  phase = 1
  epoch++
  expires = false
}

export function competingGrant() {
  if (grants >= 3 || phase === 0 || (phase === 2 && !expires)) return
  phase = 2
  gen++
  grants++
  epoch++
  expires = false
}

export function end() {
  if (phase === 0) return
  floor = gen + 1
  phase = 0
  epoch++
  expires = false
}

export function recreate() {
  if (phase !== 0 || recreated) return
  recreated = true
  phase = 1
  gen = floor
  epoch++
}

/** @fair */
export function commit() {
  if (seen === 0 || resolved) return
  resolved = true
  if (phase !== 2 || gen !== seen || !expires) return
  takeOver()
}

// Observe the row at the write independently of the admission check.
function takeOver() {
  if (phase === 1) stolenRequest = true
  if (phase === 2 && !expires) stolenLive = true
  if (epoch !== probedEpoch) wrong = true
  taken++
  gen++
  phase = 2
  epoch++
  expires = false
}

export const neverTakeARequest = () => !stolenRequest
export const sameOwnerEpoch = () => !wrong
export const neverTakeLive = () => !stolenLive
export const atMostOnce = () => taken <= 1
const _finished = () => resolved
/** @leadsTo _finished */
export const probeTerminates = () => seen !== 0
