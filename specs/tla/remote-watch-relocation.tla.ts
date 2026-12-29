// #17201. SessionWatch after session_replaced and successful relocation. The new
// hold may detach before the first read, during the read or after a reply.
// Up to two transport ends, one transient failure, one success followed
// by one ordinary snapshot or SESSION_GONE. No further engine move. A
// second locate, if attempted after SESSION_GONE, finds no listing.
// Fairness assumes the queue drains, holds finish and the device replies.
let phase = 0 // 0 held, 1 reading, 2 failed, 3 draining end, 4 final
let pending = false
let detaches = 0
let failure = false
let reason = 1 // pending session_replaced
let initialRead = true // first call or its retry, before a queued detach takes over
let reports = 0
let flags = 0
let repeatedLocate = false
let ended = 0 // 1 replaced, 2 closed, 3 stopped
let badReason = false
let wrongFlag = false

export function disconnect() {
  if (phase >= 3 || pending || detaches >= 2) return
  pending = true
  detaches++
}

/** @fair */
export function begin() {
  if (phase !== 0) return
  phase = pending ? 3 : 1
}

// Outcomes are 0 for a snapshot, 1 for a failed read and 2 for SESSION_GONE.
/** @fair */
export function reply(outcome: 0 | 1 | 2) {
  if (phase !== 1) return
  const restarted = reason === 1
  if (outcome === 1 || (outcome === 2 && pending)) {
    if (failure) return
    failure = true
    phase = 2
    return
  }
  if (outcome === 2) {
    if (!restarted) repeatedLocate = true
    ended = restarted ? reason : 2
    if ((reports === 0 ? 1 : 2) !== ended) badReason = true
    phase = 4
    return
  }
  if ((reports === 0) !== restarted || (initialRead && !restarted)) wrongFlag = true
  if (restarted) flags++
  reports++
  reason = 0
  initialRead = false
  phase = reports === 2 ? 4 : pending ? 3 : 0
}

/** @fair */
export function retry() {
  if (phase !== 2) return
  phase = pending ? 3 : 0
}

/** @fair */
export function drain() {
  if (phase !== 3) return
  pending = false
  initialRead = false
  phase = 0
}

export function stop() {
  if (phase === 4) return
  ended = 3
  phase = 4
}

export const restartOnFirstSuccess = () => !wrongFlag
export const reportOnce = () => flags <= 1
export const keepDepartureReason = () => !badReason
export const noLookupLoop = () => reports !== 0 || !repeatedLocate
export const stopIsTerminal = () => ended !== 3 || phase === 4
/** @eventually */
export const settled = () => phase === 4
