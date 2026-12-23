// Computer Use observation context. One caller reads one window up to three times while its context can be
// compacted at any point, also while a read is running.
// Models packages/omo-computer-sdk/src/context.ts and session.ts over crates/omo-computer-session/src/diff.rs.
//
// `seen` is the truth: the snapshots the caller's context still holds. `base` and `ref` are what the SDK
// believes. The caller may name any earlier snapshot or ref, because its own variables survive a compaction.

type Generation = 0 | 1 | 2 | 3

let latest: Generation = 0
let seen1 = false
let seen2 = false
let seen3 = false
let base1 = false
let base2 = false
let base3 = false
let ref1 = false
let ref2 = false
let ref3 = false

// The read whose value the caller does not have yet: its generation and, for a diff, its baseline.
let reading: Generation = 0
let against: Generation = 0
// The newest generation read before the elements last changed their order.
let orderedAfter: Generation = 0

let diffWithoutBaseline = false
let diffAcrossReorder = false
let staleRefSent = false

function mint(): Generation {
  if (latest === 0) return 1
  if (latest === 1) return 2
  return 3
}

/** The engine answers a diff only when the survivors kept their order. */
function read(since: Generation): void {
  latest = mint()
  reading = latest
  against = since > orderedAfter ? since : 0
  if (against !== 0 && against <= orderedAfter) diffAcrossReorder = true
}

export function observe(): void {
  if (reading !== 0 || latest === 3) return
  read(0)
}

export function observeSinceFirst(): void {
  if (reading !== 0 || latest < 1 || latest === 3) return
  read(base1 ? 1 : 0)
}

export function observeSinceSecond(): void {
  if (reading !== 0 || latest !== 2) return
  read(base2 ? 2 : 0)
}

export function reorder(): void {
  if (reading !== 0 || orderedAfter === latest) return
  orderedAfter = latest
}

export function compact(): void {
  if (latest === 0) return
  seen1 = false
  seen2 = false
  seen3 = false
  base1 = false
  base2 = false
  base3 = false
  ref1 = false
  ref2 = false
  ref3 = false
}

/** The caller gets the value. A diff that lost its baseline on the way is read again in full first. */
export function returnRead(): void {
  if (reading === 0) return
  if (against === 1 && !base1) against = 0
  if (against === 2 && !base2) against = 0
  if (against === 1 && !seen1) diffWithoutBaseline = true
  if (against === 2 && !seen2) diffWithoutBaseline = true
  if (reading === 1) {
    seen1 = true
    base1 = true
    ref1 = true
  } else if (reading === 2) {
    seen2 = true
    base2 = true
    ref2 = true
  } else {
    seen3 = true
    base3 = true
    ref3 = true
  }
  reading = 0
  against = 0
}

/** The cell failed, or the read was not the last step of a chain: its value never reaches the caller. */
export function dropRead(): void {
  if (reading === 0) return
  reading = 0
  against = 0
}

export function useFirstRef(): void {
  if (!ref1) return
  if (!seen1) staleRefSent = true
}

export function useSecondRef(): void {
  if (!ref2) return
  if (!seen2) staleRefSent = true
}

export function useThirdRef(): void {
  if (!ref3) return
  if (!seen3) staleRefSent = true
}

export function everyDiffHasItsBaseline(): boolean {
  return !diffWithoutBaseline
}

export function noDiffSpansAReorder(): boolean {
  return !diffAcrossReorder
}

export function noStaleRefIsSent(): boolean {
  return !staleRefSent
}

export function theSdkNeverClaimsMoreThanTheCallerHas(): boolean {
  return (!base1 || seen1) && (!base2 || seen2) && (!base3 || seen3)
}
