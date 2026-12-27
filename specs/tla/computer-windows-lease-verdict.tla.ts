// #17369: Windows lease verdicts. capture-exclusion needs a positive pre-affinity visibility control before
// WDA_EXCLUDEFROMCAPTURE can confirm; compare separates fresh completeness from baseline drift and promotes an
// all-UNMEASURED baseline instead of rejecting every first measured run.
type Visibility = "missing" | "invisible" | "visible"
type Affinity = "invalid" | "refused" | "wrong" | "native"
type Control = "ok" | "missing"
type Frame = "error" | "clean" | "leaked"

let pre: Visibility | "none" = "none"
let affinity: Affinity | "none" = "none"
let control: Control | "none" = "none"
let frame: Frame | "none" = "none"
let verdict: "none" | "UNMEASURED" | "CONFIRMS" | "CONTRADICTS" = "none"

// capture-exclusion: one observation set, graded by windows-lease-verdicts.ts capture().
export function captureVerdict(p: Visibility, a: Affinity, c: Control, f: Frame) {
  if (verdict !== "none") return
  pre = p
  affinity = a
  control = c
  frame = f
  if (p !== "visible" || c !== "ok") verdict = "UNMEASURED"
  else if (a === "invalid" || f === "error") verdict = "UNMEASURED"
  else if (a !== "native" || f === "leaked") verdict = "CONTRADICTS"
  else verdict = "CONFIRMS"
}

export function clearCapture() {
  if (verdict === "none") return
  pre = "none"
  affinity = "none"
  control = "none"
  frame = "none"
  verdict = "none"
}

let baseline: "unmeasured" | "measured" = "unmeasured"
let fresh: "none" | "incomplete" | "complete" = "none"
let drift = false
let outcome: "none" | "pass" | "promote" | "fail" = "none"

// compareLeaseRun: one fresh ledger measured against the committed baseline.
export function compareFresh(status: "incomplete" | "complete", changed: boolean) {
  if (fresh !== "none") return
  fresh = status
  drift = changed
  if (status === "incomplete") outcome = "fail"
  else if (baseline === "unmeasured") outcome = "promote"
  else if (changed) outcome = "fail"
  else outcome = "pass"
}

// An operator promotes a complete first measurement into the committed baseline.
export function adoptPromotion() {
  if (outcome !== "promote") return
  baseline = "measured"
  fresh = "none"
  drift = false
  outcome = "none"
}

export function clearComparison() {
  if (outcome === "none" || outcome === "promote") return
  fresh = "none"
  drift = false
  outcome = "none"
}

export const confirmsOnlyWithControl = () =>
  verdict !== "CONFIRMS" || (control === "ok" && affinity === "native" && frame === "clean")
export const unrenderedGradesUnmeasured = () => verdict === "none" || pre === "visible" || verdict === "UNMEASURED"
export const invalidSetupGradesUnmeasured = () =>
  verdict === "none" ||
  (pre === "visible" && control === "ok" && affinity !== "invalid" && frame !== "error") ||
  verdict === "UNMEASURED"
export const cleanNativeConfirms = () =>
  verdict === "none" ||
  pre !== "visible" ||
  control !== "ok" ||
  affinity !== "native" ||
  frame !== "clean" ||
  verdict === "CONFIRMS"
export const completeFirstRunNeverFails = () =>
  !(baseline === "unmeasured" && fresh === "complete" && outcome === "fail")
export const unmeasuredBaselinePromotes = () =>
  baseline !== "unmeasured" || fresh !== "complete" || outcome === "none" || outcome === "promote"
export const incompleteNeverPassesOrPromotes = () =>
  fresh !== "incomplete" || (outcome !== "pass" && outcome !== "promote")
export const measuredDriftFails = () =>
  !(baseline === "measured" && fresh === "complete" && drift && outcome !== "none") || outcome === "fail"
export const measuredMatchPasses = () =>
  !(baseline === "measured" && fresh === "complete" && !drift && outcome !== "none") || outcome === "pass"
