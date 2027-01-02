#!/usr/bin/env node
import assert from "node:assert/strict"
import { once } from "node:events"
import { readFileSync } from "node:fs"
import { availableParallelism } from "node:os"
import { Worker } from "node:worker_threads"
import { autoModeMutations } from "./auto-mode-mutations.mjs"
import { computerDesktopMutations } from "./computer-desktop-mutations.mjs"
import { childIdentityMutations } from "./child-identity-mutations.mjs"
import { sessionLossMutations } from "./bundled-shell-session-loss-mutations.mjs"
import { computerSessionMutations } from "./computer-session-mutations.mjs"
import { configMigrationLockMutations } from "./config-migration-lock-mutations.mjs"
import { memoryJournalLockMutations } from "./memory-journal-lock-mutations.mjs"
import { flatAdoptionMutations } from "./flat-adoption-mutations.mjs"
import { nativeEntryMutations } from "./native-entry-mutations.mjs"
import { bundledShellMutations } from "./omo-native-bundled-shell-mutations.mjs"
import { postMutationFormatterMutations } from "./post-mutation-formatter-mutations.mjs"
import { evaluateModels } from "./review-evidence.mjs"
import { continuationSteerMutations } from "./ulw-loop-continuation-steer-mutations.mjs"

// #17383: Change one transition at a time. Require both the property and the action that exposes the fault.
const faults = {
  ...computerDesktopMutations,
  "omo-native-bundled-shell": bundledShellMutations,
  "bundled-shell-session-loss": sessionLossMutations,
  "child-identity": childIdentityMutations,
  "native-entry": nativeEntryMutations,
  ...computerSessionMutations,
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
      "load_1",
    ],
    ['  if (find(revision) !== "heap") return\n', "", "blobWrittenOnce", "publish"],
    ["  if (!covered) return\n", "", "liveTextKept", "removeOld"],
  ],
  "remote-attach-open": [
    ['body = abandoned ? "detaching" : "snapshot"', 'body = "snapshot"', "errorLeavesNoAttach", "snapshotArrives"],
    ["if (opened) held = false", "if (opened) held = held", "errorLeavesNoAttach", "answerCaller"],
    ["if (watching) held = false", "if (watching) held = held", "closeLeavesNoAttach", "clientCloses"],
  ],
  "remote-session-copies": [
    [
      '    if (second === listedSecond && secondWhole) gotSecond = "whole"\n    else moving = true\n  }\n  step = "listA2"',
      '    if (second === listedSecond && secondWhole) gotSecond = "whole"\n  }\n  step = "listA2"',
      "severalAreNeverOne",
      "decides",
    ],
    ["  if (moving) {\n    looks++", "  if (false) {\n    looks++", "neverAbsent", "decides"],
  ],
  "remote-session-absence": [
    ["folders === before && ", "", "existingIsNeverAbsent", "opens"],
    [" && behind === behindBefore", "", "existingIsNeverAbsent", "opens"],
    ['  if (unclear) return settle("cannot_say")\n', "", "existingIsNeverAbsent", "opens"],
    [
      '  if (asked !== "absent" && shard === "alive" && busy) return settle("cannot_say")\n',
      '  if (asked !== "absent" && shard === "alive" && busy) return void (step = "check")\n',
      "existingIsNeverAbsent",
      "opens",
    ],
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
  "session-transition-overlap": [
    [
      '  switches--\n  sync("a")',
      '  switches--\n  if (compacting && switches === 0 && buffered) {\n    mark = "compacting"\n    buffered = false\n    delivered = true\n    return\n  }\n  sync("a")',
      "deliversOnlyWhenIdle",
      "switchFail",
    ],
    // Lost closing event: the engine never sends session_switch_failed; wrongly treating the
    // compaction end as its close would release the buffer before session_start (expected: held
    // until session_start drops/delivers it, as today).
    [
      '  compacting = false\n  sync("a")',
      '  compacting = false\n  if (lostSwitch) switches = 0\n  sync("a")',
      "lostEventKeepsBufferHeld",
      "compactEnd",
    ],
  ],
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
  "claim-transcript-scan": [
    [
      "cacheInode !== fileInode || fileSize < cacheOffset || (fileSize === cacheOffset && cacheMtime !== fileMtime)",
      "cacheInode !== fileInode",
      "neverMissesRelease",
      "sweep",
    ],
    ["if (unchanged) {", "if (false) {", "noRedundantRead", "sweep"],
  ],
  "claim-settlement": [
    ["if (ttlExpired && !held)", "if (ttlExpired)", "heldNeverExpires", "carrierSweep"],
    ["if (inTranscript) {", "if (false) {", "atMostOnceDelivery", "deliverQueued"],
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
  "session-window": [
    [
      "  if (added === 1 && codeAt(length - 1) === 3) return -1\n  if (added === 2 && (codeAt(length - 2) === 3 || codeAt(length - 1) === 3)) return -1\n",
      "",
      "factsMatchPresent",
      "hookReadFinish",
    ],
    [
      "      // same position: the newest leaf may still be streaming and is re-read\n      readHead = knownHead\n      readTail = expectedTail()",
      "      // same position: the newest leaf may still be streaming and is re-read\n      readHead = knownHead\n      readTail = knownTail",
      "factsMatchPresent",
      "hookReadFinish",
    ],
    [
      "          const knownLength = (knownHead >= 0 ? 1 : 0) + 1\n          settledHead = codeAt(knownLength - 1)",
      "          const knownLength = (knownHead >= 0 ? 1 : 0) + 1\n          settledHead = knownTail",
      "factsMatchPresent",
      "hookReadFinish",
    ],
    ["    if (presentLeaf() !== leaf) return -1", "    if (false) return -1", "factsMatchPresent", "hookReadFinish"],
    [
      "  if (readLeaf !== presentLeaf() || readCount !== count) {",
      "  if (false) {",
      "factsMatchPresent",
      "hookReadFinish",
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
    ["  const heard = signal\n", '  const heard: Signal = "none"\n', "escapeIsNeverLost", "otherEnd"],
    ["  if (why !== asked) interrupted = true\n", "", "callNeverTakesBackALease", "acquire"],
    [
      '  if (pending === "escape" || heard === "escape") why',
      '  if (heard === "escape") why',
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
  "memory-journal-lock": memoryJournalLockMutations,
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
  "computer-x11-background-click": [
    ['press = "waiting"\n', 'press = "waiting"\n  downs += 1\n', "noButtonIsLeftDown", "pressDown"],
    [
      'if (stopped || !aimed || press !== "waiting") return',
      'if (!aimed || press !== "waiting") return',
      "nothingIsSentAfterAStop",
      "release",
    ],
    ['  if (owner !== "listed") return\n', "", "nothingIsSentToAnotherProcess", "release"],
    [
      '  press = "none"\n}\n\nexport function pressDown',
      "}\n\nexport function pressDown",
      "aClickBelongsToOneCall",
      "release",
    ],
    ["reading = true\n  shown = false", "reading = true", "noFrameHoldsTheMark", "finishRead"],
    ["  shown = wanted\n", "  shown = true\n", "aReadLeavesTheMarkAsItWas", "finishRead"],
  ],
  "computer-win32-input-guard": [
    [
      "  if (closed || ended) {\n    isDrained(kind)",
      '  if (kind !== "escape" && (closed || ended)) {\n    isDrained(kind)',
      "everyEscapeIsToldOrPasses",
      "settle",
    ],
    [
      "  if (closed || ended) {\n    isDrained(kind)",
      '  if (closed || ended) {\n    if (kind === "escape") unread = true\n    else isDrained(kind)',
      "everyEscapeIsToldOrPasses",
      "settle",
    ],
    ["  if (escape) unread = false\n", "", "everyEscapeIsToldOrPasses", "disarm"],
    [
      '  closed = true\n  watcher = "removing"',
      '  closed = true\n  escape = false\n  watcher = "removing"',
      "everyEscapeIsToldOrPasses",
      "disarm",
    ],
    [
      "    escape = false\n    unread = false\n",
      "    escape = false\n    closed = false\n    unread = false\n",
      "aClosedGuardKeepsNothing",
      "pollTakes",
    ],
    [
      '    unread = true\n    phase = "stopped"\n',
      "    unread = true\n",
      "theEngineStopsWithTheLease",
      "enginePresses",
    ],
    ['  if (lossRead) {\n    session = "ending"\n    return\n  }\n', "", "aLostGuardIsNeverHealthy", "pollTakes"],
    ['  thread = "answers"\n  closed = true\n}', '  thread = "answers"\n}', "noUserKeyStaysDown", "settle"],
    [
      '  if (down && kind !== "escape" && !closed && !limit) {\n',
      '  if (down && kind === "press" && !closed && !limit) {\n',
      "aDrainedKeyIsNotSeen",
      "settle",
    ],
    [
      "  ended = true\n  limit = false\n  phase",
      '  ended = true\n  watcher = "done"\n  limit = false\n  phase',
      "hooksOutliveALeaseOnlyToDrain",
      "disarm",
    ],
    [
      '  if (thread === "answers" && !closed && !(',
      '  if (thread !== "ended" && !closed && !(',
      "awayThreadLosesItsHooks",
      "userPressesTheKey",
      "liveness-violation",
    ],
    [" && !(ended && (limit || !down))) return", ") return", "aDrainEnds", "settle", "liveness-violation"],
    [
      '(phase === "guarding" && !ended)) return\n  limit',
      "!ended) return\n  limit",
      "aBusySessionCannotKeepTheInput",
      "theKeyRepeats",
      "liveness-violation",
    ],
    [
      '(kind !== "press" || !down || limit)',
      '(kind !== "press" || !down)',
      "aHeldKeyComesBack",
      "settle",
      "liveness-violation",
    ],
    ["    const keep = down && !before\n", "    const keep = down || before\n", "noUserKeyStaysDown", "settle"],
  ],
  "computer-win32-lease-handover": [
    [
      "  taken = lives && (last || takenDrains())\n",
      "  taken = false\n",
      "aKeyTakenOverIsNoInputOfTheNextLease",
      "oldThreadSettles",
    ],
    [
      '  if (kind === "release") taken = false\n  if (!keep)',
      "  if (!keep)",
      "aNewPressIsNeverTakenForAnOldOne",
      "settle",
    ],
    [
      '  const lives = !closed && thread === "answers"\n',
      "  const lives = !closed\n",
      "aNewPressIsNeverTakenForAnOldOne",
      "settle",
    ],
    ['  if (!keep && kind === "press") before = true\n', "", "noUserKeyStaysDown", "settle"],
    ["  before = true\n  taken = false\n", "  taken = false\n", "noUserKeyStaysDown", "settle"],
    [
      "  if (down && !closed && !limit) {\n",
      '  if (down && kind === "press" && !closed && !limit) {\n',
      "aDrainedKeyIsNotSeen",
      "settle",
    ],
    [
      "  ended = true\n  limit = false\n  session",
      '  ended = true\n  watcher = "done"\n  limit = false\n  session',
      "hooksOutliveALeaseOnlyToDrain",
      "disarm",
    ],
    [
      " && !(ended && (limit || !(down || takenDrains())))) return",
      ") return",
      "aDrainEnds",
      "theKeyRepeats",
      "liveness-violation",
    ],
    [
      '  if (kind === "press" && takenLimit) taken = false\n',
      '  if (kind === "press" && takenLimit) return\n',
      "aKeyIsTheUsersPastTheOldLimit",
      "theKeyRepeats",
      "liveness-violation",
    ],
    ['  if (kind === "press" && takenLimit) taken = false\n', "", "aPressPastTheOldLimitIsThisLeasesInput", "settle"],
    [
      '  if (kind === "press" && isEscape && !ended && !closed) taken = false\n',
      "",
      "anEscapeIsAlwaysOneToThisLease",
      "settle",
    ],
    [
      "  if (!before) down = true\n  heard",
      "  if (!before && !isEscape) down = true\n  heard",
      "theReleaseOfAWithheldPressReachesNoApp",
      "settle",
    ],
  ],
  "computer-win32-held-keys": [
    [
      '/** judge.rs, `put`. @fair */\nexport function put() {\n  if (press !== "weighed") return\n  press = second ? "repeated" : "added"\n  second = true\n}\n\n/** judge.rs, `conclude`, with `Report::record`, one compare-and-swap. @fair */\nexport function record() {\n  if (press !== "added" && press !== "repeated") return\n  if ((!ended && !lost) || (press === "repeated" && !lost && !limit)) {\n    press = "recorded"\n    return\n  }\n  press = "refused"\n  second = false\n}\n\n/** os.rs, `withholds` returns, and the hook procedure after it. @fair */\nexport function answer() {\n  if (press !== "recorded" && press !== "refused") return\n  secondIsKept = press === "recorded"\n  secondIsSeen = press === "refused"\n  press = "none"\n}',
      '/** @fair */\nexport function record() {\n  if (press !== "weighed") return\n  press = "added"\n  if (ended || lost) press = second && !lost && !limit ? "recorded" : "refused"\n  if (press === "refused") second = false\n}\n\n/** @fair */\nexport function add() {\n  if (press !== "added") return\n  press = "recorded"\n  second = true\n}\n\n/** @fair */\nexport function answer() {\n  if (press !== "recorded" && press !== "refused") return\n  secondIsKept = press === "recorded"\n  secondIsSeen = press === "refused"\n  press = "none"\n}',
      "aWithheldKeyKeepsTheHooks",
      "answer",
    ],
    [
      "// mod.rs, `disarm`: `Report::end`, one swap.\nexport function end() {\n  if (ended) return\n  ended = true\n}\n\n/** mod.rs, `disarm`: `Report::is_over`. @fair */\nexport function look() {\n  if (!ended || looked) return\n  looked = true\n  if (isEmpty()) hooked = false\n}",
      "export function look() {\n  if (looked) return\n  looked = true\n  if (isEmpty()) hooked = false\n}\n\n/** @fair */\nexport function end() {\n  if (!looked || ended) return\n  ended = true\n}",
      "aWithheldKeyKeepsTheHooks",
      "firstGoesDown",
    ],
    [
      "  looked = true\n  if (isEmpty()) hooked = false\n",
      "  looked = true\n  hooked = false\n",
      "aWithheldKeyKeepsTheHooks",
      "look",
    ],
    [
      '/** judge.rs, `put`. @fair */\nexport function put() {\n  if (press !== "weighed") return\n  press = second ? "repeated" : "added"\n  second = true\n}\n\n/** judge.rs, `conclude`, with `Report::record`, one compare-and-swap. @fair */\nexport function record() {\n  if (press !== "added" && press !== "repeated") return\n  if ((!ended && !lost) || (press === "repeated" && !lost && !limit)) {\n    press = "recorded"\n    return\n  }\n  press = "refused"\n  second = false\n}\n\n/** os.rs, `withholds` returns, and the hook procedure after it. @fair */\nexport function answer() {\n  if (press !== "recorded" && press !== "refused") return\n  secondIsKept = press === "recorded"\n  secondIsSeen = press === "refused"\n  press = "none"\n}\n\nconst isEmpty = () => !first && !second\n\n// drain.rs, `go_on`, in the hooks of the next lease.\nexport function firstComesUp() {\n  if (!nextIsIn || !first) return\n  first = false\n  firstIsKept = false\n}',
      '/** @fair */\nexport function record() {\n  if (press !== "weighed") return\n  press = "added"\n  if (ended || lost) press = second && !lost && !limit ? "recorded" : "refused"\n  if (press === "refused") second = false\n  if (press === "added") recorded = true\n}\n\n/** @fair */\nexport function add() {\n  if (press !== "added") return\n  press = "recorded"\n  second = true\n}\n\n/** @fair */\nexport function answer() {\n  if (press !== "recorded" && press !== "refused") return\n  secondIsKept = press === "recorded"\n  secondIsSeen = press === "refused"\n  press = "none"\n}\n\nlet recorded = false\nlet sawNone = false\nlet cleared = false\nconst isEmpty = () => cleared || !(recorded || first || second)\n\nexport function firstComesUp() {\n  if (!nextIsIn || !first) return\n  first = false\n  firstIsKept = false\n  sawNone = !second\n}\n\n/** @fair */\nexport function clearTheBit() {\n  if (!sawNone) return\n  sawNone = false\n  cleared = true\n}',
      "aWithheldKeyKeepsTheHooks",
      "beat",
    ],
    ['  press = "refused"\n  second = false\n', '  press = "refused"\n', "aPressThatPassedIsNotKept", "answer"],
    [
      '(press === "repeated" && !lost && !limit)) {\n    press = "recorded"\n    return\n  }',
      '(press === "repeated" && !lost && !limit)) {\n    if (ended) second = false\n    press = "recorded"\n    return\n  }',
      "onlyItsOwnKeyIsTakenOut",
      "record",
    ],
    ["!(limit || isEmpty())", "!isEmpty()", "theHooksGo", "nextLeaseBegins", "liveness-violation"],
  ],
  "computer-win32-foreground-lease": [
    [
      '  if (front === "user") {\n    finish()\n    return\n  }\n  if (isAgain()',
      "  if (isAgain()",
      "theUsersWindowStaysInFront",
      "activate",
    ],
    [
      'const grants = () => lastInput === "engine"',
      "const grants = () => true",
      "theUsersWindowStaysInFront",
      "activate",
    ],
    [
      '  if (userPointed || phase === "pointerRead") return',
      "  if (userPointed) return",
      "theUsersPointerStays",
      "movePointerBack",
    ],
    [
      '  if (entering) leg = "giveBack"\n  else if',
      '  if (entering) {\n    phase = "refused"\n    return\n  }\n  if',
      "aRefusedEntryLeavesNothingBehind",
      "tryOnceMore",
    ],
    [
      '  readBack = desktop\n  readFront = front\n  phase = "done"\n}\n\n/** A desktop',
      '  readFront = front\n  phase = "done"\n}\n\n/** A desktop',
      "anEndedLeaseGivesEverythingBack",
      "checkTheFront",
    ],
    [
      '  if (phase !== "waiting" || settling) return',
      '  if (phase !== "waiting") return',
      "anEntryTheUserLeftAloneSucceeds",
      "seeTheFront",
    ],
    ["  if (tries === 2) {", "  if (tries === 2 || !entering) {", "aLeaseTheUserLeftAloneComesHome", "seeTheFront"],
    ["  if (tries === 2) {", "  if (tries === 3) {", "thereIsOneRetry", "tryOnceMore"],
    ["  if (disturbed || typed || isShort) {", "  if (isShort) {", "noRetryAgainstTheUser", "tryOnceMore"],
    [
      '  if (phase !== "releasing") return\n  down = false',
      '  if (phase !== "releasing") return',
      "nothingIsDraggedBack",
      "movePointerBack",
    ],
    [
      '  if (phase !== "arriving" || desktop !== (entering ? "away" : "home")) return',
      '  if (phase !== "arriving") return',
      "inputWaitsForTheTargetsDesktop",
      "press",
    ],
    ["    if (isShort) {\n      finish()\n      return\n    }\n", "", "aRetryNeverOutlivesTheAttempt", "activate"],
    [
      '  if (isAgain() && typed) {\n    if (leg === "handBack") giveUp()\n    else finish()\n    return\n  }\n',
      "",
      "noRetryAgainstTheUser",
      "checkTheFront",
    ],
    [
      '  else if (front === "origin" && !disturbed && !typed) leg = "turnBack"\n',
      "",
      "theWindowInFrontIsSeen",
      "tryOnceMore",
    ],
    [
      'leg === "giveBack" && !gaveBackAgain',
      'leg === "giveBack" && gaveBackAgain',
      "aRefusedEntryLeavesNothingBehind",
      "activate",
    ],
    [
      '  if (phase !== "showing" || !(seen || typed)) return',
      '  if (phase !== "showing") return',
      "anEntryTheUserLeftAloneSucceeds",
      "seeTheFront",
    ],
  ],

  "computer-win32-lease-assembly": [
    [
      "  leaseTag = armedTag\n",
      "  if (leaseTag === 0) leaseTag = armedTag\n",
      "theGuardKnowsTheLeasesInput",
      "pressTheButton",
    ],
    [
      '  if (lease !== "releasing") return\n  pressed = false\n',
      '  if (lease !== "releasing") return\n',
      "nothingStaysPressed",
      "lastWord",
    ],
    [
      '    check = "none"\n    lease = "releasing"\n',
      '    check = "passed"\n',
      "nothingIsSentAfterTheLossIsSeen",
      "pressTheButton",
    ],
    ['sentUnseen += 1\n  check = "none"\n', "sentUnseen += 1\n", "onlyOneUnitIsSentUnseen", "releaseTheButton"],
    [
      '  end = escaped ? "escape" : asked\n',
      '  end = asked === "lost" ? "lost" : escaped ? "escape" : asked\n',
      "anEscapeIsNeverReportedAsALoss",
      "lastWord",
    ],
    ['  end = escaped ? "escape" : asked\n', "  end = asked\n", "escapeIsRecorded", "lastWord"],
    [" || leases === 2 || interrupted) return", " || leases === 2) return", "aCallNeverTakesTheLeaseBack", "arm"],
    [
      "  if (sawEscape || !up) {",
      '  if (!sawEscape && !up) {\n    check = "none"\n    return\n  }\n  if (sawEscape) {',
      "aLostSurfaceEndsTheLease",
      "checkTheInput",
      "liveness-violation",
    ],
    [
      "  sawEscape = escaped\n",
      "  sawEscape = false\n",
      "anEscapeEndsTheLease",
      "checkTheSurface",
      "liveness-violation",
    ],
  ],
  "computer-wayland-stop-chord": [
    // The engine introduced itself once, to the first portal: after a restart it stayed deaf.
    ['met === now ? "open"', 'met > 0 ? "open"', "armingAtAPortalThatStaysWorks", "open"],
    ["    met = named\n", "", "armingAtAPortalThatStaysWorks", "open"],
    ["  heard = seen\n", "  if (heard === 0) heard = seen\n", "armingAtAPortalThatStaysWorks", "meet"],
    ["  heard = seen\n  chord = false\n", "  heard = seen\n", "anArmedChordIsListenedFor", "hear"],
    ["  if (ours || rival) return\n", "  if (rival) return\n", "anArmedChordIsListenedFor", "rivalArms"],
    // The introduction itself started the portal: the bus kept it, handed it over after the engine
    // had given up, and the next one was rejected.
    ["  // Nothing is left behind.\n", "  late = now + 1\n", "armingAtAPortalThatStaysWorks", "register"],
    ["registered === now && asked !== now", "registered === now", "armingAtAPortalThatStaysWorks", "register"],
    ["  if (named !== found) {\n", "  if (true) {\n", "armingAtAPortalThatStaysWorks", "register"],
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
  "sync-resume": [
    ['  else if (entry === "idle") entry = "starting"\n', "", "openedSessionSyncs", "openSession"],
    ['  entry = lookAgain ? "starting" : "idle"', '  entry = "idle"', "openedSessionSyncs", "settle"],
    ["  if (closing) arriving += 1\n  else enter()", "  enter()", "oneEngineAtATime", "readSwitch"],
    [
      '  if (entry !== "idle" || !on || closing) return',
      '  if (entry !== "idle" || !on) return',
      "oneEngineAtATime",
      "readSwitch",
    ],
    ['  entry = "absent"\n  lookAgain = false', "  lookAgain = false", "heldExactlyBySessions", "closeSession"],
  ],
  "startup-request-gate": [
    [
      "  inputSeen = true\n  quietProgress = 0\n",
      '  inputSeen = true\n  openBy("input")\n',
      "inputDoesNotOpenGate",
      "input",
    ],
    [
      "export function answer() {\n  answerSeen = true\n}",
      'export function answer() {\n  answerSeen = true\n  openBy("answer")\n}',
      "answerIsNotTheGate",
      "answer",
    ],
    [
      '  if (!shutdown) openBy("request")',
      "  // old rule: request left did not open the gate",
      "requestLeftOpensGate",
      "requestLeft",
    ],
    [
      'if (quietProgress >= 2) openBy("quiet")',
      "if (quietProgress >= 2) runQueued()",
      "quietElapsedOpensGate",
      "typing",
    ],
    ['if (maxProgress >= 4) openBy("limit")', "if (maxProgress >= 4) runQueued()", "limitOpensGate", "typing"],
    ['  if (gate === "open") return\n', "", "openedAtMostOnce", "requestLeft"],
    ["  shutdown = true\n  queued = false\n", "  shutdown = true\n", "shutdownDropsQueued", "stop"],
    [
      "export function typing() {\n  typed = true\n  advance()\n}",
      'export function typing() {\n  typed = true\n  quietProgress = 0\n  if (maxProgress < 4) maxProgress += 1\n  if (maxProgress >= 4) openBy("limit")\n}',
      "typingWithoutInputOpensOnQuiet",
      "typing",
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
  // Several endless runs can break a liveness property, and the Node.js version decides which one the checker shows.
  if (status === "liveness-violation") found.action = expected.action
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
