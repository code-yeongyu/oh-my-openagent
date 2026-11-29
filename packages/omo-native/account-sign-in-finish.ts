import type { PendingInviteKeys } from "../omo-opencode/src/cli/service-auth/device-invite-redeem"
import type { CredentialStore } from "../omo-opencode/src/cli/service-auth/keystore"
import type { DeviceServiceHandoff, Session } from "../omo-opencode/src/cli/service-auth/session"
import { type DeviceServiceOutcome, refusal, type SignInEvent } from "./account-sign-in-events"
import { ACCOUNT_EXIT } from "./account-show"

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
}

/** After the credential is stored: the device-service setup, then `signed_in` naming the stored device. */
export async function finishSignIn(dependencies: SignInVerbDependencies, replacedDeviceId?: string): Promise<number> {
  const emit = (event: SignInEvent): void => dependencies.output(JSON.stringify(event))
  const stored = await dependencies.store.read()
  if (stored === null) {
    emit(refusal("internal_error", "the approved sign-in was not stored", "sign in again"))
    return ACCOUNT_EXIT.failed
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
  return ACCOUNT_EXIT.ok
}
