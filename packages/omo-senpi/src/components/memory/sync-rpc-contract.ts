import type { SyncKeyRefusal, SyncListDevice } from "@oh-my-opencode/memory-core/sync-account-ports"
import type { ApproveOutcome, PhraseVoidNotice } from "@oh-my-opencode/memory-core/sync-engine"

import type { MemoryRpcSync } from "./memory-rpc-sync"
import type { SyncRpcContext, SyncRpcRegistration } from "./sync-rpc-ports"

const SYNC_RPC_VERBS = [
  "enable",
  "pending",
  "approve",
  "status",
  "devices",
  "features",
  "acknowledge",
  "disable",
  "recover",
  "keys",
] as const
export type SyncRpcVerb = (typeof SYNC_RPC_VERBS)[number]

/** Registers every sync verb name on the RPC surface; each call is answered by `dispatch`. */
export function handleSyncVerbs(
  rpc: SyncRpcRegistration,
  dispatch: (verb: SyncRpcVerb, data: unknown, context?: SyncRpcContext) => unknown,
): void {
  for (const verb of SYNC_RPC_VERBS)
    rpc.handle(`omo.memory.sync.${verb}`, (data, context) => dispatch(verb, data, context))
}

export const syncRpcUntrusted = () =>
  ({ kind: "unavailable", reason: "A live trusted connection is required." }) as const
export const syncRpcHandlerFailure = () =>
  ({ kind: "unavailable", reason: "The sync operation could not complete.", code: "handler_failed" }) as const

export type SyncEnableMethod = "passkey" | "phrase"
/** `{}` joins or resumes; creating a genesis needs an explicit `method` (D1). */
export type SyncEnableRequest = { readonly method?: SyncEnableMethod }
export type SyncFeaturesRequest = Readonly<Record<string, never>>
/**
 * The features this engine speaks; an engine older than recovery-phrase genesis answers it as an unknown verb.
 * `disable` (#14093): the engine answers `omo.memory.sync.disable`, so a client offers Turn off only when it is listed.
 * `device-list`: the desktop behind this engine serves the signed device list, so `omo.memory.sync.keys` works.
 */
export type SyncFeature = "enable-method" | "phrase-genesis" | "acknowledge" | "disable" | "recover" | "device-list"
export type SyncFeaturesResponse = { readonly features: readonly SyncFeature[] }
export type SyncAcknowledgeRequest = {
  readonly notice: "phrase_void"
  readonly purpose: PhraseVoidNotice["purpose"]
  readonly credentialId?: string
}
export type SyncAcknowledgeResponse = { readonly ok: true } | SyncRpcProblem
export type SyncDisableRequest = Readonly<Record<string, never>>
/**
 * `off`: memory sync is off on this device, on the service and locally (#14093); a device that was already off
 * answers it too. Memory on this device is not touched and the account's other devices keep syncing.
 */
export type SyncDisableResponse = { readonly kind: "off" } | SyncRpcProblem
export type SyncRecoverMethod = "passkey" | "phrase"
/** The button the person pressed; the request never carries words (D12 section 1). */
export type SyncRecoverRequest = { readonly method: SyncRecoverMethod }
export type SyncRecoverRefusal =
  | "no-recovery-key"
  | "history-incomplete"
  | "not-enrolled"
  | "key-mismatch"
  | "countersign-mismatch"
  | "wrap-refused"
  | "wrap-unbound"
  | "rp-mismatch"
  | "recovery-expired"
  | "unverified"
  | "join-refused"
  | "join-unconfirmed"
  | "pin-conflict"
  | "pin-corrupt"
  | "authenticator-unsupported"
  | "surface-unavailable"
  | "unavailable"
  | "already-member"
  | "local-only"
  | "too-many-attempts"
  | "rate_limited"
  | "stale_base"
  | "not_found"
  | "refused"
  | "phrase_keys_not_accepted"
/** `sync: "on"` is the only answer that may say memory sync is on; `off` means recovered, turn sync on next. */
export type SyncRecoverResponse =
  | ({ readonly kind: "recovered"; readonly sync: "on" | "off" } & SyncRootNotice)
  | ({ readonly kind: "recovered_read_only"; readonly sync: "on" | "off" } & SyncRootNotice)
  | { readonly kind: "cancelled" }
  | { readonly kind: "in_progress" }
  | { readonly kind: "recover_refused"; readonly code: SyncRecoverRefusal }
  | SyncRpcProblem
/**
 * One key operation on the account's signed device list. All but `refresh` and `pairing_code` run only after the
 * person confirmed exactly that change in the app; without it the answer is `keys_refused` with `refused`.
 */
export type SyncKeysRequest =
  | { readonly action: "enable" | "refresh" | "pairing_code" | "confirm_pairing" }
  | { readonly action: "add"; readonly device: SyncListDevice }
  | { readonly action: "remove"; readonly deviceId: string }
export type SyncKeysResponse =
  | { readonly kind: "done" }
  /** `epoch`: the epoch whose key this device opened just now; null while it holds no wrap. */
  | { readonly kind: "refreshed"; readonly epoch: number | null }
  /** `device` is this device as a member adds it, once the person compared `code` on both screens. */
  | { readonly kind: "pairing_code"; readonly code: string; readonly device: SyncListDevice }
  /** `chain_path`: this account syncs on the keyring chain; use enable, approve and recover as before. */
  | { readonly kind: "keys_refused"; readonly code: SyncKeyRefusal }
  | SyncRpcProblem
export type SyncPendingRequest = Readonly<Record<string, never>>
export type SyncStatusRequest = Readonly<Record<string, never>>
export type SyncDevicesRequest = Readonly<Record<string, never>>
export type PendingId = string
export type PairingCode = string

