// #17548 / #17355. Computer-use foreground lease origin, Space visit, restore, 10s idle expiry, and preview cancel.
// Models:
//   - crates/omo-computer-session/src/grant/origin.rs (Control::begin_lease, visit, finish_lease, Lease::restore)
//   - crates/omo-computer-session/src/grant/preview.rs (pending preview discard on lease end)
//
// Bounds:
//   space in {"S1", "S2", "S3"}
//   frontWin in {"W_user", "W_target", "W_other"}
//   idleTicks in 0..2 (2 represents the 10_000 ms AFTER_REPORT_MS expiry)

type Space = "S1" | "S2" | "S3";
type Win = "W_user" | "W_target" | "W_other";
type RestoreStatus = "none" | "restored" | "user_moved_on" | "failed";

let currentSpace: Space = "S1";
let frontWin: Win = "W_user";
let leaseActive = false;
let originSpace: Space = "S1";
let originWin: Win = "W_user";
let visitVerified = false;
let idleTicks: 0 | 1 | 2 = 0;
let userMovedSpace = false;
let userMovedFront = false;
let previewActive = false;
let lastSpaceRestore: RestoreStatus = "none";
let lastFocusRestore: RestoreStatus = "none";
let overwroteUserMove = false;

function endLeaseInternal(): void {
  leaseActive = false;
  previewActive = false;
  idleTicks = 0;
  if (userMovedSpace) {
    lastSpaceRestore = "user_moved_on";
  } else {
    currentSpace = originSpace;
    lastSpaceRestore = "restored";
  }
  if (userMovedFront) {
    lastFocusRestore = "user_moved_on";
  } else {
    frontWin = originWin;
    lastFocusRestore = "restored";
  }
  if (
    (userMovedSpace && lastSpaceRestore === "restored") ||
    (userMovedFront && lastFocusRestore === "restored")
  ) {
    overwroteUserMove = true;
  }
}

export function acquireLeaseAndVisit(
  targetSpace: Space,
  osSwitchesSpace: boolean,
): void {
  if (leaseActive) return;
  originSpace = currentSpace;
  originWin = frontWin;
  userMovedSpace = false;
  userMovedFront = false;
  idleTicks = 0;
  if (targetSpace !== currentSpace) {
    if (!osSwitchesSpace) {
      visitVerified = false;
      return;
    }
    currentSpace = targetSpace;
  }
  frontWin = "W_target";
  leaseActive = true;
  visitVerified = true;
  previewActive = true;
}

export function userChangesSpaceDuringLease(nextSpace: Space): void {
  if (!leaseActive || nextSpace === currentSpace) return;
  currentSpace = nextSpace;
  userMovedSpace = true;
}

export function userChangesFrontDuringLease(nextWin: Win): void {
  if (!leaseActive || nextWin === frontWin) return;
  frontWin = nextWin;
  userMovedFront = true;
}

export function tickIdle(): void {
  if (!leaseActive) return;
  if (idleTicks < 2) {
    idleTicks = (idleTicks + 1) as 0 | 1 | 2;
  }
  if (idleTicks === 2) {
    endLeaseInternal();
  }
}

export function endLeaseExplicit(): void {
  if (!leaseActive) return;
  endLeaseInternal();
}

export function neverOverwriteUserMove(): boolean {
  return !overwroteUserMove;
}

export function noPreviewLeakWhenLeaseInactive(): boolean {
  return leaseActive || !previewActive;
}

export function leaseAlwaysHasVerifiedVisit(): boolean {
  return !leaseActive || visitVerified;
}

export function idleNeverExceedsCapWhileActive(): boolean {
  return !leaseActive || idleTicks < 2;
}
