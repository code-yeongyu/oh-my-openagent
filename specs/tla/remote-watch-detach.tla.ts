// #17412. One shared detach promise, excluding the pool's own eviction reaction.
// A may release, then re-hold as next. B is independent. Only microtasks are fair.
// A queue push is the observation boundary; the queue does not run handlers inline.
type Hold = "a" | "b" | "next"
let live = { a: false, b: false, next: false }
let listening = { a: false, b: false, next: false }
let deferred = { a: false, b: false, next: false }
let queued = { a: 0, b: 0, next: 0 }
let released = false
let atRelease = 0
let reason = 0 // 0 pending, 1 or 2 distinct end reasons
let cached = 0
let waiting = false
let registrations = 0
let joins = 0
let pushes = 0
let duplicate = false

export function subscribe(i: Hold) {
  if (live[i] || (i === "a" && released) || (i === "next" && !released)) return
  live = { ...live, [i]: true }
  joins++
  if (cached !== 0) {
    deferred = { ...deferred, [i]: true }
    return
  }
  if (!waiting) {
    registrations++
    waiting = true
  }
  listening = { ...listening, [i]: true }
}

export function releaseA() {
  if (!live.a) return
  atRelease = queued.a
  released = true
  live = { ...live, a: false }
  listening = { ...listening, a: false }
}

export function settle(end: 1 | 2) {
  if (reason === 0) reason = end
}

function enqueue(i: Hold) {
  if (!live[i]) return
  if (queued[i] !== 0) duplicate = true
  queued = { ...queued, [i]: cached }
  pushes++
}

/** @fair */
export function fanout() {
  if (!waiting || reason === 0) return
  waiting = false
  cached = reason
  if (listening.a) enqueue("a")
  if (listening.b) enqueue("b")
  if (listening.next) enqueue("next")
  listening = { a: false, b: false, next: false }
}

/** @fair */
export function replay(i: Hold) {
  if (!deferred[i]) return
  deferred = { ...deferred, [i]: false }
  enqueue(i)
}

export const oneReaction = () => registrations <= 1
export const noReleasedListenerRetained = () => !released || !listening.a
export const keepLiveListeners = () =>
  cached !== 0 || ((!live.a || listening.a) && (!live.b || listening.b) && (!live.next || listening.next))
export const fanoutClearsListeners = () => cached === 0 || (!listening.a && !listening.b && !listening.next)
export const noStaleEnd = () => !released || queued.a === atRelease
export const atMostOnce = () => !duplicate
export const originalReason = () =>
  (pushes === 0 || reason !== 0) &&
  (queued.a === 0 || queued.a === reason) &&
  (queued.b === 0 || queued.b === reason) &&
  (queued.next === 0 || queued.next === reason)
/** @always */
export const neverInline = (before: { joins: number; pushes: number }) =>
  joins === before.joins || pushes === before.pushes

const _drained = () =>
  !waiting &&
  !deferred.a &&
  !deferred.b &&
  !deferred.next &&
  (!live.a || queued.a === reason) &&
  (!live.b || queued.b === reason) &&
  (!live.next || queued.next === reason)
/** @leadsTo _drained */
export const settled = () => reason !== 0
