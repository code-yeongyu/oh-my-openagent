// The `sync` field of the `omo.memory.status` snapshot (#10637): the same failure state the TUI
// footer reads, so the desktop shows what the TUI shows. Omitted while this device does not sync the
// repository (sync off, signed out, or another process holds the engine), and when the read fails.

import type {
  KeptBackRule,
  RefusalCode,
  SyncFailureCause,
  SyncFailureKind,
} from "@oh-my-opencode/memory-core/sync-engine"

import type { SyncConfigVariable } from "./sync-config-error"
import type { SyncStatusReader } from "./sync-status-surface"

/** The failure kinds the desktop's status schema accepts (omo-desktop-app contracts); any other kind fails its whole status call. */
export type DesktopFailureKind = Extract<SyncFailureKind, "stranded_lock" | "auth_expired" | "offline" | "unknown">

export interface MemoryRpcSync {
  readonly state: "never_synced" | "synced" | "paused" | "failing" | "unavailable"
  readonly lastSyncedAtISO?: string
  /** For `paused` (#11056): the entry this device refused to apply, by its sequence and the verifier's closed code. */
  readonly refused?: { readonly seq: number; readonly code: RefusalCode }
  /**
   * For `unavailable` (#11056): why this device does not sync, as a closed code and our own copy. The runner's
   * error text (a loader error, a path, the URL a person set) stays in its log and never crosses.
   */
  readonly unavailable?: {
    readonly code: "engine_unavailable" | "config_invalid"
    readonly reason: string
    /** For `config_invalid`: the name of the setting that is not valid, never its value. */
    readonly variable?: SyncConfigVariable
  }
  /**
   * The memories the catch-up after this device's latest offline gap updated (#14093). The engine defines the gap
   * (memory-core sync/engine/engine.ts): it started over a memory that had synced before, or its status showed
   * this device as offline. Absent when the latest entries this device received came in with no gap before them;
   * zero when a gap brought nothing new.
   */
  readonly appliedWhileOffline?: number
  /** For `failing`, and for `paused` while files are held out of the push too (#12284). */
  readonly failure?: {
    readonly kind: DesktopFailureKind
    readonly reason: string
    readonly action: string
    readonly sinceISO: string
    readonly attempts: number
    readonly paths?: readonly string[]
    /** A held file (#12284, shown as "unknown"): every held file, the ones shrinking will not fix, and the size limit. */
    readonly keys?: readonly string[]
    readonly stuckKeys?: readonly string[]
    readonly limitBytes?: number
    /**
     * What failed, for a failure the engine could not name or named from its error (#13635): the error class, an
     * errno or service code, the HTTP status, a git exit code and the cycle stage. Never message text or paths.
     */
    readonly cause?: SyncFailureCause
  }
  /**
   * Files held out of the push because they are too large (#12284), while everything else syncs (#12392): on a
   * `synced` (or `never_synced`) state, and on a `paused` one beside its legacy failure. Additive, so a desktop
   * that does not know it still renders the state.
   */
  readonly held?: {
    readonly keys: readonly string[]
    /** The held files whose queued change this device cannot send even if made smaller. */
    readonly stuckKeys: readonly string[]
    readonly limitBytes: number
    readonly reason: string
    readonly action: string
    readonly sinceISO: string
    readonly attempts: number
  }
  /**
   * Files whose name can never be synced, kept on this device (#15912). The state is `failing` with an "unknown"
   * failure naming them, so a desktop that does not know this field never shows them as synced; each file carries its
   * repo-relative path, its rule as a closed code and that rule as one sentence. Shown to this device's user only.
   */
  readonly keptBack?: {
    readonly files: readonly { readonly path: string; readonly rule: KeptBackRule; readonly reason: string }[]
    readonly reason: string
    readonly action: string
    readonly sinceISO: string
  }
}

export async function readMemoryRpcSync(
  read: SyncStatusReader | undefined,
  repo: string,
): Promise<MemoryRpcSync | undefined> {
  if (read === undefined) return undefined
  const status = await read(repo).catch(() => null)
  if (status === null) return undefined
  switch (status.kind) {
    case "never_synced":
      return { state: status.kind }
    case "paused": {
      const refused = { seq: status.seq, code: status.code }
      // A pause that carries held files (#12284) exists only while the engine runs too, so its mapping ships with it.
      return status.held === undefined
        ? { state: "paused", refused }
        : { ...(await import("#omo-memory-sync-runtime")).failureRpcSync(status), refused }
    }
    case "synced":
      return {
        state: "synced",
        lastSyncedAtISO: new Date(status.at).toISOString(),
        ...(status.updatedWhileOffline === undefined ? {} : { appliedWhileOffline: status.updatedWhileOffline }),
      }
    // These exist only while the engine runs, so their mapping ships with it (sync-status-copy.ts).
    case "held":
    case "kept_back":
    case "failing":
    case "frozen":
      return (await import("#omo-memory-sync-runtime")).failureRpcSync(status)
    case "sync-unavailable":
      return {
        state: "unavailable",
        unavailable: {
          code: "engine_unavailable",
          reason: "Memory sync can't start: part of this OmO install is missing or damaged. Reinstall or update OmO.",
        },
      }
    // An invalid sync configuration (#10860) also means this device does not sync; the runner logs the value's error.
    case "sync-config-invalid":
      return {
        state: "unavailable",
        unavailable: {
          code: "config_invalid",
          variable: status.variable,
          reason: `Memory sync is off: ${status.variable} is not a valid service URL.`,
        },
      }
    default: {
      const unhandled: never = status
      return unhandled
    }
  }
}
