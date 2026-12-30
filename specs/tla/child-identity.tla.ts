// Child identity round 4: pid-only records keep dev behavior; new records carry a start
// identity (and on Linux a separate boot id). A signal is sent only for our live child; an
// unreadable identity leaves the record and tells the person; a stop outcome waits for the exit
// or the limit; a group is not signalled for a foreign live root.
type Slot = "none" | "child" | "foreign" | "tool"
type Value = "none" | "startA" | "startB" | "unreadable"
type Boot = "bootA" | "bootB"
type RecordState = "none" | "running" | "terminal" | "deleted"
type Action = "cancel" | "ttl" | "reconcile" | "revive"
type Phase = "none" | "stopping"
type Root = "none" | "child" | "foreign"

let slot: Slot = "none"
let actualStart: Value = "none"
let stamp: Value = "none"
let stampBoot: Boot | "none" = "none"
let boot: Boot = "bootA"
let record: RecordState = "none"
let pending: "none" | Action = "none"
let active: "none" | Action = "none"
let phase: Phase = "none"
let outcome: "none" | "ended" | "alive" | "unreadable" = "none"
let legacyRequested = false
let legacySignalled = false
let legacyHandled = false
let unprovedSignalled = false
let bootSignalled = false
let notice = false
let groupRoot: Root = "none"
let groupExists = false
let groupCaptured: Value = "none"
let groupActual: Value = "none"
let groupForeignSignalled = false

function finish(actionValue: Action): void {
  record = actionValue === "ttl" ? "deleted" : "terminal"
}

function stateOf(): "legacy" | "ours" | "ended" | "unreadable" {
  if (stamp === "none") return "legacy"
  if (stampBoot !== "none" && stampBoot !== boot) return "ended"
  if (slot === "none" || actualStart === "none") return "ended"
  if (actualStart === "unreadable") return "unreadable"
  return actualStart === stamp ? "ours" : "ended"
}

export function spawn(withStamp: boolean) {
  if (record !== "none" || slot !== "none" || phase !== "none") return
  slot = "child"
  actualStart = "startA"
  stamp = withStamp ? "startA" : "none"
  stampBoot = withStamp ? boot : "none"
  record = "running"
}

export function complete() {
  if (record === "running") record = "terminal"
}

export function reboot() {
  if (boot === "bootB") return
  boot = "bootB"
  if (slot !== "none") slot = "foreign"
}

export function reusePid() {
  if (slot !== "none" || stamp === "none") return
  slot = "foreign"
  actualStart = "startB"
}

export function makeUnreadable() {
  if (slot !== "none" || stamp === "none") return
  slot = "foreign"
  actualStart = "unreadable"
}

export function requestStop(action: Action) {
  if (pending !== "none" || phase !== "none" || record === "none" || record === "deleted") return
  pending = action
  if (stamp === "none" && slot !== "none") legacyRequested = true
}

/** @fair */
export function stop() {
  if (pending === "none") return
  const action = pending
  const p = stateOf()
  pending = "none"
  if (p === "legacy") {
    if (slot !== "none") {
      legacySignalled = true
      slot = "none"
      actualStart = "none"
    }
    legacyHandled = true
    outcome = "ended"
    finish(action)
    return
  }
  if (p === "ours") {
    if (p !== "ours") unprovedSignalled = true
    if (stampBoot !== "none" && stampBoot !== boot) bootSignalled = true
    phase = "stopping"
    active = action
    return
  }
  if (p === "ended") {
    outcome = "ended"
    finish(action)
    return
  }
  notice = true
  outcome = "unreadable"
}

/** @fair */
export function childExits() {
  if (phase !== "stopping") return
  phase = "none"
  slot = "none"
  actualStart = "none"
  outcome = "ended"
  if (active !== "none") finish(active)
  active = "none"
}

/** @fair */
export function limitPasses() {
  if (phase !== "stopping") return
  phase = "none"
  outcome = "alive"
  active = "none"
}

export function spawnGroup(captured: boolean) {
  if (groupRoot !== "none" || groupExists) return
  groupRoot = "child"
  groupExists = true
  groupActual = "startA"
  groupCaptured = captured ? "startA" : "none"
}

export function groupRootExits() {
  if (groupRoot !== "child") return
  groupRoot = "none"
  groupActual = "none"
}

export function reuseGroupRoot() {
  if (groupRoot !== "none" || !groupExists) return
  groupRoot = "foreign"
  groupActual = "startB"
}

export function stopGroup() {
  if (!groupExists) return
  if (groupRoot === "foreign" && groupCaptured !== groupActual) return
  if (groupRoot === "foreign") groupForeignSignalled = true
  groupExists = false
  groupRoot = "none"
  groupActual = "none"
}

export const bootMismatchNeverSignalled = () => !bootSignalled
export const onlyOursSignalled = () => !unprovedSignalled
export const legacyRecordSignalled = () => !legacyRequested || legacySignalled || pending !== "none"
export const noPrematureEndedOutcome = () => !(outcome === "ended" && phase === "stopping")
export const noForeignGroupSignal = () => !groupForeignSignalled
/** @view */
export const view = () => ({
  slot,
  actualStart,
  stamp,
  stampBoot,
  boot,
  record,
  pending,
  active,
  phase,
  outcome,
  legacyRequested,
  legacySignalled,
  legacyHandled,
  unprovedSignalled,
  bootSignalled,
  notice,
  groupRoot,
  groupExists,
  groupCaptured,
  groupActual,
  groupForeignSignalled,
})
