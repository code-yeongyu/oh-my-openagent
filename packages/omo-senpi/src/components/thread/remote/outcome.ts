import type { CommandResult } from "../../remote/index"
import { escapeForDisplay } from "@oh-my-opencode/utils/escape-for-display"
import { threadToolFailure, type ThreadToolFailure } from "../errors"
import { REFUSAL_CODES } from "../gateway/result"
import { refusal } from "../refusal-texts"
import type { RemoteCommandOutcome } from "./ports"

/**
 * The one mapping between what the device service answers for a command on another device and what every caller
 * tells the user: the relay transport, the remote session control and host, the thread SDK, `omo remote` and the
 * attach TUI all read a reply through `outcomeOf` and explain a failed one through `outcomeFailure` (#12885).
 */
type Failure = { readonly kind: "error"; readonly error: ThreadToolFailure }
const fail = (
  code: ThreadToolFailure["code"],
  message: string,
  next: string,
  details?: Readonly<Record<string, unknown>>,
): Failure => ({ kind: "error", error: threadToolFailure(code, message, next, details) })

/**
 * senpi S32: the other device refuses a thread call past its own user's `threads.chainCountLimit`, from its running
 * engine or, for a session that is not running, from its gateway store's intake. Nothing there needs updating and a
 * retry is refused again; only that device's user can allow more hops. `extra` carries the counts the store reports.
 */
export function chainCountLimitFailure(device: string, extra: Readonly<Record<string, unknown>> = {}): Failure {
  return fail(
    "chain_count_limit",
    `Device ${device} refused this thread call: the chain has made more hops than its user's thread chain limit (threads.chainCountLimit on device ${device}).`,
    `Do not retry or extend this chain; finish with what you have. Only the user of device ${device} can allow more hops, by raising or unsetting threads.chainCountLimit there.`,
    { ...extra, device, reason: "chain_count_limit", setting: "threads.chainCountLimit" },
  )
}

export function outcomeOf(result: CommandResult): RemoteCommandOutcome {
  const { outcome } = result
  if (outcome.state === "engine_refused") {
    const detail = outcome.receipt?.["reason"]
    return typeof detail === "string" && detail !== ""
      ? { kind: "refused", reason: outcome.reason, detail }
      : { kind: "refused", reason: outcome.reason }
  }
  if (outcome.state === "uncertain") return { kind: "uncertain", reason: outcome.reason }
  if (outcome.state === "engine_stale") return { kind: "uncertain", reason: "engine_stale" }
  const response = result.response ?? {}
  // The engine ran the command and answered it failed (the engine's `{success: false, error, errorCode}` envelope): a typed
  // refusal, so no caller reads `data` from a failed reply.
  if (response["success"] === false) {
    const code = response["errorCode"]
    const error = response["error"]
    return {
      kind: "refused",
      reason:
        typeof code === "string" && code.length > 0
          ? code
          : typeof error === "string" && error.length > 0
            ? error
            : "engine_failed",
    }
  }
  return result.located === undefined ? { kind: "ok", response } : { kind: "ok", response, located: result.located.key }
}

// The refusals that mean the other side runs a build without the record (senpi#6240): the device service refuses a record
// the engine's method classes do not name before it leaves the device (`method_unclassified`), senpi's delegated
// connection refuses an unclassified type (`delegation_unclassified`), and an older engine refuses an unknown command.
const ENGINE_LACKS_RECORD: ReadonlySet<string> = new Set([
  "method_unclassified",
  "delegation_unclassified",
  "unknown_command",
  "engine_capability_missing",
  "unsupported_command",
  "method_unknown",
])

/** Whether `reason` says the other device's engine has no such record, as an older build answers. */
export const engineLacksRecord = (reason: string): boolean =>
  ENGINE_LACKS_RECORD.has(reason) || reason.startsWith("Unknown command")

// #15887: the device service's own answers for a record or a type it does not take. With the reasons above, the only
// refusals an omo update can change; every other reason the device sent is answered as its own refusal.
const SERVICE_LACKS_RECORD: ReadonlySet<string> = new Set(["unsupported", "unknown_type"])

/** Whether a locate refusal names a device service that lacks `session.locate` (an older build, #14181). */
export const serviceLacksLocate = (reason: string): boolean =>
  SERVICE_LACKS_RECORD.has(reason) ||
  reason === "unknown_method" ||
  reason === "not_supported" ||
  engineLacksRecord(reason)

