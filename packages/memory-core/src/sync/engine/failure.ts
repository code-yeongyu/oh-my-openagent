// Why a sync cycle failed, in the words a person reads in the TUI footer or the desktop: what kind
// of failure it is, what happened, and what to do about it (omo #10637). The engine keeps the
// latest failure until a cycle succeeds; the raw error text stays in the log, never in the status.
// An item held out of the push (#12284) is shown the same way while it is held, though every other
// item keeps syncing, because only the person can end it. Any other error carries its safe cause
// (#13635), and the ones the engine can name honestly get their own kind.

import { StrandedGitLockError } from "../../git/repo-lock-sweep"
import { OwnershipUndecidedError, OwnershipUnprovenError } from "./account-journal"
import { SyncAuthError, SyncHttpError, SyncNetworkError } from "./adapters/http-transport"
import { causeOf, type SyncFailureCause, type SyncStage } from "./failure-cause"
import { SyncLockHoldTimeoutError } from "./lock-hold"

export type SyncFailure =
  | {
      readonly kind: "stranded_lock"
      readonly paths: readonly string[]
      readonly reason: string
      readonly action: string
    }
  | { readonly kind: "auth_expired"; readonly reason: string; readonly action: string }
  | { readonly kind: "offline"; readonly reason: string; readonly action: string }
  | { readonly kind: "ownership_undecided"; readonly reason: string; readonly action: string }
  | {
      /** A step under the memory-write lock outlived its bound and was abandoned; the lock was given back (#16063). */
      readonly kind: "apply_stalled"
      readonly stage: SyncStage
      /** When the stalled step took the lock. */
      readonly heldSince: number
      /** The stopped step had not ended, so sync still holds the memory-write lock: memory writes wait for a restart. */
      readonly unsettled: boolean
      readonly reason: string
      readonly action: string
      readonly cause: SyncFailureCause
    }
  | {
      /** A full disk, a refused write, a service refusal, else unknown: each says what failed in `cause`. */
      readonly kind: "disk_full" | "no_write_access" | "service_refused" | "client_update_required" | "unknown"
      readonly reason: string
      readonly action: string
      readonly cause: SyncFailureCause
    }
  | {
      readonly kind: "oversized_item"
      readonly keys: readonly string[]
      /** The keys whose queued change this device cannot wind back: shrinking them will not help. */
      readonly stuck: readonly string[]
      readonly limitBytes: number
      readonly reason: string
      readonly action: string
    }

export type SyncFailureKind = SyncFailure["kind"]

const AUTH_EXPIRED: SyncFailure = {
  kind: "auth_expired",
  reason: "This device's OmO sign-in has expired or was refused, so memory sync cannot reach your account.",
  action: "Sign in to OmO again from the OmO desktop app on this computer.",
}

/** An older journal waits for its owner to be proven (#14491): nothing is uploaded or set aside meanwhile. */
const OWNERSHIP_UNPROVEN: SyncFailure = {
  kind: "offline",
  reason: "Memory sync is checking which account this device's memory belongs to.",
  action: "Nothing is uploaded until the OmO sync service answers; sync resumes on its own once it is reachable.",
}

/** No record the service keeps shows whose memory an older journal holds (#14491): only the person can decide. */
const OWNERSHIP_UNDECIDED: SyncFailure = {
  kind: "ownership_undecided",
  reason:
    "This device has memory from before its account's oldest kept sync history, so OmO cannot tell which account it belongs to.",
  action:
    "Nothing is uploaded until you choose: run `omo sync ownership use` to upload it to this account, or `omo sync ownership set-aside` to keep it aside on this device.",
}

const OFFLINE: SyncFailure = {
  kind: "offline",
  reason: "Memory sync cannot reach the OmO sync service.",
  action: "Check your internet connection. Sync resumes on its own once the service is reachable.",
}

