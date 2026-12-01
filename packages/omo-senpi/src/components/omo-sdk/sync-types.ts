import type { CallOptions } from "./contract/call-options"
import type { OmoValue } from "./contract/failure"

// The root's sync namespace as plain types (#15641): omo-ai/sdk publishes it, so nothing here reaches the schema library
// the contract's rows are written in. sync-types.test.ts pins every member to the root type the rows compute.

type Section<T> = ({ readonly ok: true } & T) | { readonly ok: false; readonly reason: string }

/** `omo sync status --json` (N/sdk-sync-core.ts SyncStatusReport): ids, flags, times and counts, never key material. */
export type SyncStatusReport = {
  readonly account: string
  readonly deviceId: string
  readonly device: Section<{ readonly joined: boolean; readonly switch: "on" | "off" }>
  readonly devices: Section<{
    readonly list: readonly {
      readonly id: string
      readonly name: string
      /** Proven against this device's verified chain (#15647): a member with its switch on, off, not a member, or unknown. */
      readonly sync: "syncing" | "off" | "not_member" | "unknown"
      readonly syncing?: boolean
      readonly lastSeenAt?: string
      readonly current: boolean
    }[]
  }>
  readonly pending: Section<{
    readonly list: readonly { readonly id: string; readonly expiresAt: string; readonly answered: boolean }[]
  }>
  readonly engine: EngineSyncRead
  /**
   * Memory files this device never syncs because of their name (#15912), per memory repository: each file's
   * repo-relative path, its rule as a closed code and that rule as one sentence. A repository whose names are not
   * checked yet (no engine cycle recorded, a record from a build that does not check names, or an unreadable record)
   * is listed with `checked: false` and why, so an empty list is the only answer that means nothing is kept back.
   */
  readonly keptBack: Section<{
    readonly list: readonly (
      | {
          readonly repo: string
          readonly checked: true
          readonly files: readonly { readonly path: string; readonly rule: SyncKeptBackRule; readonly reason: string }[]
        }
      | {
          readonly repo: string
          readonly checked: false
          readonly why: "no_cycle_yet" | "not_recorded" | "unreadable"
          readonly reason: string
        }
    )[]
  }>
}

/** Why a memory file is kept back (memory-core's KeptBackRule; `omo sync status` type-checks the two against each other). */
export type SyncKeptBackRule =
  | "empty"
  | "too-long"
  | "backslash"
  | "forbidden-code-point"
  | "not-nfc"
  | "absolute"
  | "drive-prefix"
  | "bad-segment"
  | "repository-metadata"
  | "segment-too-long"
  | "reserved-character"
  | "trailing-dot-or-space"
  | "reserved-device-name"
  | "git-executable"
  | "symlink"
  | "ambiguous-normalization"

/** This machine's engine: none listening, running with its sync details (or why none), or not checkable. */
export type EngineSyncRead =
  | { readonly kind: "no_engine" }
  | { readonly kind: "running"; readonly details: EngineSyncDetails }
  | { readonly kind: "unreadable"; readonly reason: string }

/** The engine's memory sync state, read without attaching to any session (#14456); memory keys, never paths. */
export type EngineSync = {
  readonly state: "never_synced" | "synced" | "paused" | "failing" | "unavailable"
  readonly lastSyncedAtISO?: string
  readonly appliedWhileOffline?: number
  readonly unavailable?: { readonly code: string; readonly reason: string }
  readonly failure?: { readonly kind: string; readonly reason: string; readonly action: string }
  readonly held?: { readonly keys: readonly string[]; readonly reason: string; readonly action: string }
}

/** `read`: null when this device does not sync. `not_offered`: an engine older than the read, or nothing loaded. */
export type EngineSyncDetails =
  | { readonly kind: "read"; readonly sync: EngineSync | null }
  | { readonly kind: "not_offered"; readonly reason: "engine_predates_read" | "no_session_loaded" }

export type SyncDisabled = { readonly enabled: false }

/** The code the person compares with the new device's screen, and the single-use token sync.confirmApproval takes. */
export type SyncApprovalReady = {
  readonly ready: true
  readonly device: string
  readonly code: string
  readonly token: string
  readonly expires_at: string
}

export type SyncApproved = { readonly approved: true; readonly device: string }

export type PinRetired = { readonly retired: true }

/** The memory repositories whose engine waits for the signed-in account's choice, with the files a use would upload. */
export type OwnershipWaiting = { readonly waiting: readonly { readonly repo: string; readonly files: number }[] }

export type OwnershipRecorded = { readonly recorded: "use" | "set_aside"; readonly repo: string }

/** `sync.enable`: the history this device joined, and why it could not be read when it was not. */
export type SyncEnabled = {
  enabled: true
  history: "unchanged" | "created" | "changed" | "unchecked"
  check_reason?: "permission_denied" | "read_failed"
}

/** `sync.recover`: whether sync came back on, and why the switches failed when they did. */
export type SyncRecovered = {
  recovered: true
  sync: "on" | "off"
  writable: boolean
  sync_reason?: "signed_out" | "network" | "server_refused" | "read_failed"
}

type AccountQuestion = (question: { readonly account: string }) => boolean | Promise<boolean>
type Call<Input, Result> = (input: Input, options?: CallOptions) => Promise<OmoValue<Result>>
type OptionalCall<Input, Result> = (input?: Input, options?: CallOptions) => Promise<OmoValue<Result>>

export type SyncApi = {
  readonly status: OptionalCall<object, SyncStatusReport>
  readonly disable: OptionalCall<object, SyncDisabled>
  readonly approve: OptionalCall<{ id?: string }, SyncApprovalReady>
  readonly confirmApproval: Call<{ token: string; accept: boolean }, SyncApproved>
  readonly retirePin: Call<{ account: string }, PinRetired>
  readonly ownership: {
    readonly list: OptionalCall<{ repo?: string }, OwnershipWaiting>
    readonly setAside: OptionalCall<{ repo?: string }, OwnershipRecorded>
    readonly use: Call<{ repo?: string; files: number }, OwnershipRecorded>
  }
  /** The phrase itself only ever reaches the terminal port (security design 5.1); the caller sees the code. */
  readonly enable: Call<
    { onCode: (code: string) => void | Promise<void>; confirm: AccountQuestion; signal?: AbortSignal },
    SyncEnabled
  >
  readonly recover: Call<{ confirm: AccountQuestion; signal?: AbortSignal }, SyncRecovered>
}
