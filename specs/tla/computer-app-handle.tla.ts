// Computer Use app handle: who has one. Two getApp calls of one session ask for one app, possibly under two of its
// names. Each can be cancelled, its answer can fail to reach the caller, the turn can end, and the handle can stop
// fitting its window at any moment.
// Models crates/omo-computer-session/src/apps/ (engine), packages/omo-computer-sdk/src/session.ts and apps.ts (delivery
// and turn), and the accept step of omo-computer-tool and the Senpi binding. What a use of the handle checks is in
// computer-app-handle-use.tla.ts.
//
// The engine serves one request at a time. The turn is the SDK's: the engine learns of a new one from the next getApp.
// Names starting with `truth` are what really happened. No guard reads them.
//
// Left out: an engine that refuses a release (the answer then names the app in `unreleased`), and time. A reservation
// ends in one step, when no call runs.

type Id = 1 | 2
type Phase =
  | "new"
  // In the engine.
  | "resolved"
  | "reserved"
  // In the SDK.
  | "answered"
  | "accepted"
  | "undelivered"
  // Settled.
  | "delivered"
  | "failed"

// The calls.
let phase: Record<Id, Phase> = { 1: "new", 2: "new" }
let cancelled: Record<Id, boolean> = { 1: false, 2: false }
let askedIn: Record<Id, 1 | 2> = { 1: 1, 2: 1 }

// The engine. The first call's handle is 1. The second call gets the same one while it fits, and else 2.
let engineTurn: 1 | 2 = 1
let known: Record<Id, boolean> = { 1: false, 2: false }
let isChanged = false
let handleOf: Record<Id, Id> = { 1: 1, 2: 2 }
let reserved = false
let before: Record<Id, boolean> = { 1: false, 2: false }

// The SDK: the turn and the handles its caller may use.
let turn: 1 | 2 = 1
let held: Record<Id, boolean> = { 1: false, 2: false }

let truthTurn: Record<Id, 1 | 2> = { 1: 1, 2: 1 }
let truthOwed: Record<Id, boolean> = { 1: false, 2: false }
let truthOwedEarlier = false
let usedAfterItsTurn = false

function isInEngine(id: Id): boolean {
  return phase[id] === "resolved" || phase[id] === "reserved"
}

function isIdle(): boolean {
  return !isInEngine(1) && !isInEngine(2)
}

/** The engine still counts the call among those answered with a handle. */
function isHolding(id: Id): boolean {
  return (
    phase[id] === "answered" || phase[id] === "accepted" || phase[id] === "undelivered" || phase[id] === "delivered"
  )
}

function isRunning(id: Id): boolean {
  return isInEngine(id) || (isHolding(id) && phase[id] !== "delivered")
}

function isSettled(): boolean {
  return !isRunning(1) && !isRunning(2)
}

// Whatever nobody reads any more goes back to its first value, so that equal situations are one state.
function fail(id: Id): void {
  phase[id] = "failed"
  cancelled[id] = false
  before[id] = false
  askedIn[id] = 1
  handleOf[id] = id
}

function forget(handle: Id): void {
  known[handle] = false
  truthTurn[handle] = 1
  if (handle === 1) isChanged = false
}

/** Another app behind the window, or another permission: the engine gives out a new handle for it. */
export function firstHandleStopsFitting(): void {
  if (!known[1] || isChanged) return
  isChanged = true
}

export function turnEnds(): void {
  if (turn === 2) return
  turn = 2
  held[1] = false
  held[2] = false
}

/** The session typed on the window by its ID, so it holds a reservation no call here made. */
export function earlierInputReserves(): void {
  if (phase[1] !== "new" || reserved) return
  reserved = true
  truthOwedEarlier = true
}

/** The grace of the last report is over. */
export function reservationEnds(): void {
  if (!isSettled() || !reserved) return
  reserved = false
  truthOwed[1] = false
  truthOwed[2] = false
  truthOwedEarlier = false
}

// --- apps.get in the engine ---

