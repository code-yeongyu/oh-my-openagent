// #17548 / #17375 / #17354. Computer-use session lock probe + fail-closed input gate + cell stop latch.
// Models:
//   - crates/senpi-desktop-safety/src/gate.rs (LockState::{Unlocked, Locked, Unknown}, StopPathReason, gate())
//   - crates/senpi-desktop-backend-macos/src/screen.rs (screen_lock_state, picture_state)
//   - crates/senpi-desktop-session/src/session.rs (capabilities().screen_locked vs screen_lock_state)
//   - crates/omo-computer-session/src/mutate/cell.rs (Cell::Ready / Cell::Stopped latch)
//
// Bounds:
//   lockProbe in {"unlocked", "locked", "unknown"}
//   stopPath in {"global_fresh", "global_stale", "host_relay_fresh", "none"}
//   allowHostRelayOnly, suspended, inputGranted, captureGranted, secureInput, coordValid: boolean
//   cellLatch in {"ready", "stopped_win", "stopped_none"}

type LockProbe = "unlocked" | "locked" | "unknown";
type StopPath = "global_fresh" | "global_stale" | "host_relay_fresh" | "none";
type CellLatch = "ready" | "stopped_win" | "stopped_none";
type PictureState =
  "locked" | "secure_input" | "permission_missing" | "unknown" | "available";
type Decision =
  | "idle"
  | "admitted"
  | "refused_cell_needs_observe"
  | "refused_suspended"
  | "refused_stop_path"
  | "refused_screen_locked"
  | "refused_permission"
  | "refused_frame";

let lockProbe: LockProbe = "unlocked";
let stopPath: StopPath = "global_fresh";
let allowHostRelayOnly = false;
let suspended = false;
let inputGranted = true;
let captureGranted = true;
let secureInput = false;
let coordValid = true;
let cellLatch: CellLatch = "ready";

let lastDecision: Decision = "idle";
let lastAdmittedLock: LockProbe = "unlocked";
let lastAdmittedStop: StopPath = "global_fresh";
let lastAdmittedAllowRelay = false;
let lastAdmittedSuspended = false;
let lastAdmittedInputGranted = true;
let lastAdmittedCell: CellLatch = "ready";
let capScreenLocked = false;
let capLockState: LockProbe = "unlocked";
let pictureState: PictureState = "available";
let observedClearedStoppedNone = false;

function stopPathAvailable(): boolean {
  if (stopPath === "none") return false;
  if (stopPath === "global_stale") return false;
  if (stopPath === "host_relay_fresh" && !allowHostRelayOnly) return false;
  return true;
}

function syncDerived(): void {
  capLockState = lockProbe;
  capScreenLocked = lockProbe === "locked";
  if (lockProbe === "locked") {
    pictureState = "locked";
  } else if (secureInput) {
    pictureState = "secure_input";
  } else if (!captureGranted) {
    pictureState = "permission_missing";
  } else if (lockProbe === "unknown") {
    pictureState = "unknown";
  } else {
    pictureState = "available";
  }
}

export function setLockProbe(next: LockProbe): void {
  if (lockProbe === next) return;
  lockProbe = next;
  syncDerived();
}

export function setStopPath(next: StopPath): void {
  if (stopPath === next) return;
  stopPath = next;
}

export function toggleHostRelayPolicy(): void {
  allowHostRelayOnly = !allowHostRelayOnly;
}

export function toggleSuspended(): void {
  suspended = !suspended;
}

export function toggleInputGranted(): void {
  inputGranted = !inputGranted;
}

export function toggleCaptureGranted(): void {
  captureGranted = !captureGranted;
  syncDerived();
}

export function toggleSecureInput(): void {
  secureInput = !secureInput;
  syncDerived();
}

export function toggleCoordValid(): void {
  coordValid = !coordValid;
}

export function attemptMutate(
  isCoordinate: boolean,
  outcomeStops: boolean,
  hasWindow: boolean,
): void {
  if (cellLatch !== "ready") {
    lastDecision = "refused_cell_needs_observe";
    return;
  }
  if (suspended) {
    lastDecision = "refused_suspended";
    return;
  }
  if (!stopPathAvailable()) {
    lastDecision = "refused_stop_path";
    return;
  }
  if (lockProbe === "locked" || lockProbe === "unknown") {
    lastDecision = "refused_screen_locked";
    return;
  }
  if (!inputGranted) {
    lastDecision = "refused_permission";
    return;
  }
  if (isCoordinate && !coordValid) {
    lastDecision = "refused_frame";
    return;
  }

  lastDecision = "admitted";
  lastAdmittedLock = lockProbe;
  lastAdmittedStop = stopPath;
  lastAdmittedAllowRelay = allowHostRelayOnly;
  lastAdmittedSuspended = suspended;
  lastAdmittedInputGranted = inputGranted;
  lastAdmittedCell = cellLatch;

  if (outcomeStops) {
    cellLatch = hasWindow ? "stopped_win" : "stopped_none";
  }
}

export function observeTarget(matchesWindow: boolean): void {
  if (cellLatch === "stopped_win" && matchesWindow) {
    cellLatch = "ready";
  } else if (cellLatch === "stopped_none" && matchesWindow) {
    observedClearedStoppedNone = false;
  }
}

export function startNewCell(): void {
  if (cellLatch === "ready") return;
  cellLatch = "ready";
}

export function failClosedOnLockedOrUnknown(): boolean {
  return lastDecision !== "admitted" || lastAdmittedLock === "unlocked";
}

export function failClosedOnStopPathAndSuspension(): boolean {
  return (
    lastDecision !== "admitted" ||
    (!lastAdmittedSuspended &&
      (lastAdmittedStop === "global_fresh" ||
        (lastAdmittedStop === "host_relay_fresh" && lastAdmittedAllowRelay)))
  );
}

export function failClosedOnDeniedInput(): boolean {
  return lastDecision !== "admitted" || lastAdmittedInputGranted;
}

export function failClosedOnStoppedCell(): boolean {
  return lastDecision !== "admitted" || lastAdmittedCell === "ready";
}

export function unknownLockDistinguishedFromUnlocked(): boolean {
  return (
    !(lockProbe === "unknown" && capLockState === "unlocked") &&
    (lockProbe === "locked" ? capScreenLocked : !capScreenLocked)
  );
}

export function pictureAvailableRequiresUnlockedAndCapture(): boolean {
  return (
    pictureState !== "available" ||
    (lockProbe === "unlocked" && captureGranted && !secureInput)
  );
}

export function stoppedNoneNeverClearedByObserve(): boolean {
  return !observedClearedStoppedNone;
}
