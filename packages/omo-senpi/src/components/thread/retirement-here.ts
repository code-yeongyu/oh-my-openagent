import { closeSync, fstatSync, openSync, readSync } from "node:fs"
import { findDiskSessions } from "./address-book"
import { SESSION_CLOSED_ENTRY } from "./gateway/graceful-close-returns"
import { retirementOf } from "./retired"
import { retiredFailure, type Retirement } from "./retired-failure"
import type { ThreadHostView } from "./tools/ports"
import { parseSessionLines, SESSION_FACTS_WINDOW_BYTES } from "./session-facts"

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** senpi's transcript entry for a non-input effect (`effect-record.ts` `RPC_EFFECT_ENTRY`); an unload is one. */
const RPC_EFFECT_ENTRY = "rpc_effect"

/**
 * When one transcript entry records a close on request: an `rpc_effect` unload in state `done` (#14273), or the
 * `session-closed` record a graceful close writes (omo#14313), which a terminal's own close leaves without an effect.
 */
function closeInstantOf(customType: unknown, data: Record<string, unknown>): number | undefined {
  const stamp =
    customType === RPC_EFFECT_ENTRY
      ? data["kind"] === "unload" && data["state"] === "done"
        ? data["updatedAt"]
        : undefined
      : customType === SESSION_CLOSED_ENTRY
        ? data["at"]
        : undefined
  return typeof stamp === "string" ? Date.parse(stamp) : undefined
}

/**
 * The newest `unload_session` the session's transcript tail records as done (#14273): senpi writes the effect of an
 * unload that carries an `effectId` (the close ladder sends one) to the transcript before it tears the session down, so
 * the holder knows the session was closed on request, and when, whichever device asked. An idle park writes nothing.
 */
export function closedAtOf(path: string): number | undefined {
  let fd: number
  try {
    fd = openSync(path, "r")
  } catch {
    return undefined
  }
  try {
    const size = fstatSync(fd).size
    const start = Math.max(0, size - SESSION_FACTS_WINDOW_BYTES)
    const buffer = Buffer.alloc(size - start)
    const read = readSync(fd, buffer, 0, buffer.length, start)
    let closedAt: number | undefined
    for (const entry of parseSessionLines(buffer.subarray(0, read).toString("utf8"), start > 0)) {
      if (entry.type !== "custom" || !record(entry.data)) continue
      const at = closeInstantOf(entry.customType, entry.data)
      if (at === undefined) continue
      if (Number.isFinite(at) && (closedAt === undefined || at > closedAt)) closedAt = at
    }
    return closedAt
  } finally {
    closeSync(fd)
  }
}

/**
 * The thread's retirement as this device knows it: its holder's transcript and mark when its one session file is here,
 * else the mark. A leaf beside the wake path's session target, so the senders that check it do not load the wake path.
 */
export function retirementHere(sessionsDirectory: string, durableId: string): Retirement | undefined {
  const found = findDiskSessions(sessionsDirectory, durableId, { id_only: true })
  const [only] = found
  if (only === undefined || found.length > 1) return retirementOf(sessionsDirectory, durableId)
  return retirementOf(sessionsDirectory, durableId, closedAtOf(only.session_path))
}

/**
 * The refusal of a send to a retired thread this device holds (#15211), for every sender of this device: the
 * thread_send tool and the core's send behind `omo thread send` and the SDK (omo#15651). A thread the send's view lists
 * live counts its mark alone (an explicit reopen runs it again); any other counts its holder's transcript too. The
 * refusal names the thread as the caller addressed it.
 */
export function retiredSendRefusal(
  sessionsDirectory: string,
  view: ThreadHostView,
  thread: string,
  address: string,
): ReturnType<typeof retiredFailure> | undefined {
  const live = view.sessions.some((session) => (session.durableSessionId ?? session.sessionId) === thread)
  const retired = live ? retirementOf(sessionsDirectory, thread) : retirementHere(sessionsDirectory, thread)
  if (retired === undefined) return undefined
  const refusal = retiredFailure(thread, retired)
  if (address === thread) return refusal
  // The SDK root's leaf names the id alone; a send addressed by name is told that name first, then the id.
  const message = `Thread ${address} (${thread}) ${refusal.error.message.slice(`Thread ${thread} `.length)}`
  return { ...refusal, error: { ...refusal.error, message } }
}
