import { stat } from "node:fs/promises"
import { threadToolFailure } from "./errors"
import { isHostTimeout } from "./tools/session-error"

export const MAX_TRANSCRIPT_BYTES = 4 * 1024 * 1024

export function transcriptTooLarge() {
  return threadToolFailure(
    "message_too_large",
    "The transcript exceeds the bounded live read window.",
    "Retry with a smaller limit or inspect the session file.",
    { reason: "transcript_too_large" },
  )
}

export function localReadFailure(error: unknown) {
  const code = error instanceof Error && "code" in error ? error.code : undefined
  if (code === "response_too_large" || code === "record_too_large" || code === "message_too_long")
    return transcriptTooLarge()
  if (code === "host_busy" || code === "overloaded")
    return threadToolFailure("overloaded", "The thread host is busy.", "Retry after a short wait.", {
      reason: "host_busy",
    })
  if (code === "target_retired" || code === "session_retired")
    return threadToolFailure("target_retired", "The session was retired.", "Read its successor instead.", {
      reason: "target_retired",
    })
  const reason =
    isHostTimeout(error) ||
    code === "ETIMEDOUT" ||
    code === "request_timeout" ||
    code === "host_not_answering" ||
    (error instanceof Error && error.name === "TimeoutError")
      ? "request_timeout"
      : error instanceof Error && error.message === "thread RPC connection closed before the response arrived"
        ? "connection_closed"
        : code === "ECONNRESET" ||
            code === "ECONNREFUSED" ||
            code === "EPIPE" ||
            code === "ENOTCONN" ||
            code === "ENOENT"
          ? code
          : code === "unknown_session" || code === "not_found"
            ? "unknown_session"
            : "host_read_failed"
  return threadToolFailure(
    "device_unavailable",
    "The thread host could not answer the transcript read.",
    "Check thread_list (tool.thread_list() in an eval cell) and retry when the host is ready.",
    { reason },
  )
}

// Legacy forward cursors and older terminals only support get_messages. Never ask them to serialize a huge file.
export async function largeTranscript(path: string | undefined): Promise<boolean> {
  if (!path) return false
  const file = await stat(path).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined
    throw error
  })
  return (file?.size ?? 0) > MAX_TRANSCRIPT_BYTES
}
