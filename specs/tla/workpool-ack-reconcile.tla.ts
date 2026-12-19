// One parked worker, a sibling and a possible second assignment. Close can
// race with any admission. A lost worker acknowledgement can be resolved by
// a durable yield. The parent accepts one offer per generation and may ack
// it later. Cancellation starts a new generation.
let key = "queued"
let sibling = "absent"
let next = "absent"
let worker = "parked"
let epoch = 0
let marker = false
let durableYield = "none"
let boundNext = false
let closed = false
let generation = 1
let offerCount = 0
let offered = "none"
let offeredSibling = "none"
let offeredNext = "none"
let acked = false

function flush() {
  if (!closed || offerCount !== 0) return
  if (key === "queued" || key === "assigned" || sibling === "queued" || next === "queued" || next === "assigned") return
  if (generation === 1 && key === "uncertain" && worker === "busy" && epoch === 1) return
  offered = key
  offeredSibling = sibling
  offeredNext = next
  offerCount++
}

export function submitSibling() {
  if (closed || sibling !== "absent") return
  sibling = "queued"
}

export function finishSibling(rejected: boolean) {
  if (sibling !== "queued") return
  sibling = rejected ? "refused" : "completed"
  flush()
}

export function close() {
  if (closed) return
  closed = true
  flush()
}

export function refuseFirst() {
  if (key !== "queued") return
  key = "refused"
  worker = "removed"
  flush()
}

export function resumeFirst(ackLost: boolean) {
  if (key !== "queued") return
  worker = "busy"
  epoch = 1
  marker = ackLost
  key = ackLost ? "uncertain" : "assigned"
}

export function acceptYield(typedError: boolean) {
  if (generation !== 1 || epoch !== 1 || worker !== "busy" || durableYield !== "none") return
  durableYield = typedError ? "worker_error" : "completed"
  if (!marker) key = durableYield
  // The item_result event can precede reconciliation at worker idle.
  flush()
}

export function settleFirst() {
  if (generation !== 1 || epoch !== 1 || worker !== "busy") return
  if (durableYield !== "none") key = durableYield
  else if (!marker) key = "missing"
  worker = "idle"
  flush()
}

export function enqueueNext() {
  if (closed || worker !== "idle" || next !== "absent") return
  next = "queued"
}

export function reuseAfterCompletion() {
  if (next !== "queued" || worker !== "idle") return
  if (marker) {
    worker = "removed"
    next = "worker_not_continuable"
    flush()
    return
  }
  boundNext = true
  epoch = 2
  worker = "busy"
  next = "assigned"
}

export function finishNext(yields: boolean) {
  if (generation !== 1 || next !== "assigned" || worker !== "busy") return
  next = yields ? "completed" : "missing"
  worker = "idle"
  flush()
}

export function acknowledge() {
  if (offerCount !== 1 || acked) return
  acked = true
}

export function cancel() {
  if (generation !== 1) return
  generation = 2
  closed = true
  if (key === "queued" || key === "assigned") key = "cancelled"
  if (sibling === "queued") sibling = "cancelled"
  if (next === "queued" || next === "assigned") next = "cancelled"
  offerCount = 0
  acked = false
  flush()
}

export const finalResultOffered = () =>
  !closed ||
  (generation === 1 && worker === "busy") ||
  key === "queued" ||
  sibling === "queued" ||
  next === "queued" ||
  offerCount > 0
export const acceptedYieldSurvives = () =>
  !acked || generation !== 1 || durableYield === "none" || worker === "busy" || offered === durableYield
export const siblingAndNextAgree = () => !acked || (offeredSibling === sibling && offeredNext === next)
export const unresolvedBatchNeverReplayed = () => !marker || (epoch === 1 && !boundNext)
export const offerIsComplete = () =>
  offerCount === 0 ||
  (closed &&
    offered !== "queued" &&
    offered !== "assigned" &&
    offeredSibling !== "queued" &&
    offeredNext !== "queued" &&
    offeredNext !== "assigned")
export const oneOfferPerGeneration = () => offerCount <= 1
