import type { Credentials } from "./protocol"
import { type DeviceServiceHandoff, type Session, SessionEnded } from "./session"

/**
 * Hands a stored sign-in to the device service, which renews it only when it needs its token (#16675). A renewal that
 * finds the session ended has discarded the stored sign-in, so that is thrown: the caller must not report success.
 */
export async function handOverSignIn(
  deviceService: Pick<DeviceServiceHandoff, "adopt">,
  session: Pick<Session, "accessSnapshot">,
  credentials: Credentials,
): Promise<void> {
  let ended: SessionEnded | undefined
  await deviceService.adopt(credentials, async () => {
    try {
      return await session.accessSnapshot()
    } catch (error) {
      if (error instanceof SessionEnded) ended = error
      throw error
    }
  })
  if (ended !== undefined) throw ended
}
