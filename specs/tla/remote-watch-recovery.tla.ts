// #17201. A queued end and a failed state read compete to replace the same hold.
// One read failure on A, zero or one detach from A, then successful holds
// and successful state reads. The watch has already observed A's snapshot.
// A detach may race the read or the continuation. B's first live seq=1
// can arrive before the successful reply. The same B is pooled on re-hold.
// The peer may also retire the listing and supply a new key through locate.
let phase = 0 // 0 initial, 1 read, 2 failed result, 3 hold, 4 reply, 5 drain, 6 done
let held = 1
let next = 1
let detach = 0 // 1 transport, 2 departure, 3 permanent end
let pending = false
let loss = false
let losses = 0
let reads = 0
let resyncs = 0
let moved = false
let wrongHold = false
let lastSeq = 0
let fresh = false
let emitted = 0
let stopped = false
let terminal = false
let waits = 0

/** @fair */
export function begin(retrying: boolean) {
  if (phase !== 0) return
  phase = 1
  loss = retrying
  if (retrying) losses++
  reads++
}

export function endA(reason: 1 | 2 | 3) {
  if ((phase !== 1 && phase !== 2) || detach !== 0) return
  detach = reason
  pending = true
}

/** @fair */
export function rejectRead() {
  if (phase !== 1) return
  phase = 2
}

function lose() {
  if (!loss) losses++
  loss = true
}

/** @fair */
export function handleFailure() {
  if (phase !== 2) return
  if (pending) {
    if (detach === 1) waits++
    phase = 5
    return
  }
  lose()
  waits++
  held = 0
  next = 2
  phase = 3
}

/** @fair */
export function hold() {
  if (phase !== 3) return
  held = next
  // Replaying B's history positions the watch past B's queued live seq.
  lastSeq = held === 2 && fresh ? 1 : 0
  reads++
  phase = 4
}

export function sendLive() {
  if (phase !== 4 || held !== 2 || fresh) return
  fresh = true
}

/** @fair */
export function resolveRead() {
  if (phase !== 4) return
  loss = false
  resyncs++
  phase = 5
}

/** @fair */
export function drain() {
  if (phase !== 5) return
  if (pending) {
    pending = false
    if (held !== 1) wrongHold = true
    held = 0
    if (detach === 3) {
      terminal = true
      phase = 6
      return
    }
    if (detach === 2) moved = true
    else lose()
    next = moved ? 3 : 2
    phase = 3
    return
  }
  if (fresh && lastSeq < 1) emitted++
  phase = 6
}

export function stop() {
  if (phase === 0 || phase === 6) return
  stopped = true
  held = 0
  pending = false
  phase = 6
}

export const releaseOnlyOwnHold = () => !wrongHold
export const oneLoss = () => losses <= 1
export const oneResync = () => resyncs <= 1
export const oneReplacementRead = () => reads <= 2
export const keepFirstLiveRecord = () => phase !== 6 || stopped || terminal || !fresh || emitted === 1
export const departByDurableId = () => phase !== 6 || stopped || detach !== 2 || (moved && held === 3)
export const noReopenAfterPermanentEnd = () =>
  phase !== 6 || stopped || detach !== 3 || (terminal && held === 0 && reads === 1)
export const liveReadBacksOff = () => phase !== 6 || stopped || detach >= 2 || waits === 1
export const noHoldAfterStop = () => !stopped || held === 0
/** @eventually */
export const queueSettles = () => phase === 6
