import { CredentialStoreError } from "./keystore"
import { RecoveryPending } from "./owned-refresh"
import type { Credentials } from "./protocol"
import { type DeviceServiceHandoff, type Session, SessionEnded } from "./session"

const losesSignIn = (error: unknown): boolean =>
  error instanceof SessionEnded || error instanceof RecoveryPending || error instanceof CredentialStoreError

/**
 * Hands a stored sign-in to the device service, which renews it only when it needs its token (#16675). A renewal after
 * which the stored sign-in cannot be relied on any more is thrown, so the caller cannot report success; after any other
 * failure the sign-in is intact and the hand-off has reported why it did not reach the service. "signed_out": another
 * process removed the sign-in meanwhile.
 */
export async function handOverSignIn(
  deviceService: Pick<DeviceServiceHandoff, "adopt">,
  session: Pick<Session, "accessSnapshot">,
  credentials: Credentials,
): Promise<"signed_in" | "signed_out"> {
  let lost: { readonly error: unknown } | undefined
  let state: "signed_in" | "signed_out" = "signed_in"
  await deviceService.adopt(credentials, async () => {
    try {
      const current = await session.accessSnapshot()
      if (current === null) state = "signed_out"
      return current
    } catch (error) {
      if (losesSignIn(error)) lost = { error }
      throw error
    }
  })
  if (lost !== undefined) throw lost.error
  return state
}
