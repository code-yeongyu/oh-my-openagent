// Two subscriptions and two remote edits. A read on stream connection can
// finish after a newer event or after unsubscribe. One inbound operation may
// fail. Quiescence assumes the current subscription refresh succeeds, and
// failed inbound work is retried at the next admitted trigger.
let sub = 1
let head = 0
let applied = 0
let connected = false
let readFor = 0
let snapshot = 0
let refreshed = false
let need = true
let firstPull = "pending"
let advertised = 0
let pending = true
let receiving = 0
let target = 0
let retryOwed = false
let failedOnce = false
let local = false
let badAdvance = false
let staleApplied = false

function advertise(n: number) {
  if (n > advertised) advertised = n
  if (n > applied) pending = true
}

export function append() {
  if (head >= 2) return
  head++
  if (connected && sub !== 0) advertise(head)
}

export function openEvents() {
  if (sub === 0 || connected || readFor !== 0) return
  connected = true
  snapshot = head
  readFor = sub
}

export function stateReply() {
  if (readFor === 0) return
  const before = advertised
  if (readFor === sub) {
    refreshed = true
    if (snapshot > 0) advertise(snapshot)
  }
  if (readFor !== sub && advertised !== before) badAdvance = true
  readFor = 0
  snapshot = 0
}

export function beginCycle() {
  if (!pending || receiving !== 0 || sub === 0) return
  pending = false
  retryOwed = false
  if (need || !connected || advertised > applied) {
    receiving = sub
    target = head
  }
  // A later state reply can mask a skipped startup pull. Observe admission itself.
  if (firstPull === "pending") firstPull = receiving === sub ? "started" : "skipped"
}

export function inbound(ok: boolean) {
  if (receiving === 0 || (!ok && failedOnce)) return
  if (ok) {
    applied = target
    if (receiving === sub) need = false
    if (sub === 2 && receiving === 1 && !need) staleApplied = true
  } else {
    failedOnce = true
    if (sub === receiving) retryOwed = true
  }
  receiving = 0
  target = 0
}

export function localChange() {
  if (local || sub === 0) return
  pending = true
  local = true
}

export function stop() {
  if (sub !== 1) return
  sub = 0
  connected = false
  refreshed = false
  pending = false
  retryOwed = false
}

export function restart() {
  if (sub !== 0) return
  sub = 2
  firstPull = "pending"
  need = true
  pending = true
}

export const settledReceive = () =>
  sub === 0 || !refreshed || receiving !== 0 || pending || retryOwed || applied === head
export const staleCallbacksIgnored = () => !badAdvance && !staleApplied
export const ordered = () => applied <= head && advertised <= head
export const startupPullAttempted = () => firstPull !== "skipped"
export const restartAdmitted = () => sub === 0 || receiving !== 0 || retryOwed || pending || !need
