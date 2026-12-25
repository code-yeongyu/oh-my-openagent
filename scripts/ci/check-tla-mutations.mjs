#!/usr/bin/env node
import assert from "node:assert/strict"
import { once } from "node:events"
import { readFileSync } from "node:fs"
import { availableParallelism } from "node:os"
import { Worker } from "node:worker_threads"
import { autoModeMutations } from "./auto-mode-mutations.mjs"
import { configMigrationLockMutations } from "./config-migration-lock-mutations.mjs"
import { flatAdoptionMutations } from "./flat-adoption-mutations.mjs"
import { postMutationFormatterMutations } from "./post-mutation-formatter-mutations.mjs"
import { evaluateModels } from "./review-evidence.mjs"
import { continuationSteerMutations } from "./ulw-loop-continuation-steer-mutations.mjs"

// #17383: Change one transition at a time. Require both the property and the action that exposes the fault.
const faults = {
  "omo-native-bundled-shell": [
    [
      '  } else phase[id] = bash === build ? "rest" : AFTER_SHELL',
      '  } else phase[id] = bash === build ? "rest" : "refused"',
      "intactPayloadAlwaysStarts",
      "writeTemp",
    ],
    ['if (ok) shellMarker = "none"', "if (ok) shellMarker = build", "shellMarkerMeansEveryFile", "clearShellMarker"],
    ['if (ok) shellMarker = "none"', "", "shellMarkerMeansEveryFile", "renameBash"],
    [
      "  if (ok) removed = false\n  phase[id] = bash === build ?",
      '  if (ok) removed = false\n  phase[id] = bash !== "none" ?',
      "shellMarkerMeansEveryFile",
      "markShell",
    ],
    [
      'phase[id] = mainMarker === build ? AFTER_MAIN : "main"',
      'phase[id] = mainMarker === build ? "running" : "main"',
      "incompleteShellIsRetried",
      "start",
    ],
    [
      '(whole && shellMarker === build) || saw[id] === "again"',
      "shellMarker === build",
      "incompleteShellIsRetried",
      "checkShellMarker",
    ],
    [
      '(whole && shellMarker === build) || saw[id] === "again"',
      "whole && shellMarker === build",
      "secondLossIsNotUnpackedAgain",
      "checkShellMarker",
    ],
    [
      'ok ? (saw[id] === "lost" ? "note" : "load") : AFTER_SHELL',
      'ok ? "load" : AFTER_SHELL',
      "repairIsRecordedFirst",
      "clearShellMarker",
    ],
    [
      'restoredMarker === build ? "again"',
      'restoredMarker !== "none" ? "again"',
      "incompleteShellIsRetried",
      "checkShellMarker",
    ],
    ['embedded === "intact" ? "temp" : "refused"', '"temp"', "corruptBytesNeverInstalled", "renameBash"],
    [
      "temp[id] = false\n  if (ok) bash",
      "if (ok) temp[id] = false\n  if (ok) bash",
      "settledPassLeavesNoTemp",
      "renameBash",
    ],
    // The order before #17729's review: the shell pass ahead of the copy of the executable.
    [
      'AFTER_MAIN = "copy"\nconst AFTER_COPY = "check"\nconst AFTER_SHELL = "running"',
      'AFTER_MAIN = "check"\nconst AFTER_COPY = "running"\nconst AFTER_SHELL = "copy"',
      "shellNeverTakesTheExecutablesSpace",
      "copyExecutable",
    ],
    [
      "  leftover = { p1: false, p2: false }\n",
      "  leftover = { p1: false, p2: false }\n  temp = { p1: false, p2: false }\n",
      "sweepSparesLiveWriters",
      "sweepLeftovers",
    ],
    ["  leftover = { p1: false, p2: false }\n", "", "sweepRemovesOwnLeftover", "sweepLeftovers"],
  ],
  "recall-text-store": [
    ["  if (lock === (second ? 2 : 1)) return\n", "", "writeEmptiesHeap", "release"],
    [
      '  if (oldFile === "published" && oldHolds === revision) return "old"\n',
      '  if (oldFile === "published") return "old"\n',
      "answersAreExact",
      "read",
    ],
    [
      '  if (oldFile === "published" && oldHolds === revision) return "old"\n',
      '  if (oldFile !== "absent" && oldHolds === revision) return "old"\n',
      "adoptedFilesAreComplete",
      "load",
    ],
    ['  if (find(revision) !== "heap") return\n', "", "blobWrittenOnce", "publish"],
    ["  if (!covered) return\n", "", "liveTextKept", "removeOld"],
  ],
  "lsp-daemon-lock": [
    [
      "if (GUARDED_PROTOCOL ? !guard : guard) return",
      "if (false) return",
      "atMostOneDaemonOwner",
      "cPublishesDuringTombstone",
    ],
  ],
  "computer-lease-origin": [
    [
      "  if (!verified) {\n    unverified = true\n    return\n  }",
      '  if (!verified) {\n    frontExp = "lease"\n    unverified = true\n    return\n  }',
      "unverifiedKeepsExpected",
      "visit",
    ],
    [
      '  if (focusAttempt) {\n    focusStatus = restoreOk ? "restored" : "failed"',
      '  if (focusAttempt) {\n    focusStatus = "user_moved_on"',
      "restoreIsReported",
      "release",
    ],
  ],
  "team-lock-publish": [
    [
      'if (!p1Pending || visible !== "absent") return',
      "if (!p1Pending) return",
      "atMostOneMailboxConsumer",
      "p1PublishRecord",
    ],
  ],
  "omo-native-launch-dispatch": [
    [
      'if (next === "interactive") loader = "none"',
      'if (next === "interactive") loader = "thread"',
      "interactiveHasNoCommandLoader",
      "dispatch",
    ],
    [
      'else if (next === "engine") loader = "none"',
      'else if (next === "engine") loader = "self-update"',
      "selectedRouteLoadsOnlyItsHandler",
      "dispatch",
    ],
    ['else loader = "self-update"', 'else loader = "thread"', "selectedRouteLoadsOnlyItsHandler", "dispatch"],
  ],
  "omo-native-bun-runtime": [
    ['const choice = pinnedNode ? "node" : request', "const choice = request", "noBounce", "enterChild"],
    ['outcome = "run-bun"', 'outcome = "stay"', "compatibleBunTakesOver", "launch"],
    [
      "  child = true",
      '  if (outcome === "run-node") return\n  child = true',
      "launchSettles",
      "launch",
      "liveness-violation",
    ],
  ],
  "omo-native-child": [
    ['if (signal !== "interrupt") forward(signal)', "forward(signal)", "interruptNotRepeated", "notify"],
    ['if (timer === "none") timer = signal', "timer = signal", "firstShutdownOwnsGrace", "notify"],
    ["listeners = false\n  timer", "listeners = true\n  timer", "cleanupOnSettlement", "spawn"],
    ['if (result !== "waiting") return', "", "oneCompletion", "finish"],
    ["settle(pipeExit)", "settle(outcome)", "retainsExitDuringDrain", "finish"],
    ["listeners = !win32", "listeners = true", "windowsOnlyWaits", "spawn"],
    ["    forward(signal)\n    return", "    return", "relayAndShutdownForwarded", "notify"],
    ["reported = timer", 'reported = "term"', "expiryReportsOriginal", "expire"],
    ["if (!started) return", "if (!started || windows) return", "completes", "exitWithOpenPipe", "liveness-violation"],
  ],
  "omo-native-drain": [
    ["if (!complete || (!tui", "if ((!tui", "inventoryBeforeDispatch", "list"],
    ["!socket && (online || generation || claims)", "!socket && online", "inventoryBeforeDispatch", "list"],
    ["if (valid && !generation && !claims)", "if (!generation && !claims)", "requiresEvidence", "poll"],
    ["if (valid && !generation && !claims)", "if (valid && !claims)", "requiresEvidence", "poll"],
    ["if (valid && !generation && !claims)", "if (valid && !generation)", "requiresEvidence", "poll"],
    [
      "if (valid && !generation && !claims)",
      'if (valid && status === "ok" && !generation && !claims)',
      "emptyReportEndsWait",
      "poll",
    ],
    ["else if (tui || (", "else if ((", "targetOnlyOwnedOrReachable", "list"],
    ['if (result === "other_failure")', 'if (result !== "other_failure")', "hardRefusalStops", "request"],
    ["if (expired) {", "if (polls === 2) {", "deadlineStopsPolling", "poll"],
    [
      'if (phase !== "wait") return',
      'if (phase !== "wait" || polls === 1) return',
      "settles",
      "poll",
      "liveness-violation",
    ],
    ["else if (!owned)", "else if (!reachable)", "alreadyNeedsEmptyListing", "request"],
  ],
  "workpool-ack-reconcile": [["offerCount++", "offerCount += 2", "oneOfferPerGeneration", "cancel"]],
  "omo-native-versioned-install": [
    ['else if (busy) finish("busy")', "", "refusedWithoutStaging", "prepare"],
    [
      'if (!bun) finish("no_bun")',
      'if (!bun) { marked = false; finish("no_bun") }',
      "refusedWithoutStaging",
      "prepare",
    ],
    ["      marked = false", "", "stageLifetime", "prepare"],
    ["if (reusable) {", 'if (existing === "passesMarked") {', "adoptWithoutInstall", "prepare"],
    ["  staging = false", "  staging = true", "stageLifetime", "install"],
    ['aborted ? "stopped_install" : "install_failed"', '"install_failed"', "installFailureClassified", "install"],
    [
      '    versions = versions.filter((dir) => dir !== "target")\n    finish("wrong_version")',
      '    finish("wrong_version")',
      "rejectedTargetSetAside",
      "probe",
    ],
    ['  phase = "probe"', '  switched = true\n  phase = "probe"', "switchRequiresProof", "install"],
    ["  if (aborted) {", "  if (false) {", "stopKeepsTarget", "publish"],
    ["  switched = true", '  switched = true\n  versions = ["target"]', "keepsRollback", "publish"],
    ['  phase = "confirm"', '  finish("updated")', "finalVersionDecides", "publish"],
    [
      "  launcher = matches",
      '  if (aborted) { finish("stopped_before_switch"); return }\n  launcher = matches',
      "publishedAnswer",
      "confirm",
    ],
    ['finish(matches ? "updated" : "not_on_path")', 'finish("updated")', "finalVersionDecides", "confirm"],
    [
      'if (phase !== "confirm") return',
      'if (phase !== "confirm" || aborted) return',
      "settles",
      "cancel",
      "liveness-violation",
    ],
  ],
  "omo-native-flat-adoption": flatAdoptionMutations,
  "remote-watch-stop": [
    [
      "if (stopAt === 1) release()\n  if (done) return",
      "if (stopAt === 1) release()",
      "noCallbacksAfterStop",
      "records",
    ],
  ],
  "remote-watch-shared": [["refs += 1", "refs += 0", "poolBalances", "continueRecovery"]],
  "remote-watch-detach": [["listening = { ...listening, a: false }", "", "noReleasedListenerRetained", "releaseA"]],
  "remote-watch-backlog": [["readsAnyway ? [] : [4]", "readsAnyway ? [] : [4, 4]", "onePendingForcedRead", "overflow"]],
  "attach-history": [
    [
      "history[0] < 0 ? [history[0], ...history.slice(2)] : history.slice(1)",
      "history.slice(1)",
      "snapshotIsFirst",
      "record",
    ],
  ],
  "remote-watch-boundary": [["if (seq >= 257)", "if (seq > 257)", "atMostOncePerAttach", "replay"]],
  "remote-watch-compaction": [["if (seq <= high)", "if (seq < high)", "noDuplicateStatus", "replay"]],
  "omo-native-setup": [
    ['phase = "replan"', 'phase = "consent"', "choicesUseCurrentProviders", "consent"],
    ['if (all || answer === "apply")', 'if (all || answer !== "error")', "needsApproval", "consent"],
    ['if (all || answer === "apply")', 'if (answer === "apply")', "blanketNeverSkips", "consent"],
    ["if (failed) {", "if (failed) {\n    applied++", "countsOnlyCompleted", "write"],
    ["reported = applied", "reported = 0", "preservesProgress", "interrupt"],
    ['fault("stopped")', 'phase = "failed"', "stopEndsApply", "interrupt"],
    ['phase = empty ? "ok" : "consent"', 'phase = "consent"', "noEmptyPrompt", "replan"],
    ["skipped++", "skipped += 0", "accountsForBothStages", "replan"],
    [
      'if (phase !== "write") return',
      'if (phase !== "write" || stage === "model-choices") return',
      "finishes",
      "consent",
      "liveness-violation",
    ],
    ["providerDone = true", "providerDone = false", "choicesUseCurrentProviders", "write"],
  ],
  "remote-watch-recovery": [["if (!loss) losses++", "losses++", "oneLoss", "handleFailure"]],
  "remote-watch-relocation": [
    ["const restarted = reason === 1", "const restarted = false", "restartOnFirstSuccess", "reply"],
  ],
  "wake-fence": [
    ["if (attempts === 3)", "if (attempts === 4)", "retryBudget", "release"],
    ["phase === 0 || deferred || grants === 4", "phase === 0 || grants === 4", "waitUntilDue", "startOrTakeOver"],
    ["if (holder !== 0) return", "if (false) return", "noSelfLease", "startOrTakeOver"],
    ["if (phase === 1 && holder !== 0 && !drainAdmitted) return", "if (false) return", "requestHeldUntilDrain", "end"],
  ],
  "wake-probe": [
    ["gen !== seen || !expires", "gen !== seen", "neverTakeLive", "commit"],
    ["if (holder !== 0) return endForHolder()", "if (false) return endForHolder()", "noSelfTakeOver", "commit"],
  ],
  "omo-native-rollback": [
    ["!present && !storeFlag && !allowMissing", "!present && !storeFlag", "coverageGate", "discover"],
    ["!present && !storeFlag && !allowMissing", "false", "coverageGate", "discover"],
    ["if (plans === 2)", "if (plans === 1)", "planAllFirst", "plan"],
    ["if (checked === distinct)", "if (checked === 1)", "preflightAll", "status"],
    ["if (checked === distinct)", "if (checked === 2)", "checkOnce", "status"],
    ['if (result !== "dead")', 'if (result === "generation" || result === "claim")', "refuseUnverified", "status"],
    ['if (result !== "dead")', 'if (result === "unknown")', "refuseUnverified", "status"],
    ["if (!preview) writes++", "writes++", "dryRunNeverWrites", "migrate"],
    ["if (calls === 2)", "if (calls === 1)", "visitBoth", "migrate"],
    [
      'if (phase !== "migrate") return',
      'if (phase !== "migrate" || calls === 1) return',
      "settles",
      "migrate",
      "liveness-violation",
    ],
  ],
  "thread-handover": [["owner === 0 || owner === 1", "owner >= 0", "onlyCommittedTargetSucceeds", "apply"]],
  "task-auto-mode": autoModeMutations,
  "task-steering-combined": [['queue = "ab"', 'queue = "b"', "noLoss", "enqueueLater"]],
  "task-isolation-combined": [["slot = false", "slot = true", "released", "complete"]],
  "team-tasklist-update": [
    [
      'if (lock !== "none" || updatePhase !== "idle") return',
      'if (updatePhase !== "idle") return',
      "noResurrection",
      "writeUpdate",
    ],
  ],
  "memory-subscription-stream": [
    [
      "need || !connected || advertised > applied",
      "!connected || advertised > applied",
      "startupPullAttempted",
      "beginCycle",
    ],
  ],
  "memory-run-wait": [
    [
      "  if (ledgerStamp === readStamp) return queued ? -1 : deadlineValue",
      "  if (ledgerStamp === readStamp && queued) return queued ? -1 : deadlineValue",
      "noRedundantLedgerRead",
      "backstop",
    ],
    [
      '  if (outcomeVisible) {\n    finish("present")\n    return\n  }',
      '  if (now >= 0) {\n    finish("present")\n    return\n  }',
      "publishedOutcomeIsPresent",
      "start",
    ],
    [
      '  if (outcomeVisible) {\n    finish("present")\n    return\n  }',
      '  if (outcomeVisible && !queued) {\n    finish("present")\n    return\n  }',
      "backstopNeverMissesPublication",
      "backstop",
    ],
    [
      '  if (due !== -1 && due <= now) {\n    finish("timeout")\n    return\n  }',
      '  if (now >= 0) {\n    finish("timeout")\n    return\n  }',
      "timeoutNeedsDeadlineOrAbort",
      "start",
    ],
    [
      '  if (due !== -1 && due <= now) {\n    finish("timeout")\n    return\n  }',
      '  if (due !== -1 && due < now) {\n    finish("timeout")\n    return\n  }',
      "admittedDeadlineSettles",
      "backstop",
    ],
    ['  aborted = true\n  finish("timeout")', "  aborted = true", "cancelSettles", "abort"],
    ["  backstopArmed = false\n  watcherAlive = false", "  backstopArmed = false", "settledReleasesResources", "abort"],
    [
      "function check() {\n  if (settled) return\n  calls += 1",
      "function check() {\n  calls += 1",
      "noActivityAfterSettlement",
      "backstop",
    ],
    [
      "  if (watchAvailable) watcherAlive = true\n  backstopArmed = true",
      "  if (watchAvailable) watcherAlive = true\n  backstopArmed = false",
      "neverStranded",
      "start",
    ],
    [
      "  check()\n  if (!settled) scheduleRecheck()\n}\n\nexport function recheck",
      "  check()\n}\n\nexport function recheck",
      "eventFollowUpScheduled",
      "watchEvent",
    ],
    [
      "  if (settled || recheckArmed || recheckBudget === 0) return",
      "  if (settled || recheckArmed) return",
      "recheckBudgetBounded",
      "recheck",
    ],
  ],
  "team-pending-ack-scan": [
    [
      "if (lineAAt > cursor) knownA = true",
      "if (lineAAt > cursor || partial === 1) knownA = true",
      "lookupMatchesFile",
      "lookupA",
    ],
    ["if (lines < cursor) resetCursor()", "if (false) resetCursor()", "lookupMatchesFile", "lookupA"],
    ["if (cursorInode !== inode) resetCursor()", "if (false) resetCursor()", "lookupMatchesFile", "lookupA"],
    ["  if (pendingB && knownB) {", "  if (false) {", "durablePendingDelivered", "checkAcks"],
    ["if (lineBAt > cursor) knownB = true", "if (false) knownB = true", "lookupMatchesFile", "lookupB"],
  ],
  "computer-windows-lease-verdict": [
    [
      'if (p !== "visible" || c !== "ok") verdict = "UNMEASURED"',
      'if (c !== "ok") verdict = "UNMEASURED"',
      "unrenderedGradesUnmeasured",
      "captureVerdict",
    ],
    [
      'else if (baseline === "unmeasured") outcome = "promote"',
      'else if (baseline === "unmeasured") outcome = "fail"',
      "completeFirstRunNeverFails",
      "compareFresh",
    ],
  ],
  "computer-session-lock-gate": [
    [
      '} else if (lock !== "unlocked") {',
      '} else if (lock === "locked") {',
      "lockRefusesLockedAndUnknownStates",
      "requestGate",
    ],
    [
      `  } else if (gateStopStatus !== "available") {
    gateOutcome = gateStopStatus === "accessibility-denied" ? "permission-denied" : "stop-path-unavailable"
  } else if (lock !== "unlocked") {
    gateOutcome = "screen-locked"
  } else if (!grant) {
    gateOutcome = "permission-denied"`,
      `  } else if (lock !== "unlocked") {
    gateOutcome = "screen-locked"
  } else if (gateStopStatus !== "available") {
    gateOutcome = gateStopStatus === "accessibility-denied" ? "permission-denied" : "stop-path-unavailable"
  } else if (!grant) {
    gateOutcome = "permission-denied"`,
      "stopPathOutranksLockAndPermission",
      "requestGate",
    ],
    [
      '  } else if (probeResult === "unknown") {\n    pictureState = "unknown"',
      '  } else if (probeResult === "unknown") {\n    pictureState = "available"',
      "pictureOnlyAvailableWhenUnlockedAndUnblocked",
      "readScreen",
    ],
    [
      `  } else if (secure) {
    pictureState = "secure-input"
  } else if (!capture) {
    pictureState = "permission-missing"`,
      `  } else if (!capture) {
    pictureState = "permission-missing"
  } else if (secure) {
    pictureState = "secure-input"`,
      "secureInputOutranksUnreadableLock",
      "readScreen",
    ],
    [
      'doctorResolved = explicit === (legacy ? "locked" : "unlocked") ? explicit : "unknown"',
      'doctorResolved = explicit === (legacy ? "locked" : "unlocked") ? explicit : (legacy ? "locked" : "unlocked")',
      "doctorAndToolAgree",
      "resolveWire",
    ],
    [
      'capabilitiesScreenLocked = probeResult === "locked"',
      'capabilitiesScreenLocked = probeResult !== "unlocked"',
      "capabilitiesLegacyMatchesExplicitLock",
      "readScreen",
    ],
    [
      `  } else if (activeStopPath === "host_relay" && !allowHostRelayOnly) {
    if (globalFailure === "accessibility_denied") stopReason = "accessibility-denied"`,
      `  } else if (activeStopPath === "host_relay" && !allowHostRelayOnly) {
    if (false) stopReason = "accessibility-denied"`,
      "globalFailureBeatsStopPathPolicy",
      "resolveStopPath",
    ],
  ],
  "computer-p2-probe-verdict": [
    [
      `  if (cells === 0 || measured !== cells) {
    verdict = "UNMEASURED"
    return
  }
  if (echoes > 0) {
    verdict = "CONFIRMS"
    return
  }`,
      `  if (echoes > 0) {
    verdict = "CONFIRMS"
    return
  }
  if (cells === 0 || measured !== cells) {
    verdict = "UNMEASURED"
    return
  }`,
      "incompleteMatrixNeverConfirms",
      "decide",
    ],
  ],
  "computer-lease-input-guard": [
    ["  if (tagged) return\n", "", "onlyTheUserEndsByInput", "poll"],
    ["  if (hold) return\n", "", "holdSurvivesInput", "poll"],
    ["  if (calling && interrupted) return\n", "", "callNeverTakesBackALease", "acquire"],
    ["  if (!held || (signal", "  if (leases === 0 || (signal", "restoresExactlyOnce", "poll"],
    [
      '    signal = "escape"\n    return',
      '    if (signal === "none") signal = "escape"\n    return',
      "escapeOutranksInput",
      "input",
    ],
    ['  if (pending === "escape") return\n', "", "observedEscapeIsFinal", "observe"],
    ["  if (!held) return\n  read()\n", "  if (!held) return\n", "escapeIsNeverLost", "otherEnd"],
    ['  if (pending !== "none") interrupted = true\n', "", "callNeverTakesBackALease", "acquire"],
    [
      "  if (!held) return\n  read()\n",
      '  if (!held) return\n  pending = "none"\n  read()\n',
      "observedEscapeIsFinal",
      "otherEnd",
    ],
  ],
  "computer-windows-capture-lifecycle": [
    [
      '  slot = "none"\n  held = "none"\n  sessionOpen = false\n  lastFaulted = true',
      '  slot = held\n  held = "none"\n  sessionOpen = false\n  lastFaulted = true',
      "aFaultedDeviceIsNeverReused",
      "start",
    ],
    ["  sessionOpen = false\n  lastFaulted = true", "  lastFaulted = true", "noSessionOutlivesItsCapture", "fault"],
  ],
  "computer-eval-admission-replay": [
    [
      "  if (seq <= highWater) return",
      "  if (seq <= highWater) { if (activeLease) { activeLease = false; spuriousLeaseTeardown = true } return }",
      "rejectedReplayNeverTearsDownValidLease",
      "admitEval",
    ],
  ],
  "computer-lease-telemetry": [
    [
      'export function stop() {\n  if (active === 0) return\n  active = 0\n  lastEnd = "stopped"\n  ended = ended + 1\n  emit()\n}',
      'export function stop() {\n  if (active === 0 && lastEnd === "expired") {\n    emit()\n    return\n  }\n  if (active === 0) return\n  active = 0\n  lastEnd = "stopped"\n  ended = ended + 1\n  emit()\n}',
      "exactlyOneObservationPerEndedLease",
      "stop",
    ],
    [
      'export function expire() {\n  if (active === 0) return\n  active = 0\n  lastEnd = "expired"\n  ended = ended + 1\n  emit()\n}',
      'export function expire() {\n  if (active === 0) return\n  active = 0\n  lastEnd = "expired"\n  ended = ended + 1\n}',
      "exactlyOneObservationPerEndedLease",
      "expire",
    ],
    [
      'export function release() {\n  if (active === 0) return\n  active = 0\n  lastEnd = "released"\n  ended = ended + 1\n  emit()\n}',
      'export function release() {\n  if (active === 0) {\n    emit()\n    return\n  }\n  active = 0\n  lastEnd = "released"\n  ended = ended + 1\n  emit()\n}',
      "exactlyOneObservationPerEndedLease",
      "release",
    ],
    [
      "export function lateEnd() {\n  if (active === 0 || ended === 0 || lateUsed) return\n  lateUsed = true\n}",
      "export function lateEnd() {\n  if (active === 0 || ended === 0 || lateUsed) return\n  lateUsed = true\n  emit()\n}",
      "exactlyOneObservationPerEndedLease",
      "lateEnd",
    ],
  ],
  "post-mutation-formatter": postMutationFormatterMutations,
  "config-migration-lock": configMigrationLockMutations,
  "ulw-loop-continuation-steer": continuationSteerMutations,
  "computer-win32-presence": [
    ["  if (monitors === placedFor) {", "  if (true) {", "followedMarksMatchTheMonitors", "answer"],
    [
      '  if (caller === "waiting") {\n    caller = "up"',
      '  if (true) {\n    if (caller === "waiting") caller = "up"',
      "anAbandonedSurfaceIsNeverKept",
      "answer",
    ],
    [
      '  if (caller !== "lowering" || worker !== "ended") return',
      '  if (caller !== "lowering") return',
      "loweredMarksAreGone",
      "lowered",
    ],
  ],
}

