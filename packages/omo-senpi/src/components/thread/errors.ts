// Thread tool failure taxonomy. Every thread tool returns failures as data (kind:"error"),
// never as an exception, and every failure names the next action so the caller can recover
// in one step (authoring rule R7).

/** Wire vocabulary for receiving and replaying failures. Use ThreadOperationErrorCode for new refusals. */
export const THREAD_ERROR_CODES = [
  "invalid_arguments",
  "caller_context_missing",
  "not_found",
  "reply_target_mismatch",
  "ambiguous_target",
  "scope_denied",
  "name_conflict",
  "not_resumable",
  "target_retired",
  "orphaned",
  "foreign_live_owner",
  "no_active_turn",
  "turn_conflict",
  "turn_active",
  "not_steerable",
  "message_too_large",
  "queue_full",
  "cursor_invalid",
  "cursor_stale",
  "idempotency_conflict",
  "idempotency_in_progress",
  "idempotency_uncertain",
  "delivered_unconfirmed",
  "prompt_not_started",
  "approval_unavailable",
  "approval_route_locked",
  "partial_commit",
  "unsupported",
  "overloaded",
  "transport_closed",
  "device_unavailable",
  "internal_error",
  "model_not_found",
  "model_ambiguous",
  "thinking_level_unsupported",
  "loop_detected",
  "pair_loop_guard",
  "chain_count_limit",
  "device_offline",
  "relay_requires_paid_plan",
  // #15689: why another device cannot be reached, by cause: no device service, or a device that is not signed in.
  "device_service_unavailable",
  "signed_out",
  "alias_taken",
  "gateway_schema_too_new",
  "cancelled",
  "not_creator",
  "metadata_too_large",
  "not_applied",
] as const

export type ThreadErrorCode = (typeof THREAD_ERROR_CODES)[number]

const CODE_SET: ReadonlySet<string> = new Set(THREAD_ERROR_CODES)

export function isThreadErrorCode(value: unknown): value is ThreadErrorCode {
  return typeof value === "string" && CODE_SET.has(value)
}

// The data-shaped failure every thread tool returns on the error branch of its result union.
// `next_action` is the recovery prompt for the model; `details` carries structured payloads
// such as the candidate list for ambiguous_target.
export type ThreadToolFailure = {
  readonly code: ThreadErrorCode
  readonly message: string
  readonly next_action: string
  readonly details?: Readonly<Record<string, unknown>>
  /** True when the call left this device and its effect could not be read back (design 4.4); absent otherwise. */
  readonly uncertain?: boolean
}

export function threadToolFailure(
  code: ThreadErrorCode,
  message: string,
  nextAction: string,
  details?: Readonly<Record<string, unknown>>,
): ThreadToolFailure {
  if (!isThreadErrorCode(code)) {
    throw new Error(`unknown thread error code: ${String(code)}`)
  }
  return { code, message, next_action: nextAction, ...(details === undefined ? {} : { details }) }
}

/**
 * The thread client sidecar (`#omo-thread-client-runtime`) could not be loaded. Its own error names a file or a module
 * specifier, so the answer is fixed text and the cause stays out of it.
 */
export const THREAD_CLIENT_UNAVAILABLE = "thread_client_unavailable"

/** The fixed answer of every thread surface whose call needed the thread client sidecar and could not load it. */
export const THREAD_CLIENT_UNAVAILABLE_TEXT = {
  message: "The thread client of this omo installation could not be loaded.",
  next_action: "Reinstall omo, then call it again.",
} as const

/**
 * The gateway store refuses to open because a newer omo build on this machine already migrated it past the schema this
 * build knows (`gateway/schema.ts` `GatewaySchemaVersionError`, carried across the store worker with its `details`).
 * The refusal stands, since reading a newer schema could corrupt it; this turns it into the one failure that names
 * both versions and the remedy. Any other error answers undefined.
 */
export function gatewaySchemaRefusal(error: unknown): ThreadToolFailure | undefined {
  const { code, details } = (error ?? {}) as {
    code?: unknown
    details?: { found?: unknown; supported?: unknown; extension?: unknown }
  }
  if (
    code !== "gateway_schema_too_new" ||
    typeof details?.found !== "number" ||
    typeof details.supported !== "number" ||
    details.extension !== undefined
  )
    return undefined
  const command = UPDATE_COMMAND
  return threadToolFailure(
    "gateway_schema_too_new",
    `This omo build reads gateway schema ${details.supported}, but this machine's gateway store is at schema ${details.found}: a newer omo build already upgraded it. Nothing was sent or changed.`,
    `Update omo with \`${command}\`, restart this session, then retry.`,
    { gateway_schema: details.found, binary_schema: details.supported, update_command: command },
  )
}

/**
 * The pair loop guard (`gateway/store-ops.ts` `takePairToken`): one sender spent its burst to one target within the
 * bucket's refill window, which only a send loop between two sessions does. The message names both ends and the burst;
 * the next action names when the next send to that target is accepted. The relay leg (`remote/relay-transport.ts`)
 * builds its answer from the same two texts.
 */
export function pairLoopGuardMessage(sender: string, target: string, burst: number, windowMs: number): string {
  return `${burst} sends from ${sender} to ${target} within ${windowMs / 1000} s; this one was not delivered.`
}

export function pairLoopGuardNextAction(retryAfterMs: number): string {
  return `This looks like a send loop between these two sessions; the next send to this target is accepted after ${Math.ceil(retryAfterMs / 1000)} s.`
}

/**
 * The one command that updates any omo build: a release updates itself, a source build answers with its own rebuild command
 * (omo-native `compile-entry.ts`). Nothing in the environment can name a better one: the engine strips `SENPI_BRAND` at
 * startup and the `omo thread` CLI runs in the launcher, which never has it.
 */
const UPDATE_COMMAND = "omo update"

/**
 * A failure as a tool result carries it (`{ kind: "error", error }`): remote-ops.ts and holder.ts answer this shape. It
 * sits here, beside threadToolFailure, so a module the SDK root reaches (remote-ops.ts) builds one without the address
 * refusals and their text registry (slice P1c, #15031).
 */
export type Failed = { readonly kind: "error"; readonly error: ThreadToolFailure }

export const failed = (
  code: ThreadErrorCode,
  message: string,
  next: string,
  details?: Readonly<Record<string, unknown>>,
): Failed => ({ kind: "error", error: threadToolFailure(code, message, next, details) })
