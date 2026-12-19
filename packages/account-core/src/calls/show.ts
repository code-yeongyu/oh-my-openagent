import { userHomeDir } from "@oh-my-opencode/utils/home-directory"
import { CredentialStoreError, InvalidCredentialState, type CredentialStore, credentialId } from "../keystore"
import { type Credentials, serviceOrigin } from "../protocol"
import { readRecoveryClock, type RecoveryClock } from "../recovery-clock"
import { eligibleAttempt, eligibleLegacyAttempt } from "../refresh-attempt"
import { type SignedOutMarker, readSignedOutMarker, signedOutMarkerPath } from "../signed-out-marker"
import { type CallOutcome, ok, refusedWith } from "./outcome"
import type { MachineDeviceState } from "../session"
import { decideMachineSignIn } from "../machine-sign-in-decision"

// account.show (first-party design 6.4): the stored credential, the signed-out marker and the sync pin, read here and
// nowhere else; nothing reaches the account service (omo#13440). The value is the record `omo account show` prints.

export type SyncState = "joined" | "not_joined" | "corrupt_pin"

export type AccountShown =
  | {
      readonly signedIn: true
      readonly device: { readonly id: string; readonly name: string }
      readonly refreshState: string
      readonly sync?: SyncState
      readonly storage?: string
    }
  | {
      readonly signedIn: false
      readonly signedOut?: SignedOutMarker
      readonly repairableDevice?: { readonly id: string; readonly name: string }
      readonly sync?: SyncState
      readonly storage?: string
    }

export type ShowDependencies = {
  readonly api: string
  readonly store: Pick<CredentialStore, "read" | "storage">
  readonly home?: string
  /** Whether this device joined memory sync for an account: its trust pin, read by the caller's memory core. */
  readonly syncState: (account: string) => Promise<SyncState>
  /** Defaults to the OS recovery clock. An uncertain fence is expired when this clock cannot prove the attempt. */
  readonly recoveryClock?: RecoveryClock
  /** Optional device-service state, shared with login preflight for split-brain recovery. */
  readonly machineDevice?: () => Promise<MachineDeviceState>
}

const isAttemptRecord = (value: unknown): value is { readonly state?: unknown } =>
  typeof value === "object" && value !== null && !Array.isArray(value)

// `uncertain` is in progress only while the original attempt is still eligible on this boot. No attempt, an exhausted
// attempt, or one the recovery clock rejects (deadline, reboot, clock loss) is terminal: `omo token` already ends that
// session, and the desktop must not treat it as a renewal still running.
async function reportedRefreshState(current: Credentials, origin: string, clock: RecoveryClock): Promise<string> {
  if (current.refreshState !== "uncertain") return current.refreshState ?? "ok"
  const attempt = current.refreshAttempt
  if (attempt === undefined || attempt === null) return "expired"
  if (isAttemptRecord(attempt) && attempt.state === "exhausted") return "expired"
  const api = serviceOrigin(origin)
  const reading = await clock()
  const eligible =
    eligibleLegacyAttempt(attempt, api, current, reading) ??
    (current.owner && eligibleAttempt(attempt, api, current.owner, current.refreshToken, reading))
  return eligible ? "uncertain" : "expired"
}

export async function accountShow(
  deps: ShowDependencies,
  input: { readonly account?: string },
): Promise<CallOutcome<AccountShown, { readonly code: "invalid_account" }>> {
  if (input.account === "") return refusedWith({ code: "invalid_account" })
  let current: Credentials | null
  let credentialState: "usable" | "missing" | "unreadable" | "locked" = "missing"
  try {
    current = await deps.store.read()
    credentialState = current === null ? "missing" : "usable"
  } catch (error) {
    if (!(error instanceof InvalidCredentialState)) throw error
    // Keep the historical account-show error contract for callers that do not provide the
    // device-service reader. Production account/remote paths inject it so split-brain
    // recovery uses the unified decider below.
    if (deps.machineDevice === undefined) throw error
    credentialState = "unreadable"
    // A stale account record without a readable credential is signed out, not already signed in.
    current = null
  }
  const machine = (await deps.machineDevice?.()) ?? { kind: "absent" as const }
  const decision = decideMachineSignIn(credentialState, current?.device, machine)
  const sync = input.account === undefined ? {} : { sync: await deps.syncState(input.account) }
  // Where the shared sign-in lives, or would be kept (#7185b): the OS store, or Linux's private state file.
  const storage = deps.store.storage === undefined ? {} : { storage: deps.store.storage() }
  if (decision.kind === "signed_in" && current !== null)
    return ok({
      signedIn: true,
      device: { id: current.device.id, name: current.device.name },
      refreshState: await reportedRefreshState(current, deps.api, deps.recoveryClock ?? readRecoveryClock),
      ...sync,
      ...storage,
    })
  const marker = await readSignedOutMarker(signedOutMarkerPath(deps.home ?? userHomeDir(), credentialId(deps.api)))
  return ok({
    signedIn: false,
    ...(decision.kind === "repairable" ? { repairableDevice: decision.device } : {}),
    ...(marker === null ? {} : { signedOut: marker }),
    ...sync,
    ...storage,
  })
}
