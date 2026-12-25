// #17411. One queued memory run wait. Outcome, launch, publishing and ledger files are
// published atomically in the watched run directory. Linux can deliver the rename-source
// watch event before the destination is visible with no later event, so an event schedules
// a bounded follow-up recheck while a slow backstop covers a missing watcher or lost event.
// The ledger reader skips an unchanged file, admission arms a dynamic deadline, and every
// exit path clears its timers and watcher.
type Result = "none" | "present" | "timeout"

const MAX_EVENT_RECHECKS = 2

let started = false
let settled = false
let result: Result = "none"
let aborted = false
let outcomeVisible = false
let queued = true
let ledgerStamp = 0
let readStamp = -1
let ledgerReads = 0
let deadlineValue = 10
let armedDeadline = -1
let deadlineTimer = false
let watcherAlive = false
let recheckArmed = false
let recheckBudget = 0
let eventNeedsFollowUp = false
let backstopArmed = false
let now = 0
let calls = 0
let callsAtSettlement = 0
let backstopTicks = 0
let watchEvents = 0
let recheckRuns = 0
let deadlineFires = 0
let staleDeliveries = 0
let missedBackstopPublication = false
let missedDueDeadline = false

function finish(settledResult: Result) {
  if (settled) return
  settled = true
  result = settledResult
  callsAtSettlement = calls
  deadlineTimer = false
  recheckArmed = false
  backstopArmed = false
  watcherAlive = false
}

function readDeadline() {
  if (ledgerStamp === readStamp) return queued ? -1 : deadlineValue
  ledgerReads += 1
  readStamp = ledgerStamp
  return queued ? -1 : deadlineValue
}

function scheduleRecheck() {
  if (settled || recheckArmed || recheckBudget === 0) return
  recheckBudget -= 1
  recheckArmed = true
  eventNeedsFollowUp = false
}

function check() {
  if (settled) return
  calls += 1
  if (outcomeVisible) {
    finish("present")
    return
  }
  const due = readDeadline()
  if (due !== -1 && due <= now) {
    finish("timeout")
    return
  }
  if (due === armedDeadline && deadlineTimer) return
  armedDeadline = due
  deadlineTimer = due !== -1
}

export function start(watchAvailable: boolean) {
  if (started || settled) return
  started = true
  if (watchAvailable) watcherAlive = true
  backstopArmed = true
  check()
}

export function watchEvent(stale: boolean) {
  if (!started) return
  if (stale) {
    if (!settled || staleDeliveries === 1) return
    staleDeliveries += 1
  } else {
    if (!watcherAlive || watchEvents === 1) return
    watchEvents += 1
  }
  if (settled) return
  recheckBudget = MAX_EVENT_RECHECKS
  eventNeedsFollowUp = true
  check()
  if (!settled) scheduleRecheck()
}

export function recheck(stale: boolean) {
  if (!started) return
  if (stale) {
    if (!settled || staleDeliveries === 1) return
    staleDeliveries += 1
  } else {
    if (!recheckArmed || recheckRuns === 2) return
    recheckRuns += 1
  }
  if (settled) return
  recheckArmed = false
  check()
  if (!settled) scheduleRecheck()
}

export function backstop(stale: boolean) {
  if (!started) return
  if (stale) {
    if (!settled || staleDeliveries === 1) return
    staleDeliveries += 1
  } else {
    if (!backstopArmed || backstopTicks === 2) return
    backstopTicks += 1
  }
  const published = outcomeVisible
  const wasDue = !queued && now >= deadlineValue
  check()
  if (published && !settled) missedBackstopPublication = true
  if (wasDue && !settled) missedDueDeadline = true
}

export function deadlineTimerFires(stale: boolean) {
  if (!started) return
  if (stale) {
    if (!settled || staleDeliveries === 1) return
    staleDeliveries += 1
  } else {
    if (!deadlineTimer || deadlineFires === 1) return
    deadlineFires += 1
  }
  if (settled) return
  deadlineTimer = false
  armedDeadline = -1
  check()
}

export function watcherError() {
  if (!watcherAlive) return
  watcherAlive = false
}

export function admit() {
  if (!queued) return
  queued = false
  ledgerStamp = 1
}

export function publishOutcome() {
  if (outcomeVisible) return
  outcomeVisible = true
}

export function advanceClock() {
  if (now === deadlineValue) return
  now = deadlineValue
}

export function abort() {
  if (settled) return
  aborted = true
  finish("timeout")
}

export const noActivityAfterSettlement = () => !settled || calls === callsAtSettlement
export const settledReleasesResources = () =>
  !settled || (!deadlineTimer && !recheckArmed && !backstopArmed && !watcherAlive)
export const timeoutNeedsDeadlineOrAbort = () => result !== "timeout" || aborted || (now >= deadlineValue && !queued)
export const queuedNeverTimesOut = () => result !== "timeout" || aborted || !queued
export const cancelSettles = () => !aborted || (settled && result === "timeout")
export const publishedOutcomeIsPresent = () => result !== "present" || outcomeVisible
export const backstopNeverMissesPublication = () => !missedBackstopPublication
export const admittedDeadlineSettles = () => !missedDueDeadline
export const neverStranded = () => !started || settled || watcherAlive || deadlineTimer || recheckArmed || backstopArmed
export const eventFollowUpScheduled = () => !eventNeedsFollowUp || settled || recheckArmed
export const recheckBudgetBounded = () => recheckBudget >= 0 && recheckBudget <= MAX_EVENT_RECHECKS
export const noRedundantLedgerRead = () => ledgerReads <= ledgerStamp + 1
