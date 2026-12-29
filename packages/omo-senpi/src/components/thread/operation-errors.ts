import { THREAD_ERROR_CODES, type ThreadErrorCode } from "./errors"

// A peer or a stored receipt can carry these codes. A new thread operation does not choose them.
// The SDK contract lists why it holds each of them. The scenario test checks the two surfaces agree.
const WIRE_ONLY = [
  "orphaned",
  "no_active_turn",
  "approval_unavailable",
  "approval_route_locked",
  "transport_closed",
] as const satisfies readonly ThreadErrorCode[]

export type ThreadOperationErrorCode = Exclude<ThreadErrorCode, (typeof WIRE_ONLY)[number]>

const wireOnly: ReadonlySet<ThreadErrorCode> = new Set(WIRE_ONLY)

/** The codes thread operations produce, in wire order. */
export const THREAD_OPERATION_ERROR_CODES: readonly ThreadOperationErrorCode[] = THREAD_ERROR_CODES.filter(
  (code): code is ThreadOperationErrorCode => !wireOnly.has(code),
)
