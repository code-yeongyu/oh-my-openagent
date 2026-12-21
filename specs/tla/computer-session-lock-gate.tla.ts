// allow: SIZE_OK - one TLA-ts state machine compiles as a single file and these four lock surfaces share one state space.
// #17375. A macOS session lock probe has three outcomes: locked, unlocked or
// unreadable. An unreadable probe must never read as unlocked, never authorize a
// picture, and never admit input. Capabilities keep the legacy boolean separate
// from the explicit state; doctor and /computer status resolve both fields and a
// legacy denied-capture fallback without claiming unlocked. The safety gate runs
// its checks in one fixed order and the first refusal wins.
type LockProbe = "locked" | "unlocked" | "unknown"
type LockState = "unlocked" | "locked" | "unknown"
type StopPath = "none" | "global" | "host_relay"
type GlobalFailure = "none" | "accessibility_denied" | "secure_input"
type StopStatus =
  | "available"
  | "accessibility-denied"
  | "no-global-listener"
  | "heartbeat-stale"
  | "host-relay-not-allowed"
  | "secure-input-active"
// `skylight-canary-failed` is reported on capabilities.stopReason by the macOS
// input canary; stop_path_unavailable never returns it.
type StopPathReason =
  | "none"
  | "accessibility-denied"
  | "no-global-listener"
  | "heartbeat-stale"
  | "host-relay-not-allowed"
  | "skylight-canary-failed"
  | "secure-input-active"
type GateOutcome =
  | "ok"
  | "suspended"
  | "stop-path-unavailable"
  | "permission-denied"
  | "screen-locked"
  | "frame-refused"
  | "invalid-frame"
  | "identity-changed"
type FrameIssue = "none" | "refused" | "stale" | "identity-changed"
type PictureState = "available" | "locked" | "secure-input" | "permission-missing" | "unknown"
type ExplicitLock = "locked" | "unlocked" | "unknown" | "absent"
type WireBackend = "quartz" | "unavailable"
type ResolvedLock = "locked" | "unlocked" | "unknown"
type Surface = "init" | "screen" | "wire" | "stop" | "gate"

let surface: Surface = "init"

let probe: LockProbe = "unlocked"
let secureInput = false
let capturePermission = true
let screenLockState: LockProbe = "unlocked"
let capabilitiesScreenLocked = false
let displayCount = 2
let gateLockFromProbe: LockState = "unlocked"
let pictureState: PictureState = "available"

let wireExplicit: ExplicitLock = "unlocked"
let wireLegacy = false
let wireBackend: WireBackend = "quartz"
let wireCapturePermission = true
let doctorResolved: ResolvedLock = "unlocked"
let toolResolved: ResolvedLock = "unlocked"

let stopChecked = false
let stopPath: StopPath = "global"
let stopHeartbeatFresh = true
let stopGlobalFailure: GlobalFailure = "none"
let stopAllowHostRelayOnly = false
let stopStatus: StopStatus = "available"
let stopReason: StopPathReason = "none"

let gateStage: 0 | 1 | 2 = 0
let gateSuspended = false
let gateStopStatus: StopStatus = "available"
let gateLock: LockState = "unlocked"
let gateInputGranted = true
let gateCoordinate = false
let gateFrameIssue: FrameIssue = "none"
let gateOutcome: GateOutcome = "ok"

export function startScreen() {
  if (surface !== "init") return
  surface = "screen"
}

// MacScreen::screen_lock_state, session capabilities and picture_state. Capture
// permission never changes the lock state; it only removes the display count and
// supplies a definite picture blocker.
export function readScreen(probeResult: LockProbe, secure: boolean, capture: boolean) {
  if (surface !== "screen") return
  probe = probeResult
  secureInput = secure
  capturePermission = capture
  screenLockState = probeResult
  capabilitiesScreenLocked = probeResult === "locked"
  displayCount = capture ? 2 : 0
  gateLockFromProbe = probeResult

  // Locked > SecureInput > PermissionMissing > Unknown > Available.
  if (probeResult === "locked") {
    pictureState = "locked"
  } else if (secure) {
    pictureState = "secure-input"
  } else if (!capture) {
    pictureState = "permission-missing"
  } else if (probeResult === "unknown") {
    pictureState = "unknown"
  } else {
    pictureState = "available"
  }
}

export function startWire() {
  if (surface !== "init") return
  surface = "wire"
}

// computer-use-doctor.js resolveScreenLock and senpi-desktop-tool describeScreenLock.
export function resolveWire(explicit: ExplicitLock, legacy: boolean, backend: WireBackend, capture: boolean) {
  if (surface !== "wire") return
  wireExplicit = explicit
  wireLegacy = legacy
  wireBackend = backend
  wireCapturePermission = capture

  if (explicit !== "absent") {
    doctorResolved = explicit === (legacy ? "locked" : "unlocked") ? explicit : "unknown"
  } else if (backend === "unavailable" || (backend === "quartz" && !capture && !legacy)) {
    doctorResolved = "unknown"
  } else {
    doctorResolved = legacy ? "locked" : "unlocked"
  }

  if (explicit !== "absent") {
    if (explicit === (legacy ? "locked" : "unlocked")) {
      toolResolved = legacy ? "locked" : "unlocked"
    } else {
      toolResolved = "unknown"
    }
  } else if (backend === "unavailable" || (backend === "quartz" && !capture && !legacy)) {
    toolResolved = "unknown"
  } else {
    toolResolved = legacy ? "locked" : "unlocked"
  }
}