/** Service refusals a client can act on; `refused` carries one only for these (#12123). */
export type SyncServiceCode =
  | "not_available"
  | "entitlement_required"
  | "access_not_open"
  | "device_revoked"
  | "reauth_required"
  | "account_deleted"
  | "client_update_required"

/** Why sync authority is unavailable: machine-readable, so a field report names its cause (#13153). */
export type SyncUnavailableCode =
  | "no_account"
  | "account_aborted"
  | "account_not_current"
  | "status_read_failed"
  | "operation_failed"
  | "close_failed"
  | "release_failed"
  | "handler_failed"
  | "retired"
  /** The desktop memory-sync selection is unavailable for this reason (#14472). */
  | "private_channel_unavailable"
  | "port_absent"
  | "selection_failed"
  | "host_bootstrap_absent"

export type SyncRpcProblem =
  | { readonly kind: "refused"; readonly reason: string; readonly code?: SyncServiceCode }
  | { readonly kind: "unavailable"; readonly reason: string; readonly code?: SyncUnavailableCode }

export interface JoinProgress {
  readonly pendingId: PendingId
  readonly expiresAt: number
  readonly code: PairingCode | null
}

/**
 * `rootChanged`: the ceremony pinned a different memory root than this device held before its keys
 * were discarded (#12280): a notice the desktop shows, never a refusal. `rootCheck`: the device pinned,
 * but its retired pins could not be read, so whether the root changed is unknown (#12382); `reason` is
 * an errno-shaped code. Both are additive optional fields on the wire, never a new `kind`.
 */
export interface SyncRootNotice {
  readonly rootChanged?: true
  readonly rootCheck?: { readonly kind: "skipped"; readonly reason: string }
}

export type SyncEnableResponse =
  | ({ readonly kind: "joined"; readonly phraseVoid?: PhraseVoidNotice } & SyncRootNotice)
  | ({ readonly kind: "first_device_created" } & SyncRootNotice)
  /** Legacy: kept decodable for older engines; this engine never emits it. */
  | { readonly kind: "needs_first_device" }
  | {
      readonly kind: "method_required"
      readonly methods: readonly SyncEnableMethod[]
      readonly phraseVoid?: PhraseVoidNotice
    }
  | { readonly kind: "acknowledge_required"; readonly phraseVoid: PhraseVoidNotice }
  | { readonly kind: "passkey_unavailable" }
  | {
      readonly kind: "phrase_unavailable"
      readonly reason: "no-surface" | "disabled" | "service-floor-off"
      /** Devices to update OmO on first, by label only (per-account phrase gate). */
      readonly devices?: ReadonlyArray<{
        readonly label: string
        readonly kind: string
        readonly platform: string
        readonly lastSyncAt: string
      }>
      readonly deviceSyncLeftOn?: true
    }
  | { readonly kind: "cancelled" }
  /** A recovery ceremony is open on this device (or another process holds it); never carries words. */
  | { readonly kind: "in_progress"; readonly method?: SyncEnableMethod }
  | { readonly kind: "join_required"; readonly pairing: JoinProgress; readonly phraseVoid?: PhraseVoidNotice }
  | { readonly kind: "expired" }
  | SyncRpcProblem

export interface PendingDeviceApproval {
  readonly id: PendingId
  readonly expiresAt: number
  readonly answered: boolean
  readonly revealed: boolean
}

export type SyncPendingResponse = { readonly pending: readonly PendingDeviceApproval[] } | SyncRpcProblem

export type SyncApproveRequest =
  | { readonly action: "begin"; readonly pendingId: PendingId }
  | { readonly action: "confirm"; readonly pendingId: PendingId; readonly code: PairingCode }
  | { readonly action: "decline"; readonly pendingId: PendingId }

export interface ApprovalProgress {
  readonly pendingId: PendingId
  readonly expiresAt: number
  readonly code: PairingCode | null
  readonly outcome: SyncApproveOutcome | null
}

/** An approval's end as a client sees it: a refusal is the same typed problem every verb answers, never the service's words. */
export type SyncApproveOutcome =
  | Exclude<ApproveOutcome, { readonly kind: "refused" }>
  | Extract<SyncRpcProblem, { readonly kind: "refused" }>

export type SyncApproveResponse = ApprovalProgress | SyncRpcProblem

export type SyncStatusResponse =
  | {
      readonly sync?: MemoryRpcSync
      readonly enable: SyncEnableResponse | null
      /** Read-only: a shown recovery phrase that was not saved; a read never clears it. */
      readonly phraseVoid?: PhraseVoidNotice
      readonly phraseUnresolved?: true
      /**
       * The recover entry (D12 section 1): enrolled methods and whether this device is already in the account's chain,
       * or `blocked` for a pin that needs repair. Absent when it cannot be read now, on an engine without `recover`,
       * or on a host without the runtime.
       */
      readonly recovery?:
        | { readonly method: "passkey" | "phrase" | "both" | "none"; readonly member: boolean }
        | { readonly blocked: "pin-corrupt" | "pin-conflict" }
      readonly approvals: readonly ApprovalProgress[]
    }
  | SyncRpcProblem

export interface SyncDevice {
  readonly id: string
  readonly name: string
  readonly kind: "desktop" | "cli"
  readonly platform: "macos" | "linux" | "windows"
  readonly createdAt: string
  readonly lastSeenAt: string
  readonly approximateLocation?: string
  readonly current: boolean
  readonly syncing: boolean
  readonly revokedAt: string | null
  readonly syncPrincipal: string | null
}

export type SyncDevicesResponse = { readonly devices: readonly SyncDevice[] } | SyncRpcProblem