/**
 * A network blip retries on the next cycle without alarming anyone: an offline failure is shown
 * only once this many cycles in a row have failed with it. Every other kind is shown at once.
 */
export const OFFLINE_SHOWN_AFTER_ATTEMPTS = 3

export function isFailureShown(kind: SyncFailureKind, attempts: number): boolean {
  return kind !== "offline" || attempts >= OFFLINE_SHOWN_AFTER_ATTEMPTS
}

const UNKNOWN = {
  kind: "unknown",
  reason: "Memory sync stopped on an unexpected error.",
  action: "Sync retries on its own. If this stays, restart OmO; run it with OMO_DEBUG=1 to log the full error.",
} as const

const DISK_FULL = {
  kind: "disk_full",
  reason: "The disk is full, so memory sync cannot save its changes.",
  action: "Free up disk space on this computer. Sync retries on its own.",
} as const

const PERMISSION_DENIED = {
  kind: "no_write_access",
  reason: "Memory sync is not allowed to write a file it needs (permission denied).",
  action:
    "Make sure your user account owns the memory folder and OmO's data folder and can write to them; with OMO_DEBUG=1 the memory log names the file. Sync retries on its own.",
} as const

const READ_ONLY = {
  kind: "no_write_access",
  reason: "Memory sync cannot write because the disk holding its files is read-only.",
  action:
    "Make the memory folder writable again; with OMO_DEBUG=1 the memory log names the file. Sync retries on its own.",
} as const

/** The service's client floor refuses this build (HTTP 426 `client_update_required`): it never passes until OmO is updated (#14483). */
const CLIENT_UPDATE_REQUIRED = {
  kind: "client_update_required",
  reason: "This version of OmO is too old for the OmO sync service, so memory sync is paused on this device.",
  action: "Update OmO on this device to keep syncing; sync is paused until then.",
} as const

const isClientUpdateRequired = (error: SyncHttpError): boolean =>
  error.status === 426 || error.code === "client_update_required"

const FULL_CODES: ReadonlySet<string> = new Set(["ENOSPC", "EDQUOT"])
const DENIED_CODES: ReadonlySet<string> = new Set(["EACCES", "EPERM"])

/** An error that is not a lock, a sign-in or the network, told apart by its cause where the engine can name it. */
function describeCausedFailure(error: unknown, stage: SyncStage): SyncFailure {
  const cause = causeOf(error, stage)
  const code = cause.code ?? ""
  if (FULL_CODES.has(code)) return { ...DISK_FULL, cause }
  if (DENIED_CODES.has(code)) return { ...PERMISSION_DENIED, cause }
  if (code === "EROFS") return { ...READ_ONLY, cause }
  if (error instanceof SyncHttpError && isClientUpdateRequired(error)) return { ...CLIENT_UPDATE_REQUIRED, cause }
  if (error instanceof SyncHttpError)
    return {
      kind: "service_refused",
      reason: "The OmO sync service refused a request from this device.",
      action:
        "Sync retries on its own. If this stays, update OmO on this device; with OMO_DEBUG=1 the memory log has the detail.",
      cause,
    }
  return { ...UNKNOWN, cause }
}

const MIB = 1024 * 1024
const sizeText = (bytes: number): string => (bytes % MIB === 0 ? `${bytes / MIB} MiB` : `${bytes} bytes`)

const nameKeys = (keys: readonly string[]): string =>
  keys.length <= 3 ? keys.join(", ") : `${keys.slice(0, 3).join(", ")} and ${keys.length - 3} more`

/**
 * The items sync holds back because one change to each is larger than a batch may carry. A stuck key
 * (a queued change this device cannot wind back) gets an action that promises no recovery.
 */
