import type { Credentials } from "./protocol"
import { type Session, SessionEnded } from "./session"

/**
 * The sign-in to hand to the device service. One that names no account has it read from the service with its access
 * token, so that token is refreshed first when it expired (#16675). Null when the refresh found the session ended: only a
 * new sign-in helps. Any other refresh failure keeps the stored value, and the hand-off's own account read reports it.
 */
export async function credentialToHandOver(
  session: Pick<Session, "accessSnapshot">,
  credentials: Credentials,
): Promise<Credentials | null> {
  if (credentials.accountId !== undefined) return credentials
  try {
    return await session.accessSnapshot()
  } catch (error) {
    return error instanceof SessionEnded ? null : credentials
  }
}
