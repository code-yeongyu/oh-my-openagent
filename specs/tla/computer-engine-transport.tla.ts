// Computer Use engine transport. Two calls share one engine process that serves one request at a time,
// possibly behind an earlier caller.
// Models packages/omo-computer-sdk/src/engine.ts (Connection) over child-process.ts.
//
// The engine may answer after its caller cancelled. That reply says what the input did, so it settles
// the call as cancelled and never as a result. A killed process is only gone once its exit is observed.

type Id = 1 | 2
type Call = "new" | "queued" | "sent" | "result" | "cancelled" | "uncertain" | "unsent"

let first: Call = "new"
let second: Call = "new"
let active: 0 | Id = 0
// An earlier caller's request, so that both calls can wait in the queue.
let earlier = false
let cancelledFirst = false
let cancelledSecond = false
let ended = false
let killed = false
let running = true
let closeRequested = false
let closed = false
// What the engine was given, and whose audit ID each settled result carries.
let sentSecond = false
let auditFirst: 0 | Id = 0
let auditSecond: 0 | Id = 0
let overtook = false
let sentAfterCancel = false

function send(id: Id): void {
  if (id === 1 ? cancelledFirst : cancelledSecond) sentAfterCancel = true
  if (id === 2 && (first === "queued" || first === "sent")) overtook = true
  active = id
  if (id === 1) first = "sent"
  else {
    second = "sent"
    sentSecond = true
  }
}

function sendNext(): void {
  if (earlier || active !== 0 || ended) return
  if (first === "queued") send(1)
  else if (second === "queued") send(2)
}

function rejectQueue(): void {
  if (first === "queued") first = "unsent"
  if (second === "queued") second = "unsent"
}

export function earlierCallRuns(): void {
  if (first !== "new" || earlier || ended) return
  earlier = true
}

export function earlierCallReplies(): void {
  if (!earlier || !running || killed) return
  earlier = false
  sendNext()
}

export function submitFirst(): void {
  if (first !== "new") return
  first = ended ? "unsent" : "queued"
  sendNext()
}

export function submitSecond(): void {
  if (first === "new" || second !== "new") return
  second = ended ? "unsent" : "queued"
  sendNext()
}

export function cancelFirst(): void {
  if (cancelledFirst || (first !== "queued" && first !== "sent")) return
  cancelledFirst = true
  if (first === "queued") first = "unsent"
}

export function cancelSecond(): void {
  if (cancelledSecond || (second !== "queued" && second !== "sent")) return
  cancelledSecond = true
  if (second === "queued") second = "unsent"
}

export function reply(): void {
  if (active === 0 || !running || killed) return
  const id = active
  active = 0
  if (id === 1) {
    first = cancelledFirst ? "cancelled" : "result"
    auditFirst = id
  } else {
    second = cancelledSecond ? "cancelled" : "result"
    auditSecond = id
  }
  sendNext()
}

export function cancelGraceExpires(): void {
  if (!(active === 1 && cancelledFirst) && !(active === 2 && cancelledSecond)) return
  ended = true
  killed = true
}

/** A malformed, oversized or unmatched line. */
export function protocolFault(): void {
  if (!running || killed) return
  ended = true
  killed = true
}

export function close(): void {
  if (closeRequested) return
  closeRequested = true
  ended = true
  rejectQueue()
}

export function closeGraceExpires(): void {
  if (!closeRequested || !running) return
  killed = true
}

/** The engine exits by itself, after its input ends or because it was killed. */
export function exit(): void {
  if (!running) return
  running = false
  earlier = false
  ended = true
  if (active === 1) first = cancelledFirst ? "cancelled" : "uncertain"
  if (active === 2) second = cancelledSecond ? "cancelled" : "uncertain"
  active = 0
  rejectQueue()
}

export function closeResolves(): void {
  if (!closeRequested || running) return
  closed = true
}

export function requestsKeepTheirOrder(): boolean {
  return !overtook
}

export function cancelledCallNeverCompletes(): boolean {
  return !(cancelledFirst && first === "result") && !(cancelledSecond && second === "result")
}

export function cancelledQueuedCallIsNeverSent(): boolean {
  return !sentAfterCancel
}

export function unsentMeansTheEngineNeverSawIt(): boolean {
  return !(second === "unsent" && sentSecond)
}

export function resultCarriesItsOwnAuditId(): boolean {
  return (first !== "result" || auditFirst === 1) && (second !== "result" || auditSecond === 2)
}

export function exitSettlesEveryCall(): boolean {
  if (running) return true
  return first !== "queued" && first !== "sent" && second !== "queued" && second !== "sent"
}

export function closeLeavesNoOrphan(): boolean {
  return !closed || !running
}
