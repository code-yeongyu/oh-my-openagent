import {
  AttachClosedError,
  LocalApiError,
  type ClientErrorCode,
  type ErrorCode,
} from "../../../../device-service-core/src/wire"
import { THREAD_ERROR_CODES } from "../thread/errors"
import type { RemoteFailure } from "./types"

/**
 * Remote wire codes include every thread code a peer can return, including historical ones.
 * The device SDK also uses `transport_closed` for a lost connection.
 */
export const REMOTE_CODES = [
  ...THREAD_ERROR_CODES,
  "timeout",
  "session_ended",
  "sender_not_allowed",
  "local_only",
  // #13414 W3, silent devices (#13406): the first two ran nothing; `undelivered` is safe to resend
  // under a new op id; `transport_expired`, `unconfirmed` and `host_error` may have run (uncertain).
  "host_not_answering",
  "no_transport",
  "undelivered",
  "transport_expired",
  "unconfirmed",
  "host_error",
] as const
export type RemoteCode = (typeof REMOTE_CODES)[number]
const isRemoteCode = (code: string): code is RemoteCode => (REMOTE_CODES as readonly string[]).includes(code)

export const remoteFailure = (
  code: RemoteCode,
  message: string,
  next_action: string,
  extra: Omit<RemoteFailure, "kind" | "code" | "message" | "next_action"> = {},
): RemoteFailure => ({ kind: "error", code, message, next_action, ...extra })

export const incompleteEngineListing = (device?: string) =>
  remoteFailure("device_unavailable", "The engine listing is incomplete.", "Retry the request.", {
    details: { reason: "listing_incomplete", ...(device === undefined ? {} : { device }) },
  })

/** An engine's own code. None comes near 64 characters; the reference names that bound. */
export const engineErrorCode = (value: unknown): string | undefined =>
  typeof value === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(value) ? value : undefined

type LocalApiCode = ErrorCode | ClientErrorCode
type Mapped = { readonly code: RemoteCode; readonly details?: Readonly<Record<string, unknown>> }

// How every code the local API (L0) or the device service raises reaches a caller. Typed over the whole vocabulary, so a
// code the vendored client adds fails the typecheck here. The four lines the design names: handshake_timeout and closed
// are device_unavailable, request_timeout is timeout (uncertain when it may have run, see failureFromError).
const LOCAL_API_CODES: Readonly<Record<LocalApiCode, Mapped>> = {
  handshake_timeout: { code: "device_unavailable" },
  request_timeout: { code: "timeout" },
  // relay-daemon#1643: the caller's own signal ended a read or listing.
  aborted: { code: "cancelled" },
  closed: { code: "device_unavailable" },
  insecure_state_dir: { code: "device_unavailable" },
  server_proof_invalid: { code: "device_unavailable" },
  refused: { code: "device_unavailable" },
  read_failed: { code: "device_unavailable" },
  host_not_answering: { code: "host_not_answering" },
  signed_out: { code: "device_unavailable" },
  sign_in_required: { code: "device_unavailable" },
  service_disabled: { code: "device_unavailable" },
  activation_pending: { code: "device_unavailable" },
  authorization_stale: { code: "device_unavailable" },
  device_mismatch: { code: "device_unavailable" },
  device_changed: { code: "device_unavailable" },
  account_changed: { code: "device_unavailable" },
  device_key_invalid: { code: "device_unavailable" },
  owner_transfer: { code: "device_unavailable" },
  unauthenticated: { code: "device_unavailable" },
  client_proof_invalid: { code: "device_unavailable" },
  plan_required: { code: "relay_requires_paid_plan" },
  forbidden: { code: "scope_denied" },
  device_offline: { code: "device_offline" },
  peer_not_found: { code: "not_found", details: { kind: "device" } },
  peer_not_session_client: { code: "not_found", details: { kind: "device" } },
  session_not_found: { code: "not_found", details: { kind: "session" } },
  session_ambiguous: { code: "ambiguous_target", details: { kind: "session" } },
  not_attached: { code: "not_found", details: { kind: "handle" } },
  // omo#13037 A5.1: an answer to a delivery no hand-off waits on; nothing was applied.
  unknown_delivery: { code: "not_found", details: { kind: "delivery" } },
  message_too_long: { code: "message_too_large" },
  upload_incomplete: { code: "invalid_arguments" },
  invalid_request: { code: "unsupported" },
  unknown_type: { code: "unsupported" },
  malformed: { code: "unsupported" },
  method_unclassified: { code: "unsupported" },
  method_local_only: { code: "unsupported" },
  unsupported: { code: "unsupported" },
  engine_too_old: { code: "unsupported" },
  command_id_conflict: { code: "idempotency_conflict" },
  protocol_violation: { code: "internal_error" },
  internal: { code: "internal_error" },
}