// #15887: the engine's typed refusals of a prompt whose session's provider cannot authenticate on that device (a missing
// key or an expired login it could not refresh, as senpi-task's start-failure-cause.ts reads them). Nothing ran there.
const NO_CREDENTIALS: ReadonlySet<string> = new Set(["provider_credentials_missing", "provider_credentials_expired"])

type UncertainReason = Extract<CommandResult["outcome"], { readonly state: "uncertain" }>["reason"]

// How each reason a read-only record can end uncertain with is answered once device-service.ts has refused it (nothing
// can have changed). Typed over the device service's whole uncertain vocabulary, so a new reason fails the typecheck
// here instead of falling through to "update omo".
export const READ_UNCERTAIN: Readonly<Record<UncertainReason, "retry" | "too_large">> = {
  request_gone: "retry",
  no_receipt: "retry",
  engine_restarted: "retry",
  recipient_revoked: "retry",
  transport_expired: "retry",
  unconfirmed: "retry",
  lease_expired: "retry",
  cancelled: "retry",
  hand_restarted: "retry",
  result_expired: "retry",
  record_too_large: "too_large",
  result_undecodable: "retry",
}

// Refusals given before the command reached the other device's engine (a lost connection, a failed attach, a host that
// did not answer within its bound): this call changed nothing there. Retrying is safe, and nothing about that device
// needs updating.
const UNANSWERED: ReadonlySet<string> = new Set([
  "closed",
  "protocol_violation",
  "internal",
  "read_failed",
  "request_timeout",
  "handshake_timeout",
  "attach_failed",
  "peer_not_found",
  "engine_stale",
  "lookup_fence_timeout",
])

/**
 * #14938: a device attached to the relay whose host did not answer within the service's bound (`host_not_answering`; a
 * detached device is `host_detached`), or did not route a session its engine still runs (`route_unlisted` with no
 * sign it stopped, #15004), is alive and busy. It answers `overloaded` with these details, never `device_unavailable`,
 * which stays the answer for a device that cannot be reached at all. Nothing was dispatched there.
 */
export const BUSY_DEVICE = { state: "busy", effect: "none", retry_after_ms: 30_000 } as const
const BUSY_DEVICE_NEXT_ACTION =
  "Retry after details.retry_after_ms under the same idempotency_key, or give up on that device for now: nothing was sent, so a retry delivers once."

/**
 * The reason a device service names beside a grant refusal while it installs or still verifies its own update: it takes
 * no new command until the update settles, then serves again with no grant changed. The device answered and nothing was
 * dispatched there, so it is a wait with a delay like a busy device's (#14938), never a grant to audit.
 */
export const DEVICE_UPDATING = "draining"
const UPDATING_DEVICE = { state: "updating", effect: "none", retry_after_ms: BUSY_DEVICE.retry_after_ms } as const

/**
 * #15093: the reasons that say a record's answer was lost after it left this device (the device service's uncertain
 * vocabulary, `delivered_unconfirmed`, `reply_lost`). None of them proves the record changed nothing, so no answer built
 * on one says so: a mutation's is uncertain (read first), and a read's, which the port refuses with the same reason, is a
 * retry whose effect is unknown. A send answers its pre-send read's lost answer as uncertain (`relay-transport.ts`).
 */
export const LOST_ANSWER: ReadonlySet<string> = new Set([
  "delivered_unconfirmed",
  "reply_lost",
  ...Object.entries(READ_UNCERTAIN)
    .filter(([, answer]) => answer === "retry")
    .map(([reason]) => reason),
])

// Device-service refusals that say THIS device is not attached to the relay: its sign-in lapsed (the service answers
// sign_in_required at once for any call toward another device, omo-relay-daemon's sign-in gate) or it is signed out here.
// Nothing reached the other device and no update helps; the remedy is signing in on this device.
const NOT_SIGNED_IN: ReadonlySet<string> = new Set(["sign_in_required", "signed_out"])

/** The failure for a refusal (a command's or a locate's) that names this device's own missing relay sign-in, if it is one. */
export function notSignedInFailure(reason: string, device: string): Failure | undefined {
  if (!NOT_SIGNED_IN.has(reason)) return undefined
  return fail(
    "device_unavailable",
    `This device is not attached to the relay (${reason}), so device ${device} cannot be reached; nothing was sent.`,
    "Retry when this device is signed in: sign in to omo here, then retry.",
    { device, reason },
  )
}