export function startStopPath() {
  if (surface !== "init") return
  surface = "stop"
}

// SupervisorStatus::stop_path_unavailable
export function resolveStopPath(
  activeStopPath: StopPath,
  heartbeatFresh: boolean,
  globalFailure: GlobalFailure,
  allowHostRelayOnly: boolean,
) {
  if (surface !== "stop" || stopChecked) return
  stopPath = activeStopPath
  stopHeartbeatFresh = heartbeatFresh
  stopGlobalFailure = globalFailure
  stopAllowHostRelayOnly = allowHostRelayOnly
  if (activeStopPath === "none") {
    if (globalFailure === "accessibility_denied") stopReason = "accessibility-denied"
    else if (globalFailure === "secure_input") stopReason = "secure-input-active"
    else stopReason = "no-global-listener"
  } else if (activeStopPath === "host_relay" && !allowHostRelayOnly) {
    if (globalFailure === "accessibility_denied") stopReason = "accessibility-denied"
    else if (globalFailure === "secure_input") stopReason = "secure-input-active"
    else stopReason = "host-relay-not-allowed"
  } else if (!heartbeatFresh) {
    stopReason = "heartbeat-stale"
  } else {
    stopReason = "none"
  }
  stopStatus = stopReason === "none" ? "available" : stopReason
  stopChecked = true
}

export function resetStopPath() {
  if (surface !== "stop" || !stopChecked) return
  stopPath = "global"
  stopHeartbeatFresh = true
  stopGlobalFailure = "none"
  stopAllowHostRelayOnly = false
  stopStatus = "available"
  stopReason = "none"
  stopChecked = false
}

export function startGate() {
  if (surface !== "init") return
  surface = "gate"
}

// gate(): suspension, stop path, lock, input permission, then coordinate frame
// checks. Unknown lock is fail-closed with Locked.
export function setGateSupervisor(suspension: boolean, stop: StopStatus) {
  if (surface !== "gate" || gateStage !== 0) return
  gateSuspended = suspension
  gateStopStatus = stop
  gateStage = 1
}

export function requestGate(lock: LockState, grant: boolean, coordinate: boolean, frame: FrameIssue) {
  if (surface !== "gate" || gateStage !== 1) return
  gateLock = lock
  gateInputGranted = grant
  gateCoordinate = coordinate
  gateFrameIssue = frame

  if (gateSuspended) {
    gateOutcome = "suspended"
  } else if (gateStopStatus !== "available") {
    gateOutcome = gateStopStatus === "accessibility-denied" ? "permission-denied" : "stop-path-unavailable"
  } else if (lock !== "unlocked") {
    gateOutcome = "screen-locked"
  } else if (!grant) {
    gateOutcome = "permission-denied"
  } else if (coordinate && frame === "refused") {
    gateOutcome = "frame-refused"
  } else if (coordinate && frame === "stale") {
    gateOutcome = "invalid-frame"
  } else if (coordinate && frame === "identity-changed") {
    gateOutcome = "identity-changed"
  } else {
    gateOutcome = "ok"
  }
  gateStage = 2
}

export function resetGate() {
  if (surface !== "gate" || gateStage !== 2) return
  gateSuspended = false
  gateStopStatus = "available"
  gateLock = "unlocked"
  gateInputGranted = true
  gateCoordinate = false
  gateFrameIssue = "none"
  gateOutcome = "ok"
  gateStage = 0
}

export const capabilitiesLegacyMatchesExplicitLock = () => capabilitiesScreenLocked === (screenLockState === "locked")
export const deniedCaptureKeepsLockState = () =>
  capturePermission ||
  (screenLockState === probe && displayCount === 0 && capabilitiesScreenLocked === (probe === "locked"))
export const admissionLockMirrorsProbe = () =>
  (gateLockFromProbe === "unknown") === (probe === "unknown") &&
  (gateLockFromProbe === "locked") === (probe === "locked")

export const pictureOnlyAvailableWhenUnlockedAndUnblocked = () =>
  pictureState !== "available" || (probe === "unlocked" && !secureInput && capturePermission)
export const lockedProbeReportsLockedPicture = () => probe !== "locked" || pictureState === "locked"
export const unreadableLockWithNoBlockerIsUnknown = () =>
  !(probe === "unknown" && !secureInput && capturePermission) || pictureState === "unknown"
export const secureInputOutranksUnreadableLock = () =>
  !(probe === "unknown" && secureInput) || pictureState === "secure-input"
export const permissionMissingOutranksUnreadableLock = () =>
  !(probe === "unknown" && !secureInput && !capturePermission) || pictureState === "permission-missing"

