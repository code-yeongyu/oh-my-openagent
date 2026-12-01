import type { DeviceKeyring } from "@oh-my-opencode/memory-core/keyring"
import type { DeviceSyncRead } from "./sync-rpc-devices"
import type {
  AccountHttp,
  PairingHttp,
  CeremonyClock,
  ApproveOutcome,
  JoinOutcome,
  DisableOutcome,
  EnableMethod,
  EnableOutcome,
  PhraseGate,
  PhraseNoticeStatus,
  PhraseVoidNotice,
  RecoverSyncOutcome,
  RecoverySessionBridge,
  RecoveryStatus,
  DesktopSyncAccount,
  DesktopSyncDescriptor,
  DesktopSyncOperation,
} from "@oh-my-opencode/memory-core/sync-engine"
import type { MemoryRpcSync } from "./memory-rpc-sync"

/** The permanent upstream interface, including undefined on internal calls. */
export interface SyncRpcContext {
  readonly ownerId: string
  readonly disconnectSignal: AbortSignal
  admit<T>(dispatch: () => T): T
}

export interface SyncRpcRegistration {
  handle(
    name: string,
    handler: (data: unknown, context?: SyncRpcContext) => unknown | Promise<unknown>,
    options?: { readonly observe?: "device" | "session" },
  ): void
}

export interface SyncRpcAuthority {
  readonly signal: AbortSignal
  admit<T>(dispatch: () => T): T
  boundary<T>(dispatch: () => T): Promise<T>
}

export type SyncRpcIdentity = DesktopSyncDescriptor

/** Selected source only: this port never reconstructs or falls back to CLI credentials. */
export type SyncRpcAccount = Pick<
  DesktopSyncAccount,
  "descriptor" | "signal" | "isCurrent" | "boundary" | "forOperation"
>

export type SyncRpcOperation = DesktopSyncOperation

export interface SyncRpcCeremonyInput {
  readonly account: string
  readonly keyring: DeviceKeyring
  readonly chain: AccountHttp
  readonly pairing: PairingHttp
  readonly pinDir: string
  readonly authority: SyncRpcAuthority
  readonly signal: AbortSignal
}

export interface SyncRpcRuntime {
  enableSync(
    input: SyncRpcCeremonyInput & {
      readonly serviceDeviceId: string
      readonly serviceOrigin: string
      readonly rpId?: string
      readonly userName?: string
      readonly genesis?: DesktopSyncOperation["genesis"]
      readonly method?: EnableMethod
      readonly onCeremony?: (method: EnableMethod) => void
      readonly phraseGate?: PhraseGate
    },
  ): Promise<EnableOutcome & { readonly created?: true }>
  /** Absent when the host has not wired phrase notices: status then omits them. */
  phraseNoticeStatus?(place: {
    readonly pinDir: string
    readonly account: string
    readonly principalId: string
  }): Promise<PhraseNoticeStatus>
  /** Status with enroll/rotate markers resolved against the verified chain; used only when the local read is unresolved. */
  verifiedPhraseNoticeStatus?(input: {
    readonly pinDir: string
    readonly account: string
    readonly principalId: string
    readonly chain: SyncRpcOperation["chain"]
  }): Promise<PhraseNoticeStatus>
  /** Absent when the host has not wired phrase notices: acknowledge then answers unavailable. */
  acknowledgePhraseVoid?(
    input: SyncRpcCeremonyInput & {
      readonly serviceDeviceId: string
      readonly serviceOrigin: string
      readonly purpose: PhraseVoidNotice["purpose"]
      readonly credentialId?: string
    },
  ): Promise<{ readonly ok: true }>
  /**
   * This device's own pin and switch and the members of its verified chain, for the devices RPC (#15907). Read only;
   * no pin, a refused walk or an unreachable chain answers members null, never an error.
   */
  deviceSync(
    input: Pick<SyncRpcCeremonyInput, "account" | "keyring" | "chain" | "pinDir"> & {
      readonly serviceDeviceId: string
    },
  ): Promise<DeviceSyncRead>
  /** Turns sync off on this device only (#14093): the service's switch for it, then the local one. */
  disableSync(
    input: Pick<SyncRpcCeremonyInput, "account" | "pairing" | "pinDir" | "authority" | "signal"> & {
      readonly serviceDeviceId: string
    },
  ): Promise<DisableOutcome>
  /**
   * Recovery on a fresh device, then sync turned on (D12): absent on a host that has not wired it, so `features`
   * never lists `recover` there.
   */
  recoverAccount?(
    input: SyncRpcCeremonyInput & {
      readonly serviceDeviceId: string
      readonly rpId: string
      readonly bridge: RecoverySessionBridge
      readonly method: "passkey" | "phrase"
      readonly onSwitchFailed: (error: unknown) => void
    },
  ): Promise<RecoverSyncOutcome>
  /** The `status.recovery` reading; absent means status omits it. Null when it cannot be read. */
  recoveryStatus?(input: {
    readonly chain: SyncRpcOperation["chain"]
    readonly account: string
    readonly pinDir: string
    readonly deviceId: string
  }): Promise<RecoveryStatus | null>
  joinAccount(
    input: SyncRpcCeremonyInput & {
      readonly clock: CeremonyClock
      readonly showCode: (code: string) => void
      readonly onPending: (row: { readonly id: string; readonly expires_at: number }) => void
    },
  ): Promise<JoinOutcome>
  approveDevice(
    input: SyncRpcCeremonyInput & {
      readonly clock: CeremonyClock
      readonly pendingId: string
      readonly confirmCode: (code: string) => Promise<boolean>
      readonly onAnswered: (row: { readonly id: string; readonly expires_at: number }) => void
    },
  ): Promise<ApproveOutcome>
}

export interface SyncRpcClaim {
  expiresAt(value: number): Promise<void>
  release(): Promise<void>
}

export interface SyncRpcClaims {
  acquire(
    identity: SyncRpcIdentity,
    operation: "enable" | "approve",
    pendingId: string | undefined,
    authority: SyncRpcAuthority,
  ): Promise<SyncRpcClaim | null>
}

export interface SyncRpcOptions {
  readonly source: () => Promise<SyncRpcAccount | null>
  readonly runtime: SyncRpcRuntime
  readonly claims: SyncRpcClaims
  readonly pinDir: string
  readonly signal: AbortSignal
  readonly syncStatus: () => Promise<MemoryRpcSync | undefined>
  /** Closes the sync engines this process runs for a device that was just turned off; absent on a host with none. */
  readonly stopSync?: () => Promise<void>
  /** Starts the engines this process parked once sync is on for the device again; absent on a host with none. */
  readonly resumeSync?: () => Promise<void>
  readonly clock?: CeremonyClock
  /** Releases recovery-phrase key creation (amendment A1); absent means off. */
  readonly phraseGate?: PhraseGate
  /** Receives one warning each time the status read's unavailable cause changes. */
  readonly warn?: (message: string, fields: Record<string, unknown>) => void
}