/**
 * The other device lists the session on a route that takes no delegated connections (a terminal endpoint, or one that
 * serves the session while its delegated endpoint redials) and holds no attach of this device to it: nothing ran, and
 * the command runs once this device attaches again (`receipt.reason` attach_required, relay-daemon tracked internally).
 */
export const attachRequired = (outcome: RemoteCommandOutcome): boolean =>
  outcome.kind === "refused" && outcome.reason === "engine_capability_missing" && outcome.detail === "attach_required"

// The causes an `engine_capability_missing` refusal can name that pass on their own: an attach the device no longer
// counts (after this device re-attached once), or no omo engine came up there. No cause is an engine that never takes it.
const ENGINE_NOT_READY: ReadonlySet<string> = new Set(["attach_required", "daemon_unavailable"])

/** The transient cause an `engine_capability_missing` refusal names, if it names one. */
export function engineNotReady(outcome: RemoteCommandOutcome): string | undefined {
  return outcome.kind === "refused" &&
    outcome.reason === "engine_capability_missing" &&
    outcome.detail !== undefined &&
    ENGINE_NOT_READY.has(outcome.detail)
    ? outcome.detail
    : undefined
}

/**
 * An answer that says nothing about the other device because it was not reached: the relay or this device could not
 * carry the command there, or no answer came back. Such an answer proves neither a refusal nor a live session there
 * (#14623 review M2, M4); an authorization denial (`remote_control_off`, `capability_missing`, ...) is not one.
 */
export function unreached(outcome: Exclude<RemoteCommandOutcome, { readonly kind: "ok" }>): boolean {
  if (outcome.kind === "uncertain") return true
  return (
    UNANSWERED.has(outcome.reason) ||
    LOST_ANSWER.has(outcome.reason) ||
    NOT_SIGNED_IN.has(outcome.reason) ||
    outcome.reason === "host_detached" ||
    outcome.reason === "not_attached" ||
    engineNotReady(outcome) !== undefined
  )
}

