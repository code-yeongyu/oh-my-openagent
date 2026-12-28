export type ErrorCode =
  | "invalid_input"
  | "unknown_source"
  | "empty_query"
  | "session_not_found"
  | "ambiguous_session"
  | "transcript_unavailable"

export type OpError = {
  readonly kind: "error"
  readonly error: { readonly code: ErrorCode; readonly message: string; readonly next_action: string }
}

export type Ok<T> = { readonly kind: "ok" } & T

export function ok<T extends object>(value: T): Ok<T> {
  return { kind: "ok", ...value }
}

export function fail(code: ErrorCode, message: string, nextAction: string): OpError {
  return { kind: "error", error: { code, message, next_action: nextAction } }
}
