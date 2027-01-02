// Memory sync's key operations on an account's signed device list. The desktop's main process carries each one out: it
// holds the owner key, signs the list and seals every wrap, and it runs a change only for the person's own confirmation
// in the app. The engine asks for an operation and gets its outcome; it never sends a list, a signature, a wrap or a code.

/** A device as the signed list names it: the service's device id and the sealing key it registered. */
export interface SyncListDevice {
  readonly device_id: string
  readonly sealing_key: string
}

export const SYNC_KEY_REFUSALS = [
  /** This account syncs on the keyring chain: every chain operation stays as it is, and none of these apply. */
  "chain_path",
  "not_launched",
  "already_enabled",
  "pinned",
  "not_member",
  "code_mismatch",
  "device_conflict",
  "signature_invalid",
  "list_rollback",
  "recipient_not_listed",
  "list_missing",
  "stale",
  /** Also what a reason this engine does not know reads as. */
  "refused",
] as const
export type SyncKeyRefusal = (typeof SYNC_KEY_REFUSALS)[number]

export type SyncKeyOutcome = { readonly ok: true } | { readonly ok: false; readonly reason: SyncKeyRefusal }

/** Offered only by a desktop that advertises the device list; an account on the chain answers `chain_path`. */
export interface SyncKeyOperations {
  enable(): Promise<SyncKeyOutcome>
  /** Brings this device's view of the list up to date; it changes no membership and needs no confirmation. */
  refresh(): Promise<SyncKeyOutcome>
  /** The code this joining device shows, for the person to compare with the member's. */
  pairingCode(): Promise<{ readonly ok: true; readonly code: string } | Extract<SyncKeyOutcome, { readonly ok: false }>>
  confirmPairing(): Promise<SyncKeyOutcome>
  addDevice(device: SyncListDevice): Promise<SyncKeyOutcome>
  removeDevice(deviceId: string): Promise<SyncKeyOutcome>
  /** The epoch whose key this device opens from its own wrap now, or null while the account holds no wrap for it. */
  openedEpoch(): Promise<number | null>
}