export function outcomeFailure(
  outcome: Exclude<RemoteCommandOutcome, { readonly kind: "ok" }>,
  device: string,
): Failure {
  // #13304: a reason another device sent is printed escaped; the comparisons below read it as received.
  const reason = escapeForDisplay(outcome.reason)
  if (outcome.kind === "uncertain" && outcome.reason === "delivered_unconfirmed")
    return fail(
      "delivered_unconfirmed",
      `The command left this device and the relay accepted it for device ${device}, but no answer came back in time (delivered_unconfirmed).`,
      "Do not resend it: it may have run, or may still run. Read the thread to see whether it did.",
      { device, reason },
    )
  if (outcome.kind === "uncertain")
    return fail(
      "idempotency_uncertain",
      `The command to device ${device} may or may not have run (${reason}).`,
      "Read the thread before deciding whether to retry.",
      { device, reason },
    )
  const notSignedIn = notSignedInFailure(outcome.reason, device)
  if (notSignedIn !== undefined) return notSignedIn
  if (outcome.reason === "capability_missing" && outcome.detail === DEVICE_UPDATING)
    return fail(
      "overloaded",
      `Device ${device} is updating its device service and takes no new command until the update settles (${DEVICE_UPDATING}). This call changed nothing there.`,
      BUSY_DEVICE_NEXT_ACTION,
      { device, reason: DEVICE_UPDATING, ...UPDATING_DEVICE },
    )
  if (outcome.reason === "capability_missing")
    return fail(
      "scope_denied",
      `Device ${device} does not grant this command.`,
      "Allow commands from this device on the other device, then retry.",
      { device, reason },
    )
  if (outcome.reason === "host_detached")
    return fail(
      "device_unavailable",
      `Device ${device} is not attached to the relay.`,
      "Retry when that device is signed in and online.",
      { device, reason },
    )
  if (outcome.reason === "no_primary_endpoint")
    return fail(
      "device_unavailable",
      `Device ${device} does not list its own engine, so nothing was opened (no_primary_endpoint).`,
      "On that device run `omo host ensure`; if it answers primary_without_product_plugin, run `omo host handoff` once that host's sessions are idle; if it refuses, save its output and `omo host status --json`, stop only the primary host (`omo host stop`; never `--force`, which ends its live sessions) and ensure again; with no `omo host` command (omob), restart that omo; if it still names no engine, update the device service on both devices. Then retry.",
      { device, reason: outcome.reason, remedy: "host_ensure_restart_or_update_device_service" },
    )
  if (outcome.reason === "host_not_answering")
    return fail(
      "overloaded",
      `Device ${device} is attached to the relay, but its host did not answer in time (host_not_answering): it is busy, not gone. This call changed nothing there.`,
      BUSY_DEVICE_NEXT_ACTION,
      { device, reason, ...BUSY_DEVICE },
    )
  if (UNANSWERED.has(outcome.reason))
    return fail(
      "device_unavailable",
      `Device ${device} did not answer (${reason}); this call changed nothing there.`,
      "Retry; nothing needs to be checked first.",
      { device, reason, effect: "none" },
    )
  if (LOST_ANSWER.has(outcome.reason))
    return fail(
      "device_unavailable",
      `Device ${device}'s answer was lost on the way back (${reason}), so whether that command ran there is unknown.`,
      "Retry the read. Before sending a message to that device again, read the thread (tool.thread_read({ thread }) in an eval cell): an answer lost like this one does not show whether an earlier send arrived.",
      { device, reason, effect: "unknown" },
    )
  // The session ended on that device after it was listed (its terminal closed, its host exited), or its host no longer
  // lists it (`route_unlisted`, relay-spec 0018 section 5: it parked; nothing was dispatched, omo#14233): nothing there
  // runs it, and no update changes that. Same code a control tool answers for a thread with no live owner.
  if (
    outcome.reason === "unknown_session" ||
    outcome.reason === "session_not_found" ||
    outcome.reason === "route_unlisted"
  )
    return fail(
      "not_resumable",
      `The thread is not running on device ${device} (${outcome.reason}).`,
      "Call thread_list (tool.thread_list() in an eval cell) to see the thread's current state, then retry when it runs again.",
      { device, reason: outcome.reason },
    )
  const notReady = engineNotReady(outcome)
  if (notReady !== undefined)
    return fail(
      "device_unavailable",
      `Device ${device} did not take the command now (${notReady}); nothing ran there.`,
      notReady === "daemon_unavailable" ? "Start omo on that device, then retry." : "Retry in a few seconds.",
      { device, reason: outcome.reason, cause: notReady },
    )
  if (outcome.reason === "chain_count_limit") return chainCountLimitFailure(device)
  // #14320: the session there is busy (its turn changed) or cannot be steered now; nothing about that device needs updating.
  if (outcome.reason === "turn_conflict" || outcome.reason === "not_steerable")
    return fail(
      REFUSAL_CODES[outcome.reason].code,
      `Device ${device} refused the steer: ${outcome.reason}.`,
      REFUSAL_CODES[outcome.reason].next,
      { device, reason: outcome.reason },
    )
  if (outcome.reason === "record_too_large")
    return fail(
      "unsupported",
      `The thread on device ${device} is too large to send back in one relay record (record_too_large).`,
      "Read it on that device, or ask that thread for a summary with thread_send (tool.thread_send() in an eval cell).",
      { device, reason },
    )
  const slots = { device, reason }
  if (NO_CREDENTIALS.has(outcome.reason))
    return {
      kind: "error",
      error: refusal("relay.engine_no_credentials", slots, { device, reason, remedy: "provider_sign_in" }),
    }
  if (engineLacksRecord(outcome.reason) || SERVICE_LACKS_RECORD.has(outcome.reason))
    return { kind: "error", error: refusal("relay.engine_outdated", slots, { device, reason, remedy: "update_omo" }) }
  return { kind: "error", error: refusal("relay.engine_refused", slots, { device, reason }) }
}

/**
 * A refused record sent to another device's engine endpoint (`endpointCommand`: an open, a `find_session`). There a
 * `route_unlisted` that survived the fresh endpoint lookup names the endpoint, not a session: the engine the device named
 * went away before the record reached it (its host restarted). Nothing ran, and no omo update helps (omo#14233).
 */
export function endpointOutcomeFailure(
  outcome: Exclude<RemoteCommandOutcome, { readonly kind: "ok" }>,
  device: string,
): Failure {
  if (outcome.kind === "refused" && outcome.reason === "route_unlisted")
    return fail(
      "device_unavailable",
      `Device ${device} no longer lists the engine it named (route_unlisted); nothing was sent there.`,
      "Retry; if it repeats, restart omo on that device.",
      { device, reason: "route_unlisted" },
    )
  return outcomeFailure(outcome, device)
}
