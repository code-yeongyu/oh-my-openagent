// #17427: sdk-daemon.js, stop --all --wait. One inventory row before
// the directory-wide confirmation modeled by omo-native-wait.
// inventoryValid includes list exit, shape and required non-TUI ownership
// fields. A missing socket here is null; malformed addresses fail validation.
// The non-wait path is outside this model.
type Phase = "list" | "invalid" | "skip" | "stop" | "already" | "refused" | "wait" | "drained" | "timeout"
type Stop = "accepted" | "unknown_owner" | "drain_unsupported" | "other_failure"
type Status = "ok" | "unreachable" | "invalid"

let phase: Phase = "list"
let complete = false
let terminal = false
let hasSocket = false
let reachable = false
let owned = false
let reply: Stop = "accepted"
let polls = 0
let valid = false
let alive = false
let claimed = false
let expired = false

/** @fair */
export function list(
  inventoryValid: boolean,
  tui: boolean,
  socket: boolean,
  online: boolean,
  generation: boolean,
  claims: boolean,
) {
  if (phase !== "list") return
  complete = inventoryValid
  terminal = tui
  hasSocket = socket
  reachable = online
  owned = generation || claims
  if (!complete || (!tui && !socket && (online || generation || claims))) phase = "invalid"
  else if (tui || (!online && !generation && !claims)) phase = "skip"
  else phase = "stop"
}

// Nonzero stop exits carry a refusal reason or fall into other_failure.
/** @fair */
export function request(result: Stop) {
  if (phase !== "stop") return
  reply = result
  if (result === "accepted") phase = "wait"
  else if (!owned) phase = "already"
  else if (result === "other_failure") phase = "refused"
  else phase = "wait"
}

// Collapse elapsed time to a budget of at most two samples. A slow call
// can consume the remaining budget; a late sample cannot prove release.
// Invalid includes incomplete JSON or a command exit other than 0 or 3.
/** @fair */
export function poll(status: Status, generation: boolean, claims: boolean, pastDeadline: boolean) {
  if (phase !== "wait") return
  expired = pastDeadline || polls === 2
  if (expired) {
    phase = "timeout"
    return
  }
  polls++
  valid = status !== "invalid"
  alive = generation
  claimed = claims
  if (valid && !generation && !claims) phase = "drained"
}

export const inventoryBeforeDispatch = () =>
  phase === "list" || (phase === "invalid") === (!complete || (!terminal && !hasSocket && (reachable || owned)))
export const targetOnlyOwnedOrReachable = () =>
  phase === "list" || phase === "invalid" || (phase !== "skip") === (!terminal && hasSocket && (reachable || owned))
export const alreadyNeedsEmptyListing = () => (phase === "already") === (!owned && reply !== "accepted")
export const hardRefusalStops = () => (phase === "refused") === (owned && reply === "other_failure")
export const requiresEvidence = () => phase !== "drained" || (polls > 0 && valid && !alive && !claimed)
export const emptyReportEndsWait = () => !valid || alive || claimed || phase === "drained"
export const deadlineStopsPolling = () => polls <= 2 && expired === (phase === "timeout")
/** @eventually */
export const settles = () => phase !== "list" && phase !== "stop" && phase !== "wait"
