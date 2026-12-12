import { THREAD_READ_MAX_BYTES, THREAD_TAIL_MAX_ITEMS } from "./contracts"
import { threadToolFailure } from "./errors"
import {
  CONTEXT_TAIL_MESSAGES,
  entryReadWindow,
  selectEntryPage,
  type EntryPageRead,
  type EntryRead,
} from "./paged-reader"
import { contextTail } from "./remote/context-tail"
import type { JsonObject, SessionProjector } from "./remote/ports"

export type ReadManager = {
  getSessionId(): string
  getLeafId(): string | null
  getEntry(id: string, options: { signal: AbortSignal }): Promise<JsonObject | undefined>
}

export function localReadFailure(code: unknown): Extract<EntryPageRead, { kind: "error" }> {
  const retry = "Check tool.thread_list() in an eval cell and retry when the holder is available."
  const failed = (kind: Parameters<typeof threadToolFailure>[0], reason: string, message: string, next = retry) => ({
    kind: "error" as const,
    error: threadToolFailure(kind, message, next, { reason }),
  })
  switch (code) {
    case "unknown_command":
    case "unsupported":
    case "unknown_observable_request":
    case "response_too_large":
    case "record_too_large":
    case "message_too_long":
    case "transcript_too_large":
      return failed(
        "message_too_large",
        "transcript_too_large",
        "The transcript exceeds the holder's bounded read window.",
        "Retry with limit: 1 and no cursor on an updated host, or read the saved thread after it stops.",
      )
    case "session_busy_lifecycle":
    case "host_overloaded":
    case "host_draining":
    case "session_busy":
      return failed("overloaded", code, "The thread host is busy.")
    case "session_retired":
    case "target_retired":
      return failed("target_retired", "target_retired", "The target session has retired.")
    case "host_unavailable":
    case "unknown_session":
    case "session_closing":
    case "session_not_held":
    case "session_identity_mismatch":
    case "extension_runtime_unavailable":
      return failed("host_unavailable", code, "The host no longer holds the selected session.")
    case "transcript_unreadable":
      return failed("host_unavailable", code, "The host could not read the indexed transcript entry.")
    case "request_timeout":
      return failed("host_unavailable", code, "The thread host did not answer the read in time.")
    default:
      return failed("host_unavailable", "host_read_failed", "The thread host could not return the requested history.")
  }
}

function validRead(value: unknown): value is EntryRead {
  if (typeof value !== "object" || value === null) return false
  const bounded = (n: unknown, max: number) =>
    n === undefined || (typeof n === "number" && Number.isSafeInteger(n) && n > 0 && n <= max)
  return (
    bounded(Reflect.get(value, "max_bytes"), THREAD_READ_MAX_BYTES) &&
    bounded(Reflect.get(value, "window"), THREAD_TAIL_MAX_ITEMS) &&
    (!("cursor" in value) || typeof value.cursor === "string")
  )
}

// Senpi's get_entries(tail) walks the entire append log. Follow the live leaf instead, stopping as
// soon as the engine's projection proves the requested window, including edits and compactions.
export async function answerLocalPage(
  manager: ReadManager,
  input: unknown,
  project: SessionProjector,
): Promise<EntryPageRead> {
  if (!validRead(input)) return localReadFailure("invalid_argument")
  const window = entryReadWindow(input)
  const leaf = manager.getLeafId()
  const signal = AbortSignal.timeout(3000)
  const entries: JsonObject[] = []
  let id = leaf
  let bytes = 0
  let checkAt = window ?? CONTEXT_TAIL_MESSAGES
  while (id !== null) {
    if (entries.length >= 512) return localReadFailure("transcript_too_large")
    signal.throwIfAborted()
    const entry = await manager.getEntry(id, { signal })
    if (entry === undefined || entry.id !== id) return localReadFailure("unknown_session")
    bytes += Buffer.byteLength(JSON.stringify(entry))
    if (bytes > 4 * THREAD_READ_MAX_BYTES) return localReadFailure("transcript_too_large")
    entries.push(entry)
    id = typeof entry.parentId === "string" ? entry.parentId : null
    if (id !== null && entries.length < checkAt) continue
    const status = contextTail([...entries].reverse(), leaf, id === null, project, window)
    if (status.kind === "closed") return selectEntryPage(status.tail, input)
    checkAt = Math.min(512, checkAt * 2)
  }
  return selectEntryPage({ messages: [], revision: "" }, input)
}
