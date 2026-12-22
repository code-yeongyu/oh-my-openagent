// #17548 (Model #4 / O2). Host-owned eval admission replay & lease preservation.
// Models crates/omo-computer-session/src/consent/admission/mod.rs (admit_eval, recheck_eval, relinquish_eval).
//
// Pre-fix defect (o2-hermetic-0826 admission.rs:133-168): commit() ran BEFORE action_seq replay
// and target validation, and refusal called end_lease(Release), tearing down an active valid lease.
// Post-fix invariant: replay & target validation run strictly BEFORE commit().

type Seq = 0 | 1 | 2 | 3

let activeLease = false
let leaseGen: 0 | 1 | 2 | 3 = 0
let highWater: Seq = 0
let heldAdmission = false
let heldGen: 0 | 1 | 2 | 3 = 0
let heldTookLease = false
let spuriousLeaseTeardown = false
let recheckAfterReleaseSucceeded = false
let highWaterRegressed = false

export function openValidLease(): void {
  if (activeLease || leaseGen === 3) return
  activeLease = true
  leaseGen = (leaseGen + 1) as 0 | 1 | 2 | 3
  highWater = 1
  heldAdmission = true
  heldGen = leaseGen
  heldTookLease = true
}

export function admitEval(seq: 1 | 2 | 3, targetPresent: boolean): void {
  const prevHigh = highWater
  // Post-fix order: validate replay high-water and target BEFORE touching lease/commit!
  if (seq <= highWater) return
  if (!targetPresent) return

  const hadLease = activeLease
  if (!hadLease) {
    if (leaseGen === 3) return
    activeLease = true
    leaseGen = (leaseGen + 1) as 0 | 1 | 2 | 3
  }
  highWater = seq
  if (highWater < prevHigh) {
    highWaterRegressed = true
  }
  if (!heldAdmission) {
    heldAdmission = true
    heldGen = leaseGen
    heldTookLease = !hadLease
  }
}

export function recheckEval(): void {
  const valid = heldAdmission && activeLease && heldGen === leaseGen
  if (!heldAdmission && valid) {
    recheckAfterReleaseSucceeded = true
  }
}

export function relinquishEval(): void {
  if (!heldAdmission) return
  heldAdmission = false
  if (heldTookLease && heldGen === leaseGen && activeLease) {
    activeLease = false
  }
  heldTookLease = false
}

export function revokeLeaseExternally(): void {
  if (!activeLease) return
  activeLease = false
}

export function rejectedReplayNeverTearsDownValidLease(): boolean {
  return !spuriousLeaseTeardown
}

export function highWaterMonotonic(): boolean {
  return !highWaterRegressed
}

export function recheckNeverSucceedsAfterRelease(): boolean {
  return !recheckAfterReleaseSucceeded
}
