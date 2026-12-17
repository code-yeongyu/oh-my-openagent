import type { CustodyLog } from "../account-core/src/calls/custody-log"
import type { PendingInviteKeys } from "../account-core/src/device-invite-redeem"
import type { CredentialStore } from "../account-core/src/keystore"
import type { DeviceServiceHandoff, Session } from "../account-core/src/session"
import { type DeviceServiceOutcome, refusal, type SignInEvent } from "./account-sign-in-events"

export interface SignInVerbDependencies {
  readonly api: string
  readonly store: Pick<CredentialStore, "read">
  readonly session: Session
  readonly deviceService?: DeviceServiceHandoff
  /** The device-service setup a fresh `omo login` runs; its human lines go to stderr. */
  readonly setUpDeviceService: () => Promise<DeviceServiceOutcome>
  readonly readStdin: () => Promise<string>
  readonly output: (line: string) => void
  readonly error: (line: string) => void
  readonly now?: () => number
  readonly sleep?: (ms: number) => Promise<void>
  readonly machineDigest?: () => Promise<string | undefined>
  /** Where the invite route's keys wait between its two steps; the account home's owner-only file when absent. */
  readonly pendingInviteKeys?: PendingInviteKeys
  readonly home?: string
  /** The custody log this run writes (security design 8.2), unless the program that started it records the call. */
  readonly custody?: CustodyLog
  /** The device-code mint's starter the caller handed in (device-code-starter.ts); absent, the code is anonymous. */
  readonly deviceCodeStarter?: string
}

/**
 * After the credential is stored: the device-service setup, then `signed_in` naming the stored device. False when no
 * credential was stored (it printed the refusal); the caller turns the answer into its exit code.
 */
export async function finishSignIn(dependencies: SignInVerbDependencies, replacedDeviceId?: string): Promise<boolean> {
  const emit = (event: SignInEvent): void => dependencies.output(JSON.stringify(event))
  const stored = await dependencies.store.read()
  if (stored === null) {
    emit(refusal("internal_error", "the approved sign-in was not stored", "sign in again"))
    return false
  }
  const deviceService = await dependencies.setUpDeviceService().catch((error: unknown) => {
    dependencies.error(`the device service setup failed (${error instanceof Error ? error.message : String(error)})`)
    return "not_on" as const
  })
  emit({
    event: "signed_in",
    api: dependencies.api,
    device: { id: stored.device.id, name: stored.device.name },
    ...(replacedDeviceId === undefined ? {} : { replacedDeviceId }),
    deviceService,
  })
  return true
}
