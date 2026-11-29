import { retirementOf } from "../retired"
import { retiredFailure } from "../retired-failure"
import { retirementHere } from "../wake/session-target"

/**
 * The one retired check every send to a thread on this device makes, the tool's and the CLI's (omo#15268): a retired
 * thread takes no delivery. A live session is retired only by its mark or its engine's record; one nothing runs also by
 * its transcript's own close on request (`retirementHere`).
 */
export function localRetirementFailure(
  sessions: string | undefined,
  thread: string,
  live: boolean,
): ReturnType<typeof retiredFailure> | undefined {
  if (sessions === undefined) return undefined
  const retired = live ? retirementOf(sessions, thread) : retirementHere(sessions, thread)
  return retired === undefined ? undefined : retiredFailure(thread, retired)
}