/** Why an own-device attach found no session: no engine listed it. Any other reason is a refusal after one did. */
export const NOT_LISTED = "not_listed"

/** What an engine that is shutting down or being replaced refuses with. */
export const LEAVING_ENGINE = ["host_stopping", "host_draining"] as const

// The engine's own failure codes that are renamed on the way up (B1 mappings, R-05 restored). Every other engine code
// keeps its name when it is already a remote code.
// A Map, not an object literal: a wire code naming an Object prototype member must never resolve to that member.
const ENGINE_CODES: ReadonlyMap<string, Mapped> = new Map<string, Mapped>([
  ["model_unavailable", { code: "model_not_found" }],
  ["invalid_level", { code: "thinking_level_unsupported" }],
  ["worktree_failed", { code: "unsupported", details: { feature: "worktree" } }],
  ["not_running", { code: "not_resumable" }],
  // An engine that is shutting down or being replaced: the next one serves the session.
  ...LEAVING_ENGINE.map((reason) => [reason, { code: "device_unavailable", details: { reason } }] as const),
  ["handle_lost", { code: "not_found", details: { kind: "handle" } }],
])

/** `model_unavailable` becomes `model_ambiguous` when the host names candidates (B1). */
export const engineCode = (code: string, candidates?: readonly string[]): Mapped =>
  code === "model_unavailable" && candidates !== undefined && candidates.length > 0
    ? { code: "model_ambiguous", details: { candidates } }
    : (ENGINE_CODES.get(code) ??
      (isRemoteCode(code) ? { code } : { code: "unsupported", details: { engine_code: code } }))

// Each next action names an SDK operation, never a CLI verb: the CLI renderer adds the verb (B1, R7).
const NEXT_ACTION: Partial<Record<RemoteCode, string>> = {
  device_unavailable: "Call service.status to see why the device service cannot serve this, then retry.",
  relay_requires_paid_plan: "The account's plan has no relay; upgrade it, then call service.status.",
  timeout: "Retry the call; if it changes something, read the current state first.",
  cancelled: "Call it again if it is still wanted.",
  not_found: "Call devices.list or sessions.list for the current ids.",
  scope_denied: "Call service.status for the device service's state; this client may not make this call.",
  unsupported: "Update omo and the device service, then retry.",
  message_too_large: "Send less in one call.",
  idempotency_conflict: "Retry with a new idempotency key.",
  internal_error: "Retry; if it fails again, report it with the details.",
  host_not_answering: "Call devices.list to see whether the device is online, then retry.",
  no_transport: "Call service.status to see why this device has no relay transport, then retry.",
  device_offline: "Call devices.list; retry once the device is online.",
  undelivered: "Nothing ran; resend with a new idempotency key.",
  transport_expired: "It may have run; read the session's current state before resending.",
  unconfirmed: "It may have run; read the session's current state before resending.",
  host_error: "It may have run; read the session's current state before resending.",
  delivered_unconfirmed:
    "The relay accepted it for the device, so it may have run or may still run; read the session's current state before resending.",
  invalid_arguments: "Fix the arguments and call it again.",
  not_applied: "Not in effect; safe to repeat.",
}

