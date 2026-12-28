import type { HostRpcClient } from "./session-transport"
import { HostSessionDetachedError, HostSessionUnresponsiveError } from "./session-wire"

const FIRST_LISTING_DELAY_MS = 50
const MAX_LISTING_DELAY_MS = 1_000

/**
 * A close acknowledgement may only detach our attachment; the host's live table owns absence. The table is also read
 * while the close is unanswered (#17695). The host sends the connection that asked for a close no `session_closed`
 * frame, so when that answer is late or lost, asking again is the only way to learn of the end.
 */
export async function confirmHostSessionAbsent(
  client: HostRpcClient,
  routingId: string,
  connected: () => boolean,
): Promise<void> {
  let closeError: unknown
  const closed = client.closeSession(routingId).then(
    () => true,
    (error: unknown) => {
      closeError = error
      return true
    },
  )
  for (let delayMs = FIRST_LISTING_DELAY_MS; ; delayMs = Math.min(delayMs * 2, MAX_LISTING_DELAY_MS)) {
    // Only a listing asked for AFTER the close attempt ended may refuse the confirmation.
    const attemptEnded = client.listSessions === undefined ? await closed : await endedWithin(closed, delayMs)
    if (!connected()) throw new HostSessionDetachedError("confirm close_session")
    if (client.listSessions === undefined) throw closeError ?? new HostSessionUnresponsiveError()
    const listing = client.listSessions({ include_workers: true })
    const sessions = await (attemptEnded ? listing : listing.catch(() => undefined))
    if (!connected()) throw new HostSessionDetachedError("confirm close_session")
    if (sessions !== undefined && !sessions.some((session) => session.sessionId === routingId)) return
    if (attemptEnded) throw closeError ?? new HostSessionUnresponsiveError()
  }
}

async function endedWithin(closed: Promise<boolean>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const waited = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms)
  })
  try {
    return await Promise.race([closed, waited])
  } finally {
    clearTimeout(timer)
  }
}
