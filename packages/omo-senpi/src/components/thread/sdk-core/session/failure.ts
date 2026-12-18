import { gatewaySchemaRefusal } from "../../errors"
import type { UnexpectedPort } from "../../../omo-sdk/unexpected-port"
import { thrown, type ThrownWording } from "../failures"
import { type ThreadToolResult } from "../../contracts"
import { isHostTimeout } from "../../tools/session-error"
import type { HostEnsureFailure } from "../../wake/host-ensure"
import { failure } from "../../tools/internals"

/** How the agent's thread tools word the refusals a thrown failure maps to (B8's one mapping, sdk-core/failures.ts). */
const TOOL_WORDING: ThrownWording = {
  hostUnavailable: "Retry when the shared Senpi host is running.",
  unsupported: (command) =>
    `The target's endpoint does not accept ${command}: that terminal runs an engine from before terminal session controls.`,
  unsupportedNext:
    "Update omo where that terminal runs and restart it, or use thread_send and thread_read (tool.thread_send() and tool.thread_read() in an eval cell); thread_list (tool.thread_list() in an eval cell) shows each thread's controls.",
  unexpectedNext: "Call thread_list (tool.thread_list() in an eval cell) and retry after checking the target.",
}

const SOCKET_ERROR_CODES: ReadonlySet<string> = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "EPIPE",
  "ETIMEDOUT",
  "ENOTCONN",
])

const LOCAL_API_HOST_UNAVAILABLE: ReadonlySet<string> = new Set([
  "request_timeout",
  "handshake_timeout",
  "closed",
  "peer_not_found",
  "protocol_violation",
  "read_failed",
  "internal",
  "host_detached",
  "sign_in_required",
  "signed_out",
])

function errorCodeOf(error: unknown): string | undefined {
  if (!(error instanceof Error) || !("code" in error)) return undefined
  const code = (error as { readonly code?: unknown }).code
  return typeof code === "string" ? code : undefined
}

export function sessionFailure(
  error: unknown,
  message: string,
  key: string,
  ensureFailure: HostEnsureFailure | undefined,
  onUnexpected: UnexpectedPort | undefined,
): ThreadToolResult {
  const schema = gatewaySchemaRefusal(error)
  if (schema !== undefined) return { kind: "error", error: schema }
  if (ensureFailure !== undefined && message.startsWith("device_unavailable:")) {
    return failure(
      "device_unavailable",
      "No thread host runs on this device, and the engine could not start one.",
      "Run omo host ensure --json on this device and read its answer, then retry.",
      {
        reason: "host_not_started",
        ensure: ensureFailure.reason,
        ...(ensureFailure.exit === undefined ? {} : { exit: ensureFailure.exit }),
      },
    )
  }
  // #15636: a host that did not answer is a host refusal, never an internal error. A create's receipt already keeps
  // what the open may have done (settled above), so a same-key retry finds that thread instead of opening another.
  if (isHostTimeout(error)) {
    return failure(
      "device_unavailable",
      "The thread host on this device took the connection but did not answer within the call's time.",
      key.startsWith("call:")
        ? "Retry when the shared Senpi host answers again; check it with thread_list (tool.thread_list() in an eval cell) first."
        : `Retry with the same idempotency_key (${key}) when the shared Senpi host answers again.`,
      { reason: "request_timeout" },
    )
  }
  // #16300: classify known closed-vocabulary operational failures without echoing raw exception messages or paths (B8).
  if (error instanceof Error && error.message === "thread RPC connection closed before the response arrived") {
    return failure(
      "device_unavailable",
      "The thread host closed the connection before answering.",
      "Retry the call; if it repeats, call thread_list (tool.thread_list() in an eval cell) or check the local host.",
      { reason: "connection_closed" },
    )
  }
  if (error instanceof Error && error.name === "LookupFenceRefused") {
    return failure(
      "device_unavailable",
      "A concurrent remote session lookup held the lookup gate past its wait; nothing was sent.",
      "Retry the call, or address the session directly with <device>/<thread>.",
      { reason: "lookup_fence_timeout", effect: "none" },
    )
  }
  const code = errorCodeOf(error)
  if (error instanceof Error && error.name === "LocalApiError" && code !== undefined) {
    if (code === "host_not_answering") {
      return failure(
        "overloaded",
        "The target device's host did not answer in time (host_not_answering).",
        "Retry after a short wait, or check thread_list (tool.thread_list() in an eval cell).",
        { reason: code },
      )
    }
    if (LOCAL_API_HOST_UNAVAILABLE.has(code)) {
      return failure(
        "device_unavailable",
        code === "sign_in_required" || code === "signed_out"
          ? `This device is not attached to the relay (${code}).`
          : `The device service could not complete the request (${code}).`,
        code === "sign_in_required" || code === "signed_out"
          ? "Sign in to omo on this device, then retry."
          : "Retry when the device service is reachable.",
        { reason: code },
      )
    }
  }
  if (code !== undefined && SOCKET_ERROR_CODES.has(code)) {
    return failure(
      "device_unavailable",
      `The thread host socket failed (${code}) before answering.`,
      "Retry when the shared Senpi host is running, or check thread_list (tool.thread_list() in an eval cell).",
      { reason: code },
    )
  }
  if (error instanceof Error && error.name === "TimeoutError") {
    return failure(
      "device_unavailable",
      "The thread operation exceeded its timeout.",
      "Retry the call; if it repeats, call thread_list (tool.thread_list() in an eval cell) or address <device>/<thread>.",
      { reason: "timeout" },
    )
  }
  // The one thrown-failure mapping (B8): a typed refusal keeps its fields; an unexpected exception answers fixed text
  // and its value goes to this engine's local log only.
  return thrown(error, onUnexpected, TOOL_WORDING)
}