export const doctorAndToolAgree = () => doctorResolved === toolResolved
export const consistentExplicitFieldsResolve = () =>
  wireExplicit === "absent" ||
  wireLegacy !== (wireExplicit === "locked") ||
  (doctorResolved === wireExplicit && toolResolved === wireExplicit)
export const contradictoryLockFieldsResolveUnknown = () =>
  wireExplicit === "absent" ||
  wireLegacy === (wireExplicit === "locked") ||
  (doctorResolved === "unknown" && toolResolved === "unknown")
export const legacyQuartzDeniedFalseIsUnknown = () =>
  !(wireExplicit === "absent" && wireBackend === "quartz" && !wireCapturePermission && !wireLegacy) ||
  (doctorResolved === "unknown" && toolResolved === "unknown")
export const unavailableBackendIsUnknown = () =>
  !(wireExplicit === "absent" && wireBackend === "unavailable") ||
  (doctorResolved === "unknown" && toolResolved === "unknown")
export const unlockedStatusNeedsUnlockedEvidence = () =>
  doctorResolved !== "unlocked" ||
  (!wireLegacy && (wireExplicit !== "absent" || (wireBackend === "quartz" && wireCapturePermission)))
export const lockedStatusNeedsLegacyTrue = () => doctorResolved !== "locked" || wireLegacy

export const stopStatusMatchesReason = () => stopStatus === (stopReason === "none" ? "available" : stopReason)
export const noGlobalListenerReason = () =>
  !(stopPath === "none" && stopGlobalFailure === "none") || stopReason === "no-global-listener"
export const globalFailureBeatsStopPathPolicy = () =>
  stopGlobalFailure === "none" ||
  !(stopPath === "none" || (stopPath === "host_relay" && !stopAllowHostRelayOnly)) ||
  stopReason === (stopGlobalFailure === "accessibility_denied" ? "accessibility-denied" : "secure-input-active")
export const hostRelayNeedsOptIn = () =>
  !(stopPath === "host_relay" && !stopAllowHostRelayOnly && stopGlobalFailure === "none") ||
  stopReason === "host-relay-not-allowed"
export const staleHeartbeatFailsAuthorizingPath = () =>
  !((stopPath === "global" || (stopPath === "host_relay" && stopAllowHostRelayOnly)) && !stopHeartbeatFresh) ||
  stopReason === "heartbeat-stale"
export const freshAuthorizingPathIsAvailable = () =>
  !((stopPath === "global" || (stopPath === "host_relay" && stopAllowHostRelayOnly)) && stopHeartbeatFresh) ||
  stopReason === "none"

export const suspendedOutranksEveryOtherCheck = () => gateStage !== 2 || !gateSuspended || gateOutcome === "suspended"
export const stopPathOutranksLockAndPermission = () =>
  gateStage !== 2 ||
  !(!gateSuspended && gateStopStatus !== "available") ||
  gateOutcome === (gateStopStatus === "accessibility-denied" ? "permission-denied" : "stop-path-unavailable")
export const stopPathOutcomeMatchesStatus = () =>
  gateStage !== 2 ||
  ((gateStopStatus !== "accessibility-denied" || gateSuspended || gateOutcome === "permission-denied") &&
    (gateStopStatus === "available" ||
      gateStopStatus === "accessibility-denied" ||
      gateSuspended ||
      gateOutcome === "stop-path-unavailable"))
export const lockRefusesLockedAndUnknownStates = () =>
  gateStage !== 2 ||
  !(!gateSuspended && gateStopStatus === "available" && gateLock !== "unlocked") ||
  gateOutcome === "screen-locked"
export const permissionPrecedesFrameChecks = () =>
  gateStage !== 2 ||
  !(!gateSuspended && gateStopStatus === "available" && gateLock === "unlocked" && !gateInputGranted) ||
  gateOutcome === "permission-denied"
export const coordinateFrameChecksRunInOrder = () =>
  gateStage !== 2 ||
  !(
    !gateSuspended &&
    gateStopStatus === "available" &&
    gateLock === "unlocked" &&
    gateInputGranted &&
    gateCoordinate
  ) ||
  gateOutcome ===
    (gateFrameIssue === "refused"
      ? "frame-refused"
      : gateFrameIssue === "stale"
        ? "invalid-frame"
        : gateFrameIssue === "identity-changed"
          ? "identity-changed"
          : "ok")
export const nonCoordinateSkipsFrameChecks = () =>
  gateStage !== 2 ||
  !(
    !gateSuspended &&
    gateStopStatus === "available" &&
    gateLock === "unlocked" &&
    gateInputGranted &&
    !gateCoordinate
  ) ||
  gateOutcome === "ok"
export const gateAllowsOnlyWhenEveryCheckPasses = () =>
  gateStage !== 2 ||
  gateOutcome !== "ok" ||
  (!gateSuspended &&
    gateStopStatus === "available" &&
    gateLock === "unlocked" &&
    gateInputGranted &&
    (!gateCoordinate || gateFrameIssue === "none"))
