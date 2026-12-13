import { type ThreadToolResult } from "../contracts"
import { TOOL_CALL_BUDGET_MS, withCallDeadline } from "../../call-budget/call-deadline"
import { controlRefusalOf } from "../control/port"
import {
  gatewaySchemaRefusal,
  THREAD_CLIENT_UNAVAILABLE,
  THREAD_CLIENT_UNAVAILABLE_TEXT,
  threadToolFailure,
  type ThreadToolFailure,
} from "../errors"
import { loadRefusalTexts, refusalTextsLoaded } from "../refusal-texts"
import { hostUnavailableRefusal } from "../../../../../senpi-task/src/runners/rpc-host/host-refusal"

export type Failure = { readonly kind: "error"; readonly error: ThreadToolFailure }

export function fail(
  code: Parameters<typeof threadToolFailure>[0],
  message: string,
  next: string,
  details?: Readonly<Record<string, unknown>>,
): Failure {
  return { kind: "error", error: threadToolFailure(code, message, next, details) }
}

/** The same mapping the tools apply to a thrown surface failure, so a script sees data, never a stack. */
export function thrown(error: unknown): Failure {
  // A control's typed refusal (another device's answer included) is the call's answer, as in the tools (#14755).
  const refusal = controlRefusalOf(error)
  if (refusal !== undefined) return { kind: "error", error: refusal }
  const schema = gatewaySchemaRefusal(error)
  if (schema !== undefined) return { kind: "error", error: schema }
  const message = error instanceof Error ? error.message : String(error)
  if (message === THREAD_CLIENT_UNAVAILABLE)
    return fail("internal_error", THREAD_CLIENT_UNAVAILABLE_TEXT.message, THREAD_CLIENT_UNAVAILABLE_TEXT.next_action)
  if (message.startsWith("device_unavailable:"))
    return fail(
      "device_unavailable",
      `The thread host is unavailable at ${message.slice("device_unavailable:".length)}.`,
      "Retry when a host or terminal session is running.",
    )
  const refused = hostUnavailableRefusal(error)
  if (refused !== undefined)
    return fail(
      "device_unavailable",
      `The thread host is unavailable: ${refused}.`,
      "Retry when a host or terminal session is running.",
    )
  if (message.startsWith("unsupported:"))
    return fail(
      "unsupported",
      `The target's endpoint does not accept ${message.slice("unsupported:".length)}.`,
      "Use thread read to follow the session.",
      { command: message.slice("unsupported:".length) },
    )
  return fail(
    "internal_error",
    `Thread operation failed: ${message}`,
    "Run omo thread list and retry after checking the target.",
  )
}

// omo#14130: every SDK operation runs inside one tool-call budget, as an agent's thread tool call does (tools.ts). It loads
// the refusal templates first (#15812), so a refusal the operation renders stays synchronous.
export async function guarded<T>(body: () => Promise<T>): Promise<T | Failure> {
  try {
    if (!refusalTextsLoaded()) await loadRefusalTexts()
    return await withCallDeadline(Date.now() + TOOL_CALL_BUDGET_MS, body)
  } catch (error) {
    return thrown(error)
  }
}

export const MINE_WITHOUT_SESSION: ThreadToolResult = {
  kind: "error",
  error: threadToolFailure(
    "caller_context_missing",
    "mine closes only threads the calling session opened, and a script is no session, so it has opened none.",
    "Close the thread without mine, or close it with mine from the session that opened it (tool.thread_close() in an eval cell).",
    { field: "mine" },
  ),
}
