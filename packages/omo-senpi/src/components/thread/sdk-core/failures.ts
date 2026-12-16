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
import { reportUnexpected, type UnexpectedPort, withUnexpectedLog } from "../../omo-sdk/unexpected-port"

export type Failure = { readonly kind: "error"; readonly error: ThreadToolFailure }

export function fail(
  code: Parameters<typeof threadToolFailure>[0],
  message: string,
  next: string,
  details?: Readonly<Record<string, unknown>>,
): Failure {
  return { kind: "error", error: threadToolFailure(code, message, next, details) }
}

/** How a surface words the refusals a thrown failure maps to; the codes, fields and fixed text are the mapping's own. */
export type ThrownWording = {
  readonly hostUnavailable: string
  readonly unsupported: (command: string) => string
  readonly unsupportedNext: string
  readonly unexpectedNext: string
}

/** The thread SDK's and the root's wording. */
const SDK_WORDING: ThrownWording = {
  hostUnavailable: "Retry when a host or terminal session is running.",
  unsupported: (command) => `The target's endpoint does not accept ${command}.`,
  unsupportedNext: "Use thread read to follow the session.",
  unexpectedNext: "Run omo thread list and retry after checking the target.",
}

/**
 * The fixed sentence of an rpc host dial refused for its identity or its key record (senpi-task `socket-auth.ts`
 * RpcIdentityError, read by shape since the thread client runs in its own bundle): the host's own session sentence when it
 * has one, else one per code. Never the endpoint or a key record's path (B8); dev's remedy wording is kept.
 */
const IDENTITY_TEXT: Readonly<Record<string, string>> = {
  host_identity_unproven: "no usable key record names this endpoint; set SENPI_RPC_KEY_ROOT to the host's agent dir",
  auth_required:
    "the host requires authentication and no usable key record was found; set SENPI_RPC_KEY_ROOT to the host's agent dir",
  auth_failed: "the host refused this device's key record",
  unsafe_key_record: "a key record for this endpoint is not safe to use (owner or mode); fix its owner and mode",
}

function identityRefusalText(error: unknown): string | undefined {
  if (!(error instanceof Error) || !("code" in error) || typeof error.code !== "string") return undefined
  const fixed = IDENTITY_TEXT[error.code]
  if (fixed === undefined) return undefined
  const session = "sessionText" in error && typeof error.sessionText === "string" ? error.sessionText : undefined
  return `${error.code}: ${session ?? fixed}`
}

/** The one fixed text every thread surface answers for an unexpected exception (security ruling B8). */
const UNEXPECTED_FAILURE_MESSAGE = "The thread operation failed unexpectedly."

/**
 * The ONE mapping of a thrown failure on every thread surface (B8, #14951). A known typed refusal keeps its approved
 * fields: a control's own refusal, a gateway schema refusal, an rpc host refused for its identity (its code and the one
 * fixed sentence the host check wrote for sessions, never a path), a host the surface names unavailable, a command an
 * endpoint does not take. Anything else, whatever it is (an Error, its stack and causes, a string, an object), answers
 * the fixed failure, and its value reaches only `onUnexpected`.
 */
export function thrown(error: unknown, onUnexpected?: UnexpectedPort, wording: ThrownWording = SDK_WORDING): Failure {
  // A control's typed refusal (another device's answer included) is the call's answer, as in the tools (#14755).
  const refusal = controlRefusalOf(error)
  if (refusal !== undefined) return { kind: "error", error: refusal }
  const schema = gatewaySchemaRefusal(error)
  if (schema !== undefined) return { kind: "error", error: schema }
  const identity = identityRefusalText(error)
  if (identity !== undefined)
    return fail("internal_error", `Thread operation failed: ${identity}`, wording.unexpectedNext)
  // Only an Error the surface raised itself carries one of these prefixes; anything else is unexpected.
  const message = error instanceof Error ? error.message : undefined
  if (message === THREAD_CLIENT_UNAVAILABLE)
    return fail("internal_error", THREAD_CLIENT_UNAVAILABLE_TEXT.message, THREAD_CLIENT_UNAVAILABLE_TEXT.next_action)
  if (message?.startsWith("device_unavailable:"))
    return fail(
      "device_unavailable",
      `The thread host is unavailable at ${message.slice("device_unavailable:".length)}.`,
      wording.hostUnavailable,
    )
  const refused = hostUnavailableRefusal(error)
  if (refused !== undefined)
    return fail("device_unavailable", `The thread host is unavailable: ${refused}.`, wording.hostUnavailable)
  if (message?.startsWith("unsupported:")) {
    const command = message.slice("unsupported:".length)
    return fail("unsupported", wording.unsupported(command), wording.unsupportedNext, { command })
  }
  // B8: the message and stack go to the logger port alone; the fixed text names the local file it wrote, if it did.
  return fail(
    "internal_error",
    withUnexpectedLog(UNEXPECTED_FAILURE_MESSAGE, reportUnexpected(onUnexpected, error)),
    wording.unexpectedNext,
  )
}

// omo#14130: every SDK operation runs inside one tool-call budget, as an agent's thread tool call does (tools.ts).
export async function guarded<T>(body: () => Promise<T>, onUnexpected?: UnexpectedPort): Promise<T | Failure> {
  try {
    // The refusal templates load from the thread client sidecar first (#15812), so a refusal the operation renders stays
    // synchronous.
    if (!refusalTextsLoaded()) await loadRefusalTexts()
    return await withCallDeadline(Date.now() + TOOL_CALL_BUDGET_MS, body)
  } catch (error) {
    return thrown(error, onUnexpected)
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
