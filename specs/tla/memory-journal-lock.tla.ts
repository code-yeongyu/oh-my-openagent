// #17803 memory journal lock: one directory kernel guard serializes new contenders; old contenders ignore it.
// Base: new writers never overlap even when an old writer unlinks a fresh lock; new reclaim never removes a live new lock.
// Faults:
//  - GUARD_ON_CLAIM=false (old ownerless protocol): contender B enters while A's opened-empty lock is still being written.
//  - GUARD_ON_RECLAIM=false (old read-recheck-unlink): B's confirmed stale snapshot removes A's fresh live lock.
const GUARD_ON_CLAIM = true
const GUARD_ON_RECLAIM = true

type NewState = "idle" | "waiting" | "acquiring" | "opening" | "ready" | "inside" | "done" | "dead"
type OldState = "idle" | "inside" | "done" | "dead"

// Kernel directory flock owner: 0 free, 1 first new contender, 2 second new contender.
let guard: 0 | 1 | 2 = 0
// state.lock path contents. "empty" is a creator between open and write; owner states are written payloads.
let file: "absent" | "empty" | "A" | "B" | "O" = "O"
let aState: NewState = "idle"
let bState: NewState = "idle"
let oState: OldState = "dead"
let emptyOld = false
let aConfirmed = false
let bConfirmed = false
let liveStolen = false

const own = (second: boolean): 1 | 2 => (second ? 2 : 1)
const actorFile = (second: boolean) => (second ? "B" : "A")
const stateOf = (second: boolean): NewState => (second ? bState : aState)
const setState = (second: boolean, next: NewState) => {
  if (second) bState = next
  else aState = next
}
const hasGuard = (second: boolean): boolean => (GUARD_ON_CLAIM ? guard === own(second) : true)

function fileStale(): boolean {
  if (file === "empty") return emptyOld
  if (file === "A") return aState === "dead"
  if (file === "B") return bState === "dead"
  if (file === "O") return oState === "dead"
  return false
}

function fileLive(): boolean {
  if (file === "empty") return !emptyOld
  if (file === "A") return aState !== "dead"
  if (file === "B") return bState !== "dead"
  if (file === "O") return oState !== "dead"
  return false
}

function fileLiveNew(): boolean {
  return (file === "A" && aState !== "dead") || (file === "B" && bState !== "dead")
}

export function timePasses() {
  if (file === "empty") emptyOld = true
}

export function takeGuard(second: boolean) {
  const current = stateOf(second)
  if (current !== "idle" && current !== "waiting") return
  if (GUARD_ON_CLAIM && guard !== 0) return
  if (GUARD_ON_CLAIM) guard = own(second)
  setState(second, "acquiring")
}

export function openLock(second: boolean) {
  if (stateOf(second) !== "acquiring" || !hasGuard(second)) return
  if (file !== "absent") return
  file = "empty"
  emptyOld = false
  setState(second, "opening")
}

export function writeOwner(second: boolean) {
  if (stateOf(second) !== "opening" || !hasGuard(second)) return
  // A creator writes through its already-open fd even if an old contender unlinked the path.
  if (file === "empty") {
    file = actorFile(second)
    emptyOld = false
  }
  setState(second, "ready")
}

export function enter(second: boolean) {
  if (stateOf(second) !== "ready" || !hasGuard(second)) return
  setState(second, "inside")
}

export function releaseLock(second: boolean) {
  if (stateOf(second) !== "inside" || !hasGuard(second)) return
  // Release unlinks only its own path inode (nlink check); an old contender's replacement stays.
  if (file === actorFile(second)) file = "absent"
  if (GUARD_ON_CLAIM) guard = 0
  setState(second, "done")
}

export function waitForLiveOwner(second: boolean) {
  if (stateOf(second) !== "acquiring" || !hasGuard(second)) return
  if (!fileLive()) return
  if (GUARD_ON_CLAIM) guard = 0
  setState(second, "waiting")
}

export function snapshotStale(second: boolean) {
  const current = stateOf(second)
  if (
    !(GUARD_ON_RECLAIM
      ? current === "acquiring"
      : current === "idle" || current === "waiting" || current === "acquiring")
  )
    return
  if (GUARD_ON_RECLAIM && !hasGuard(second)) return
  if (!fileStale()) return
  if (second) bConfirmed = false
  else aConfirmed = false
}

// The old read-recheck-unlink protocol re-reads the same bytes before confirming the removal.
export function confirmStale(second: boolean) {
  const current = stateOf(second)
  if (
    !(GUARD_ON_RECLAIM
      ? current === "acquiring"
      : current === "idle" || current === "waiting" || current === "acquiring")
  )
    return
  if (GUARD_ON_RECLAIM && !hasGuard(second)) return
  if (!fileStale()) return
  if (second) bConfirmed = true
  else aConfirmed = true
}

export function reclaimUnlink(second: boolean) {
  const confirmed = second ? bConfirmed : aConfirmed
  if (!confirmed) return
  const current = stateOf(second)
  if (GUARD_ON_RECLAIM && (current !== "acquiring" || !hasGuard(second))) return
  if (fileLiveNew()) liveStolen = true
  if (file !== "absent") file = "absent"
  if (second) bConfirmed = false
  else aConfirmed = false
  if (current === "acquiring") {
    if (guard === own(second)) guard = 0
    setState(second, "waiting")
  }
}

export function crashNew(second: boolean) {
  const current = stateOf(second)
  if (current === "idle" || current === "done" || current === "dead") return
  if (guard === own(second)) guard = 0
  setState(second, "dead")
}

// The old contender ignores the directory flock and its stale reclaimer may unlink any fresh lock.
export function oldClaim() {
  if (oState !== "idle") return
  if (file !== "absent" && !fileStale()) return
  if (file !== "absent") file = "absent"
  file = "O"
  oState = "inside"
}

export function oldRelease() {
  if (oState !== "inside") return
  if (file === "O") file = "absent"
  oState = "done"
}

export function oldCrash() {
  if (oState === "idle") return
  if (oState === "inside") {
    oState = "dead"
    return
  }
  if (oState !== "dead") oState = "dead"
}

export function oldUnsafeUnlink() {
  if (oState !== "idle") return
  if (file === "A" || file === "B" || file === "O") file = "absent"
}

export const atMostOneNewWriter = () => !(aState === "inside" && bState === "inside")
export const reclaimNeverRemovesLiveNewLock = () => !liveStolen
export const newWriterHoldsDirectoryGuard = () =>
  !GUARD_ON_CLAIM ||
  ((!(aState === "inside" || aState === "ready" || aState === "opening" || aState === "acquiring") || guard === 1) &&
    (!(bState === "inside" || bState === "ready" || bState === "opening" || bState === "acquiring") || guard === 2))