export function describeOversizedItems(
  keys: readonly string[],
  limitBytes: number,
  stuck: readonly string[] = [],
): Extract<SyncFailure, { readonly kind: "oversized_item" }> {
  const limit = sizeText(limitBytes)
  const fixable = keys.filter((key) => !stuck.includes(key))
  const shrink =
    fixable.length === 0
      ? ""
      : `Shrink or split ${nameKeys(fixable)} to stay under ${limit}; ${fixable.length === 1 ? "it syncs" : "each syncs"} on its own once it fits.`
  const kept =
    stuck.length === 0
      ? ""
      : `${nameKeys(stuck)} cannot be sent from this device even if made smaller; the change stays on this device, and with OMO_DEBUG=1 the memory log has the detail.`
  return {
    kind: "oversized_item",
    keys,
    stuck,
    limitBytes,
    reason:
      fixable.length === 0
        ? `A change queued on this device for ${keys.length === 1 ? "one memory file" : `${keys.length} memory files`} cannot be sent from it. Every other memory keeps syncing.`
        : keys.length === 1
          ? `A change to one memory file is larger than the ${limit} sync limit, so that file is not synced. Every other memory keeps syncing.`
          : `Changes to ${keys.length} memory files are larger than the ${limit} sync limit, so those files are not synced. Every other memory keeps syncing.`,
    action: [shrink, kept].filter((part) => part !== "").join(" "),
  }
}

const minutesText = (ms: number): string => {
  const minutes = Math.round(ms / 60_000)
  return minutes === 1 ? "1 minute" : `${minutes} minutes`
}

function describeStall(error: SyncLockHoldTimeoutError, stage: SyncStage): SyncFailure {
  return {
    kind: "apply_stalled",
    stage: error.stage,
    heldSince: error.since,
    unsettled: error.unsettled,
    ...(error.unsettled
      ? {
          reason: `Memory sync stalled: its ${error.stage} step held the memory-write lock for ${minutesText(error.heldMs)} ${error.bound === "idle" ? "without making progress" : "without finishing"} and did not stop when asked, so sync keeps the lock to protect your memory. Memory writes on this device wait until OmO restarts.`,
          action:
            "Restart OmO on this device to release the memory-write lock; with OMO_DEBUG=1 the memory log names the step.",
        }
      : {
          reason: `Memory sync stalled: its ${error.stage} step held the memory-write lock for ${minutesText(error.heldMs)} ${error.bound === "idle" ? "without making progress" : "without finishing"}, so sync stopped it and gave the lock back. Memory writes on this device work; nothing syncs until that step ends.`,
          action:
            "Sync retries on its own once the stalled step ends. If this stays, restart OmO; with OMO_DEBUG=1 the memory log names the step.",
        }),
    cause: causeOf(error, stage),
  }
}

export function describeSyncFailure(error: unknown, stage: SyncStage): SyncFailure {
  if (error instanceof SyncLockHoldTimeoutError) return describeStall(error, stage)
  if (error instanceof StrandedGitLockError) {
    return {
      kind: "stranded_lock",
      paths: error.paths,
      reason: "A git lock file left in the memory repository blocks sync, and OmO did not remove it on its own.",
      action:
        error.paths.length === 1
          ? `If no other session is working on this memory, run /memory unlock ${error.paths[0]}, or restart OmO.`
          : `If no other session is working on this memory, run /memory unlock for each: ${error.paths.join(", ")}; or restart OmO.`,
    }
  }
  if (error instanceof SyncAuthError || (error instanceof SyncHttpError && error.status === 401)) return AUTH_EXPIRED
  if (error instanceof SyncNetworkError || (error instanceof SyncHttpError && error.transient)) return OFFLINE
  if (error instanceof OwnershipUndecidedError) return OWNERSHIP_UNDECIDED
  if (error instanceof OwnershipUnprovenError) {
    const cause = error.cause
    if (cause instanceof SyncAuthError || (cause instanceof SyncHttpError && cause.status === 401)) return AUTH_EXPIRED
    return OWNERSHIP_UNPROVEN
  }
  return describeCausedFailure(error, stage)
}