export const nextActionFor = (code: RemoteCode): string => NEXT_ACTION[code] ?? "Retry the call."

/**
 * This device's own engine cannot serve this client at its operator endpoint (local-attach.ts), so a session on this
 * device cannot be followed or attached: `not_running`, nothing serves the endpoint (none there, or a stale one nobody
 * listens on); `unreachable`, something answers but this client cannot use it (a connect error such as EACCES, the
 * endpoint's identity or key check). The device service is not at fault: it is refused like any other unreachable local
 * endpoint, and failureFromError names the engine (details.feature local_engine, details.reason the cause).
 */
export class LocalEngineUnavailable extends LocalApiError {
  readonly engine: "not_running" | "unreachable"
  constructor(engine: "not_running" | "unreachable", reason: string) {
    super("refused", reason)
    this.engine = engine
  }
}

/**
 * A thrown error from L0/L1 as a typed failure. `mutating`: the call may have changed something on the service, so a
 * timeout or cancellation after it was sent is uncertain.
 */
export const failureFromError = (error: unknown, mutating: boolean): RemoteFailure => {
  if (!(error instanceof LocalApiError))
    return remoteFailure(
      "device_unavailable",
      `The device service did not answer: ${error instanceof Error ? error.message : String(error)}.`,
      nextActionFor("device_unavailable"),
    )
  if (error instanceof LocalEngineUnavailable) {
    const running = error.engine === "unreachable"
    return remoteFailure(
      "device_unavailable",
      `This device's engine ${running ? "did not accept this client" : "is not running"}, so its sessions cannot be followed or attached here (${error.reason}).`,
      running ? "Restart omo on this device, then retry." : "Start omo on this device, then retry.",
      { details: { feature: "local_engine", reason: error.engine, local_api_code: error.code } },
    )
  }
  const mapped = LOCAL_API_CODES[error.code]
  const uncertain =
    (mapped.code === "timeout" && (mutating || error.command_id !== undefined)) ||
    (mutating && error instanceof AttachClosedError && error.written)
  return remoteFailure(mapped.code, `${error.code}: ${error.reason}`, nextActionFor(mapped.code), {
    ...(uncertain ? { uncertain: true } : {}),
    ...(error.command_id === undefined ? {} : { command_id: error.command_id }),
    details: {
      ...mapped.details,
      local_api_code: error.code,
      ...(error.action === null ? {} : { action: error.action }),
    },
  })
}

/**
 * A history read's thrown error as a typed failure. session.read carries nothing of the caller's but its page (`before`,
 * `tail`), so the device service refusing it invalid_request is the caller's argument, as the engine's own refusal of
 * an unknown `before` or a bad page size is for a session on this device (local-attach.ts): both are invalid_arguments.
 */
export const readFailureFromError = (error: unknown): RemoteFailure => {
  const failure = failureFromError(error, false)
  return error instanceof LocalApiError && error.code === "invalid_request"
    ? { ...failure, code: "invalid_arguments", next_action: nextActionFor("invalid_arguments") }
    : failure
}

/**
 * Exit codes (B1): 0 ok, 1 a typed refusal, 3 unavailable (device_unavailable, relay_requires_paid_plan, the
 * device service not installed or not reachable, this device signed out, a device that does not answer or cannot be
 * reached), 4 session_ended, 124 timeout, 130
 * cancelled. 2 (usage) is the CLI's own, never a failure.
 */
export const exitCodeOf = (failure: RemoteFailure | undefined): 0 | 1 | 3 | 4 | 124 | 130 => {
  if (failure === undefined) return 0
  switch (failure.code) {
    case "device_unavailable":
    case "device_service_unavailable":
    case "signed_out":
    case "relay_requires_paid_plan":
    case "host_not_answering":
    case "no_transport":
    case "device_offline":
      return 3
    case "session_ended":
      return 4
    case "timeout":
      return 124
    case "cancelled":
      return 130
    default:
      return 1
  }
}
