import type { Socket } from "node:net"

export type RpcFrame = {
  readonly success?: boolean
  readonly data?: unknown
  readonly error?: unknown
  readonly errorCode?: unknown
  readonly errorData?: unknown
}
export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
export function dataRecord(frame: RpcFrame, command: unknown): Record<string, unknown> {
  if (
    frame.success === false &&
    command === "set_thinking_level" &&
    typeof frame.error === "string" &&
    /^Thinking level .+ is not supported by the active model\.$/.test(frame.error)
  ) {
    throw new Error(`thinking_level_unsupported:${frame.error}`)
  }
  if (frame.success === false && frame.error === "unsupported") throw new Error(`unsupported:${String(command)}`)
  // An engine from before senpi's archived flag answers set_session_archived as a command it does not know.
  if (
    frame.success === false &&
    command === "set_session_archived" &&
    (frame.errorCode === "unknown_command" ||
      frame.error === "unknown_command" ||
      (typeof frame.error === "string" && frame.error.startsWith("Unknown command:")))
  )
    throw new Error(`unsupported:${command}`)
  if (
    frame.success &&
    frame.data === undefined &&
    (command === "set_session_name" || command === "set_thinking_level" || command === "set_session_archived")
  )
    return {}
  if (!frame.success && (command === "get_entries" || command === "get_messages")) {
    const code = frame.errorCode ?? frame.error
    if (command === "get_entries" && (code === "unknown_command" || code === "unknown_type" || code === "unsupported"))
      throw new Error("unsupported:get_entries")
    throw Object.assign(new Error("Thread transcript RPC refused"), { code })
  }
  if (!frame.success || !record(frame.data))
    throw new Error(`thread RPC request failed: ${JSON.stringify(frame.error ?? frame)}`)
  return frame.data
}
/** Opens the one-shot connection a request runs on; a test seam that observes which endpoint is dialed. */
export type ThreadSocketConnect = (socketPath: string) => Socket

export const REQUEST_TIMEOUT_MS = 60_000
/**
 * A terminal answers from the user's own process: a suspended (`^Z`) or busy one costs a listing at
 * most this long, the same bound senpi's `status --all` probes a `tui` row under (TUI_PROBE_TIMEOUT_MS).
 */
export const TUI_REQUEST_TIMEOUT_MS = 1_500

/**
 * Marks a read-only listing as an observation (senpi `OBSERVE_REQUEST_FIELD`): without it the supervisor
 * counts the connection as an attachment, so every thread tool call would reset each shard's idle window
 * and no shard would ever idle out. A request that acts on a session never carries it itself, but on an
 * rpc_host its connection still opens with an observing `get_protocol_info` (the auth challenge and capability
 * probe, `requestFrame`); the session command is then held by `attach_session` (`attachment-fence.ts`) when
 * the host advertises it.
 */
export const OBSERVE = { observe: true } as const