export function ask(id: Id): void {
  if (phase[id] !== "new" || !isIdle() || (id === 2 && phase[1] === "new")) return
  askedIn[id] = turn
  if (engineTurn !== turn) {
    engineTurn = turn
    forget(1)
    forget(2)
  }
  phase[id] = "resolved"
}

/** No consent, several windows that fit, or an app only the user can open. */
export function refuse(id: Id): void {
  if (phase[id] !== "resolved") return
  fail(id)
}

export function reserve(id: Id): void {
  if (phase[id] !== "resolved") return
  before[id] = reserved
  reserved = true
  phase[id] = "reserved"
}

export function observeFails(id: Id): void {
  if (phase[id] !== "reserved") return
  reserved = before[id]
  fail(id)
}

export function observe(id: Id): void {
  if (phase[id] !== "reserved") return
  const handle = id === 2 && known[1] && !isChanged ? 1 : id
  if (!known[handle]) truthTurn[handle] = askedIn[id]
  known[handle] = true
  handleOf[id] = handle
  phase[id] = "answered"
}

// --- Delivery in the SDK ---

export function cancel(id: Id): void {
  if (!isRunning(id) || phase[id] === "undelivered") return
  cancelled[id] = true
}

/** Everything that can still keep the answer from the caller: its size, the host's checks, the admission's release. */
export function accept(id: Id): void {
  if (phase[id] !== "answered") return
  phase[id] = "accepted"
}

/** The host refused the answer, or a later step of the chain failed or replaced its value. */
export function isNotAccepted(id: Id): void {
  if (phase[id] !== "answered") return
  phase[id] = "undelivered"
}

export function deliver(id: Id): void {
  if (phase[id] !== "accepted") return
  if (cancelled[id] || askedIn[id] !== turn) {
    phase[id] = "undelivered"
    return
  }
  held[handleOf[id]] = true
  truthOwed[id] = true
  before[id] = false
  phase[id] = "delivered"
}

/** apps.release: the handle goes when no other call was answered with it. */
export function giveBack(id: Id): void {
  if (phase[id] !== "undelivered" || !isIdle()) return
  const handle = handleOf[id]
  const other = id === 1 ? 2 : 1
  if (!(isHolding(other) && handleOf[other] === handle)) forget(handle)
  if (id === 1 && isHolding(2)) before[2] = before[1]
  else reserved = before[id]
  fail(id)
}

/** An engine that ignores a cancel is killed. A dead process locks nothing, so it reserves nothing. */
export function killEngine(id: Id): void {
  if (!isInEngine(id) || !cancelled[id]) return
  reserved = false
  truthOwedEarlier = false
  for (const call of [1, 2] as const) {
    if (phase[call] !== "new") fail(call)
    forget(call)
    held[call] = false
    truthOwed[call] = false
  }
}

/** The SDK's own check, before it sends anything to the engine. */
export function useHandle(handle: Id): void {
  if (!held[handle]) return
  if (truthTurn[handle] !== turn) usedAfterItsTurn = true
}

// --- Properties ---

export function noHandleIsUsedAfterItsTurn(): boolean {
  return !usedAfterItsTurn
}

export function aCancelledCallDeliversNothing(): boolean {
  return !(cancelled[1] && phase[1] === "delivered") && !(cancelled[2] && phase[2] === "delivered")
}

export function onlyADeliveredCallKeepsAReservation(): boolean {
  return !isSettled() || !reserved || truthOwed[1] || truthOwed[2] || truthOwedEarlier
}

export function anUndeliveredCallEndsNoOtherReservation(): boolean {
  return !isSettled() || reserved || !(truthOwed[1] || truthOwed[2] || truthOwedEarlier)
}

export function onlyADeliveredCallKeepsAHandle(): boolean {
  if (!isSettled()) return true
  const first = phase[1] === "delivered" || (phase[2] === "delivered" && handleOf[2] === 1)
  return (!known[1] || first) && (!known[2] || phase[2] === "delivered")
}

export function aHandleTheCallerHasIsKnownToTheEngine(): boolean {
  return (!held[1] || known[1]) && (!held[2] || known[2])
}
