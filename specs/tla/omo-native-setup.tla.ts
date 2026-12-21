// #17432: install.setup.apply on a fresh held plan with two pending stages.
// Credentials and assets have no pending work. Each stage write returns or
// throws; the graph counts stages, not individual file writes.
type Phase = "start" | "consent" | "replan" | "write" | "ok" | "stopped" | "failed"
type Stage = "providers" | "model-choices"
let phase: Phase = "start"
let stage: Stage = "providers"
let all = false
let providerApproved = false
let choiceApproved = false
let providerDone = false
let choiceDone = false
let replanned = false
let empty = false
let interrupted = false
let applied = 0
let reported = 0
let skipped = 0

function fault(reason: "failed" | "stopped") {
  reported = applied
  phase = reason
}

/** @fair */
export function start(blanket: boolean) {
  if (phase !== "start") return
  all = blanket
  phase = "consent"
}

// The call checks its signal before consent and races a pending decision
// or replan against cancellation/deadline. An ordinary rejection is a fault.
export function interrupt() {
  if (phase !== "consent" && phase !== "replan") return
  interrupted = true
  fault("stopped")
}

/** @fair */
export function consent(answer: "apply" | "skip" | "error") {
  if (phase !== "consent") return
  if (stage === "providers") providerApproved = all || answer === "apply"
  else choiceApproved = all || answer === "apply"
  if (all || answer === "apply") {
    phase = "write"
  } else if (answer === "error") fault("failed")
  else {
    skipped++
    if (stage === "providers") {
      stage = "model-choices"
      phase = "replan"
    } else phase = "ok"
  }
}

// planChoices([]) no longer assumes a custom provider will be installed.
/** @fair */
export function replan(result: "empty" | "pending" | "error") {
  if (phase !== "replan") return
  if (result === "error") {
    fault("failed")
    return
  }
  replanned = true
  empty = result === "empty"
  phase = empty ? "ok" : "consent"
}

/** @fair */
export function write(failed: boolean) {
  if (phase !== "write") return
  if (failed) {
    fault("failed")
    return
  }
  applied++
  if (stage === "providers") {
    providerDone = true
    stage = "model-choices"
    phase = "consent"
  } else {
    choiceDone = true
    phase = "ok"
  }
}

export const needsApproval = () => phase !== "write" || (stage === "providers" ? providerApproved : choiceApproved)
export const choicesUseCurrentProviders = () =>
  stage !== "model-choices" || (phase !== "consent" && phase !== "write") || providerDone || replanned
export const noEmptyPrompt = () => !empty || phase === "ok"
export const stopEndsApply = () => !interrupted || phase === "stopped"
export const countsOnlyCompleted = () => applied === (providerDone ? 1 : 0) + (choiceDone ? 1 : 0)
export const preservesProgress = () => (phase !== "stopped" && phase !== "failed") || reported === applied
export const blanketNeverSkips = () => !all || skipped === 0
export const accountsForBothStages = () => phase !== "ok" || applied + skipped + (empty ? 1 : 0) === 2
/** @eventually */
export const finishes = () => phase === "ok" || phase === "stopped" || phase === "failed"
