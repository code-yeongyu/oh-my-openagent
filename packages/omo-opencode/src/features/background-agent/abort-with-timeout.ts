import { log } from "../../shared"
import { isRecord } from "../../shared/record-type-guard"
import type { OpencodeClient } from "./opencode-client"

function getAbortResponseError(response: unknown): unknown | undefined {
  if (!isRecord(response)) return undefined
  const error = response.error
  return error === undefined || error === null ? undefined : error
}

export const ABORT_TIMEOUT_MS = 10_000

export type AbortWithTimeoutResult =
  | { status: "aborted" }
  | { status: "timed_out" }
  | { status: "failed"; error: unknown }

export async function abortWithTimeout(
  client: OpencodeClient,
  sessionID: string,
  timeoutMs = ABORT_TIMEOUT_MS,
): Promise<AbortWithTimeoutResult> {
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined

  try {
    const result = await Promise.race<AbortWithTimeoutResult>([
      client.session.abort({ path: { id: sessionID } }).then(
        (response): AbortWithTimeoutResult => {
          const error = getAbortResponseError(response)
          if (error !== undefined) {
            log("[background-agent] Session abort returned an error response:", {
              sessionID,
              error,
            })
            return { status: "failed", error }
          }
          return { status: "aborted" }
        },
        (error): AbortWithTimeoutResult => {
          log("[background-agent] Session abort failed:", {
            sessionID,
            error,
          })
          return { status: "failed", error }
        },
      ),
      new Promise<{ status: "timed_out" }>((resolve) => {
        timeoutHandle = setTimeout(() => {
          resolve({ status: "timed_out" })
        }, timeoutMs)
      }),
    ])

    if (result.status === "timed_out") {
      log("[background-agent] Session abort timed out; continuing cleanup:", {
        sessionID,
        timeoutMs,
      })
      return { status: "timed_out" }
    }

    return result
  } finally {
    if (timeoutHandle) {
      clearTimeout(timeoutHandle)
    }
  }
}
