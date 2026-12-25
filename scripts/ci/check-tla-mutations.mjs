#!/usr/bin/env node
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { isAbsolute } from "node:path"
import { flatAdoptionMutations } from "./flat-adoption-mutations.mjs"
import { pathToFileURL } from "node:url"
import { autoModeMutations } from "./auto-mode-mutations.mjs"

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
  "lsp-daemon-lock": [
    [
      "if (GUARDED_PROTOCOL ? !guard : guard) return",
      "if (false) return",
      "atMostOneDaemonOwner",
      "cPublishesDuringTombstone",
    ],
  ],
  "computer-lease-end": [
    ['    if (front === "lease") giveBack()\n', "    giveBack()\n", "neverOverTheUsersSwitch", "engineEnds"],
    ['    if (front === "lease") giveBack()\n', "", "theDesktopIsNotLeftInSilence", "engineEnds"],
    ["  if (held) {\n", "  {\n", "everyLeaseIsRestoredOnceOrReported", "engineEnds"],
    ["  if (held) told = true\n", "", "everyLeaseIsRestoredOnceOrReported", "kill"],
    ["  if (!approved) return\n", "", "noLeaseWithoutALiveApproval", "takeLease"],
    ["  if (cancelled || userEnded || released) approved = false\n", "", "noLeaseWithoutALiveApproval", "takeLease"],
    ["  if (over || calling ||", "  if (calling ||", "noRequestOfEndedWorkIsServed", "sendCall"],
    ["  isDown = false\n  if (cancelled", "  if (cancelled", "noKeyStaysDownInALivingEngine", "engineEnds"],
    [
      "/** @fair */\nexport function engineEnds",
      "export function engineEnds",
      "anEndIsActedOn",
      "userSteps",
      "liveness-violation",
    ],
    [
      "/** @fair */\nexport function kill",
      "export function kill",
      "anEndIsActedOn",
      "engineHangs",
      "liveness-violation",
    ],
  ],
  "computer-run-approval": [
    ['  grant = "none"\n  answer = "none"\n', '  grant = "none"\n', "noInputWithoutAYesInThisRun", "sendInput"],
    [
      '  grant = "none"\n  answer = "none"\n',
      '  answer = "none"\n',
      "theScreenIsNotUsedWithoutAYesInThisRun",
      "useScreen",
    ],
    [
      '  grant = "none"\n  answer = "none"\n',
      '  if (grant === "held") grant = "none"\n  answer = "none"\n',
      "theScreenIsNotUsedWithoutAYesInThisRun",
      "useScreen",
    ],
    [
      "  if (!late) return\n  late = false\n",
      '  if (!late) return\n  late = false\n  answer = "approved"\n',
      "noInputWithoutAYesInThisRun",
      "sendInput",
    ],
    ["  isNoticed = false\n  knows = false\n", "  knows = false\n", "everyRefusalAfterAStopIsExplained", "callEnds"],
    [
      "  isCalling = false\n",
      "  isCalling = false\n  if (wroteDuringCall) lift()\n",
      "aStopOutlivesAnEarlierMessage",
      "callEnds",
    ],
    ['  answer = "stopped"\n  isSilenced', "  isSilenced", "nothingIsAskedAfterAStop", "firstCalls"],
    ['  if (wasStopped) answer = "stopped"\n', "", "nothingIsAskedAfterAStop", "firstCalls"],
    ['  isSilenced = true\n  answer = "stopped"\n', "  isSilenced = true\n", "nothingIsAskedAfterAStop", "firstCalls"],
    [
      "  if (!first) return\n  first = false\n  if (!first && !second) withdraw()\n",
      "  if (!first) return\n  first = false\n  withdraw()\n",
      "nobodyWaitsWithoutAQuestion",
      "firstGivesUp",
    ],
    [
      "  if (!first) return\n  first = false\n  if (!first && !second) withdraw()\n",
      "  if (!first) return\n  first = false\n",
      "aQuestionHasACaller",
      "firstGivesUp",
    ],
    [
      "  if (!isKeyed) return\n  endAnswers()\n  isKeyStopped = true\n}",
      "  if (!isKeyed) return\n  endAnswers()\n  resume()\n}",
      "onlyTheUserTakesTheStopKeyBack",
      "aCellMeetsTheStopKey",
    ],
    ["  if (!isTakenBack) return\n", "", "onlyTheUserTakesTheStopKeyBack", "engineResumes"],
    [
      "  endAnswers()\n  isKeyStopped = true\n  isLifting = true\n",
      "  isKeyStopped = true\n  isLifting = true\n",
      "noInputWithoutAYesInThisRun",
      "sendInput",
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
  "computer-macos-background-pointer": [
    ["  if (aimVersion !== windowVersion) return\n", "", "neverPressesAChangedWindow", "press"],
    ["  if (!onSpace) return // press\n", "", "onlyAReleaseIsSentOffSpace", "press"],
    ["  if (!onSpace) return // drag\n", "", "onlyAReleaseIsSentOffSpace", "drag"],
    ["  if (held && refusing) return\n  if (held) {", "  if (held && !refusing) {", "aStopLeavesNothingDown", "stop"],
    [
      "  if (refusing) return\n  held = false\n  releases = releases + 1",
      "  if (refusing) return\n  releases = releases + 1",
      "everyPressOwesOneRelease",
      "lift",
    ],
  ],
  "computer-macos-key-stroke": [
    ['const elsewhere = key !== "target"', "const elsewhere = false", "keysReachOnlyTheTarget", "press"],
    [
      '  if (phase !== "recorded") return\n  justClicked = false\n  if (front === "app" && userActive) {',
      '  if (phase !== "recorded") return\n  justClicked = false\n  if (false) {',
      "theUsersKeyboardIsNotTaken",
      "keyWindowRecords",
    ],
    [
      'const taken = (front === "app" && !appWasFront) || raised',
      "const taken = false",
      "theWindowTheUserPickedStays",
      "handBack",
    ],
  ],
  "computer-macos-space-visit": [
    ['  if (shown !== "target") return\n', "", "inputReachesOnlyAProvenWindow", "input"],
    ['if (front !== "target" || shown === "user") {', 'if (front !== "target") {', "theUsersSpaceStays", "release"],
    ['  if (front === "anchor" && shown === "home") front', "  front", "theUsersApplicationStays", "giveBackFocus"],
    ['  if (front === "target" && shown !== "user") {', "  if (false) {", "nothingOfTheVisitStays", "deadline"],
    [
      '  if (front === "target" && shown !== "user") {',
      '  if (front === "target" && shown !== "user" && shown !== "sibling") {',
      "nothingOfTheVisitStays",
      "deadline",
    ],
    ['  shown = "home"\n  front = direct', "  front = direct", "nothingOfTheVisitStays", "release"],
  ],
  "computer-macos-app-open": [
    [
      '  if (front === "app") {\n    cameForward()\n    return\n  }\n  sawUserElsewhere',
      "  sawUserElsewhere",
      "successLeavesTheApplicationBehind",
      "read",
    ],
    ["  if (windowReads < 2) return\n", "", "theFrontIsWatchedAfterTheWindow", "read"],
    ["  if (!hasWindow) return\n  windowReads", "  windowReads", "successNeedsAWindow", "read"],
    [
      '  if (sawUserElsewhere) {\n    phase = "done"\n    return\n  }\n',
      "",
      "aUserWhoMovedOnIsLeftAlone",
      "activationLands",
    ],
    ['  phase = "returning"', '  phase = "watching"', "theFrontGoesBackAtMostOnce", "read"],
    [
      '  outcome = "noWindow"\n  phase = "done"',
      '  outcome = "noWindow"',
      "everyCallEnds",
      "read",
      "liveness-violation",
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
  "computer-eval-admission-replay": [
    [
      "  if (seq <= highWater) return",
      "  if (seq <= highWater) { if (activeLease) { activeLease = false; spuriousLeaseTeardown = true } return }",
      "rejectedReplayNeverTearsDownValidLease",
      "admitEval",
    ],
  ],
  "computer-engine-transport": [
    ['first = cancelledFirst ? "cancelled" : "result"', 'first = "result"', "cancelledCallNeverCompletes", "reply"],
    [
      '  if (first === "queued") send(1)\n  else if (second === "queued") send(2)',
      '  if (second === "queued") send(2)\n  else if (first === "queued") send(1)',
      "requestsKeepTheirOrder",
      "earlierCallReplies",
    ],
    [
      "if (earlier || active !== 0 || ended) return",
      "if (earlier || ended) return",
      "requestsKeepTheirOrder",
      "submitSecond",
    ],
    [
      '  if (second === "queued") second = "unsent"\n}\n\nexport function reply',
      "}\n\nexport function reply",
      "cancelledQueuedCallIsNeverSent",
      "reply",
    ],
    ["auditSecond = id", "auditSecond = 1", "resultCarriesItsOwnAuditId", "reply"],
    ["  active = 0\n  rejectQueue()", "  active = 0", "exitSettlesEveryCall", "exit"],
    ["if (!closeRequested || running) return", "if (!closeRequested) return", "closeLeavesNoOrphan", "closeResolves"],
  ],
  "computer-observation-context": [
    ["  ref1 = false\n  ref2 = false\n  ref3 = false\n", "", "noStaleRefIsSent", "useFirstRef"],
    ["  if (!ref1) return\n", "", "noStaleRefIsSent", "useFirstRef"],
    ["  base1 = false\n  base2 = false\n  base3 = false\n", "", "theSdkNeverClaimsMoreThanTheCallerHas", "compact"],
    ["  if (against === 1 && !base1) against = 0\n", "", "everyDiffHasItsBaseline", "returnRead"],
    [
      "export function dropRead(): void {\n  if (reading === 0) return\n",
      "export function dropRead(): void {\n  if (reading === 0) return\n  base1 = true\n",
      "theSdkNeverClaimsMoreThanTheCallerHas",
      "dropRead",
    ],
    ["against = since > orderedAfter ? since : 0", "against = since", "noDiffSpansAReorder", "observeSinceFirst"],
  ],
  "computer-app-handle": [
    [
      "  reserved = before\n  if (!reusing) handle = 0\n",
      "  if (!reusing) handle = 0\n",
      "onlyADeliveredCallKeepsAReservation",
      "releaseCancelled",
    ],
    [
      "  reserved = before\n  if (!reusing) handle = 0\n",
      "  reserved = false\n  if (!reusing) handle = 0\n",
      "anUndeliveredCallEndsNoEarlierReservation",
      "releaseCancelled",
    ],
    [
      "  reserved = before\n  finish()\n",
      "  reserved = false\n  finish()\n",
      "anUndeliveredCallEndsNoEarlierReservation",
      "observeFails",
    ],
    ["  if (!reusing) handle = 0\n", "", "onlyADeliveredCallKeepsAHandle", "releaseCancelled"],
    [
      "  if (replaced || closed || revoked || expired) {",
      "  if (replaced || closed || expired) {",
      "noInputIsAcceptedOnAnInvalidHandle",
      "sendInput",
    ],
    [
      "  if (replaced || closed || revoked || expired) {",
      "  if (closed || revoked || expired) {",
      "noInputIsAcceptedOnAnInvalidHandle",
      "sendInput",
    ],
    ["  if (handle === 2) return\n", "", "noInputIsAcceptedOnAnInvalidHandle", "sendInput"],
    [
      "  if (step !== 1 || !missing || !approved) return\n",
      "  if (step !== 1 || !missing) return\n",
      "nothingOpensBeforeItIsApproved",
      "openApp",
    ],
    [
      "  begin()\n  finish()\n",
      "  begin()\n  reserved = true\n  finish()\n",
      "onlyADeliveredCallKeepsAReservation",
      "resolveAmbiguous",
    ],
  ],
  "computer-verified-cell": [
    ["  engineLatch = true\n  hostLatch = false\n", "", "nothingIsSentAfterAnUnprovenStep", "sendStep"],
    [
      "  unproven = true\n  engineLatch = true\n  advance()\n",
      "  unproven = true\n  advance()\n",
      "nothingIsSentAfterAnUnprovenStep",
      "sendStep",
    ],
    ["  hostLatch = true\n  advance()\n", "  advance()\n", "nothingIsSentAfterAnUnprovenStep", "sendStep"],
    ["  if (engineLatch) hostLatch = true\n", "", "nothingIsSentAfterAnUnprovenStep", "sendStep"],
    [
      "next === 5 || engineLatch || hostLatch",
      "next === 5 || engineLatch",
      "nothingIsSentAfterAnUnprovenStep",
      "sendStep",
    ],
    [
      "  hostLatch = true\n  advance()\n",
      "  hostLatch = true\n  copies = 2\n",
      "anUnknownStepIsNeverSentTwice",
      "answerLost",
    ],
    [
      "  unproven = true\n  engineLatch = true\n  advance()\n",
      "  unproven = true\n  engineLatch = true\n  sent = false\n",
      "anUnknownStepIsNeverSentTwice",
      "sendStep",
    ],
  ],
  "computer-macos-input-guard": [
    ["  if (!repeat) withheld = true\n", "  withheld = true\n", "noUserKeyStaysDown", "release"],
    ["    appDown = true\n    withheld = false\n", "    appDown = true\n", "noUserKeyStaysDown", "release"],
    [
      '  if (phase === "ended" && tapOn) {\n    engineWithheld = true\n    return\n  }\n',
      "",
      "theEngineStopsAtTheEnd",
      "enginePress",
    ],
    ['  signal = "escape"\n', '  if (signal === "none") signal = "escape"\n', "escapeOutranksAKey", "escape"],
    ["  if (!hold) {\n", "  {\n", "holdEndsOnlyOnEscape", "press"],
    ["/** @fair */\n", "", "anEndGivesTheInputBack", "enginePress", "liveness-violation"],
  ],
  "computer-macos-lease-waits": [
    ["  recorded = true\n", "  recorded = !end\n", "theDesktopComesBack", "returned"],
    ["  if (end && overdue > 0) return\n", "", "noWaitOutlivesTheLease", "waitOn"],
    [
      '  signal = "none"\n  isDown = false\n',
      '  signal = "none"\n  end = false\n  isDown = false\n',
      "noWaitOutlivesTheLease",
      "waitOn",
    ],
    ['  signal = "none"\n  end = false\n', '  signal = "none"\n', "noLeaseEndsForAnEarlierOne", "takeLease"],
    [
      '  if (!userEnded) gaveUpForNothing = true\n  if (signal === "escape") stopped = true\n',
      "  if (!userEnded) gaveUpForNothing = true\n",
      "escapeIsRemembered",
      "overlayGivesUp",
    ],
    ['  signal = "none"\n  isDown = false\n', '  signal = "none"\n', "nothingStaysDown", "returned"],
    ["  if (pressed) latched = true\n  dropped", "  dropped", "noStopPressIsDropped", "replaceListener"],
  ],
  "computer-macos-stop-listener": [
    [
      "  owed = true\n  pressed = true\n",
      "  owed = true\n  pressed = !leased\n",
      "aPressWhileArmedIsNeverLost",
      "userPressesTheChord",
    ],
    [
      "  lossUntold = false\n  read()",
      "  lossUntold = false\n  pressed = false\n  read()",
      "aPressWhileArmedIsNeverLost",
      "start",
    ],
    ['const hears = tap === "on" && !secure', 'const hears = tap === "on"', "noInputWhileDeaf", "send"],
    ['const hears = tap === "on" && !secure', "const hears = !secure", "noInputWhileDeaf", "send"],
    ['    tap = "gone"\n    due = false\n', '    tap = "gone"\n    due = true\n', "noInputWhileDeaf", "send"],
    ["const isOwn = true", "const isOwn = false", "onlyTheUserStops", "engineSendsTheChord"],
    ["const isWithheld = leased", "const isWithheld = true", "theUserKeepsTheKeyOutsideALease", "userPressesTheChord"],
  ],
  "computer-macos-cursor-path": [
    ["  if (leaseHeld) return\n  if (helper", "  if (helper", "aLostBorderIsNeverHidden", "beginPath"],
    ["  leaseHeld = false\n  borderShown = false", "  leaseHeld = false", "theBorderGoesWithItsLease", "endLease"],
    ["  if (owed > 0) return\n", "", "theHelperOwesOneAnswerAtMost", "offerSample"],
    [
      '  if (path !== "running") return\n  path = "idle"',
      '  if (path !== "running" || helper !== "up") return\n  path = "idle"',
      "theInputGoesOutWhateverTheHelperDoes",
      "helperDies",
      "liveness-violation",
    ],
    [
      "  if (!leaseHeld) return\n  if (owed > 0) helper",
      "  if (!leaseHeld || owed > 0) return\n  if (owed > 0) helper",
      "anUnansweredSampleDoesNotKeepTheLease",
      "sendInput",
      "liveness-violation",
    ],
  ],
  "computer-presence-renderer": [
    ['  still = "taking"', '  still = "taking"\n  markShown = false', "leaseEndKeepsTheMark", "beginStill"],
    ['still = excluded ? "shipped" : "refused"', 'still = "shipped"', "shippedStillHoldsNoOverlay", "finishStill"],
    ["  if (!drawn) {\n    retire()\n    return\n  }\n", "", "onlySeenSamplesAreTraced", "draw"],
    [
      "  leaseHeld = false\n  leaseShown = false\n}\n\n// Timeout",
      "  leaseHeld = false\n  leaseShown = false\n  markShown = false\n}\n\n// Timeout",
      "leaseEndKeepsTheMark",
      "hide",
    ],
    ['  renderer = "retired"\n  helperAlive = false', '  renderer = "retired"', "retiredHelperIsReaped", "draw"],
  ],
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
  "computer-win32-input-guard": [
    ['    phase = "stopped"\n', "", "escapeGivesTheInputBack", "userInput"],
    ['  if (phase !== "guarding") return\n', "", "theEngineStopsWithTheLease", "enginePress"],
    [
      '  if (closed || thread === "answers") return\n  closed = true\n  hooked = false',
      '  if (closed || thread === "answers") return\n  closed = true',
      "aClosedGuardKeepsNothing",
      "watcherSeesTheLoss",
    ],
    ["  if (closed) {\n    disarm()\n    return\n  }\n", "", "aLostGuardIsNeverHealthy", "poll"],
    [
      '  if (closed || thread === "answers") return',
      '  if (closed || thread !== "back") return',
      "awayThreadLosesItsHooks",
      "threadStalls",
      "liveness-violation",
    ],
    [
      '  if (phase !== "yielded") return',
      '  if (phase !== "yielded" || armed) return',
      "aBusySessionCannotKeepTheInput",
      "userInput",
      "liveness-violation",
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
  "computer-win32-foreground-lease": [
    [
      '  if (front === "origin") {\n    front = "target"\n    phase = "switching"\n  } else {\n    phase = "refused"\n  }',
      '  front = "target"\n  phase = "switching"',
      "theUsersWindowStaysInFront",
      "activate",
    ],
    [
      '  if (front === "target") front = "origin"\n  phase = "refused"',
      '  phase = "refused"',
      "aRefusedEntryLeavesNothingBehind",
      "giveBack",
    ],
    [
      '  if (phase !== "releasing") return\n  down = false',
      '  if (phase !== "releasing") return',
      "nothingIsDraggedBack",
      "pointerBack",
    ],
    [
      '  if (front === "target") {\n    front = "origin"\n    desktop = "home"\n  }',
      '  front = "origin"\n  desktop = "home"',
      "theUsersWindowStaysInFront",
      "takeBack",
    ],
  ],
  "computer-win32-lease-assembly": [
    ["  leaseTag = armedTag\n", "  if (leaseTag === 0) leaseTag = armedTag\n", "theGuardKnowsTheLeasesInput", "press"],
    ["  if (escaped || !up) return\n  sentTag", "  if (escaped) return\n  sentTag", "nothingIsSentUnseen", "press"],
    ["  pressed = false\n  held = false", "  held = false", "nothingStaysPressed", "finishCall"],
    [
      '  finish(escaped ? "escape" : "lost")',
      '  finish(up ? "escape" : "lost")',
      "anEscapeIsNeverReportedAsALoss",
      "poll",
    ],
    ["  if (interrupted) return\n", "", "aCallNeverTakesTheLeaseBack", "acquire"],
    [
      "  if (!held || (!escaped && up)) return",
      "  if (!held || !escaped) return",
      "aLostSurfaceEndsTheLease",
      "surfaceGoes",
      "liveness-violation",
    ],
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
}

const { models } = JSON.parse(readFileSync("specs/tla/manifest.json", "utf8"))
assert.ok(models.length > 0, "No models registered")
assert.deepEqual(
  models.map(({ id }) => id).sort(),
  Object.keys(faults).sort(),
  "Expected controls for every registered model and no extras",
)

const modulePath = process.env.TLA_PACKAGE_PATH ?? "tla"
const tla = await import(isAbsolute(modulePath) ? pathToFileURL(modulePath).href : modulePath)

async function check(source, fileName, checkDeadlock) {
  const compiled = await tla.compile({ source, fileName })
  const options = { ...compiled, workers: 1 }
  if (checkDeadlock === true) {
    options.config = { ...tla.parseConfig(compiled.config), checkDeadlock: true }
  }
  return tla.check(options)
}

for (const { id, spec, checkDeadlock } of models) {
  assert.ok(faults[id].length > 0, `${id}: no mutations`)
  const source = readFileSync(spec, "utf8")
  const baseline = await check(source, spec, checkDeadlock)
  assert.equal(baseline.status, "success", `${id}: baseline failed: ${baseline.failure?.message ?? baseline.status}`)
  for (const [before, after, property, action, kind = "invariant-violation"] of faults[id]) {
    const label = `${id}: ${before} -> ${after}`
    const parts = source.split(before)
    assert.equal(parts.length, 2, `${label}: expected exactly one mutation target`)
    const result = await check(parts.join(after), spec, checkDeadlock)
    assert.equal(result.status, kind, `${label}: expected ${property}, got ${result.status}`)
    const { name, trace } = result.violation
    assert.equal(name, property, `${label}: unexpected property`)
    const actions = trace.slice(1).map((step) => step.action)
    assert.equal(actions.at(-1), action, `${label}: unexpected counterexample`)
    console.log(`${id}: ${kind} ${name} via ${actions.join(" -> ")}`)
  }
}