const { models } = JSON.parse(readFileSync("specs/tla/manifest.json", "utf8"))
assert.ok(models.length > 0, "No models registered")
assert.deepEqual(
  models.map(({ id }) => id).sort(),
  Object.keys(faults).sort(),
  "Expected controls for every registered model and no extras",
)

const checks = models.flatMap(({ id, spec, checkDeadlock }) => {
  assert.ok(faults[id].length > 0, `${id}: no mutations`)
  const source = readFileSync(spec, "utf8")
  const baseline = { id, spec, checkDeadlock, source, label: `${id}: baseline`, expected: { status: "success" } }
  const mutants = faults[id].map(([before, after, property, action, status = "invariant-violation"]) => {
    const label = `${id}: ${before} -> ${after}`
    const parts = source.split(before)
    assert.equal(parts.length, 2, `${label}: expected exactly one mutation target`)
    return { id, spec, checkDeadlock, source: parts.join(after), label, expected: { status, property, action } }
  })
  return [baseline, ...mutants]
})

// A model with many states outlasts all the small ones, so the slots are shared by checks, not by models.
const MAX_WORKERS = 4
const idle = []

async function run({ id, spec, checkDeadlock, source, label, expected }) {
  const worker = idle.pop() ?? new Worker(new URL("./tla-mutation-worker.mjs", import.meta.url))
  worker.postMessage({ source, spec, checkDeadlock })
  const [{ status, property, actions, error, distinctStates, seconds }] = await once(worker, "message")
  idle.push(worker)
  const found = status === "success" ? { status } : { status, property, action: actions?.at(-1) }
  try {
    assert.deepEqual(found, expected, `${label}: ${error ?? "unexpected result"}`)
  } catch (failure) {
    return failure.message
  }
  const answer = status === "success" ? "baseline holds" : `${status} ${property} via ${actions.join(" -> ")}`
  console.log(`${id}: ${answer} (${distinctStates} states, ${seconds.toFixed(1)} s)`)
  return undefined
}

const startedAt = performance.now()
const slots = Math.min(MAX_WORKERS, availableParallelism())
const failures = (await evaluateModels(checks, run, slots)).filter((failure) => failure !== undefined)
await Promise.all(idle.map((worker) => worker.terminate()))
const seconds = Math.round((performance.now() - startedAt) / 1000)
console.log(
  `${models.length} models, ${checks.length - models.length} faults, ${failures.length} failures, ${slots} workers, ${seconds} s`,
)
assert.equal(failures.length, 0, failures.join("\n\n"))
