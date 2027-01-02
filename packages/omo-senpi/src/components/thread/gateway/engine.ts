import { dispatchCall } from "../../call-budget/call-deadline"
import { createHash, randomUUID } from "node:crypto"

import { resolveTarget, type ThreadAddressEntry } from "../addressing"
import { pairLoopGuardNextAction, threadToolFailure, type ThreadErrorCode, type ThreadToolFailure } from "../errors"
import type { EndpointLiveness, GatewayEndpointPort, GatewayEndpointRef } from "./adapter"
import { DEFAULT_THREAD_DELIVERY } from "../contracts/fields"
import { TARGET_MAX_BYTES } from "./constants"
import { decideDelivery } from "./decision"
import { senderFacts } from "./envelope"
import { resultFromRow } from "./result"
import { resolveProvenance } from "./provenance-resolver"
import type { GatewayStore } from "./store"
import type { DeliveryAuthority, GatewayDeliveryMode, GatewayDeliveryResult, GatewaySender, Provenance } from "./types"

export type GatewayTarget = {
  readonly durable_id: string
  readonly endpoint: GatewayEndpointRef | null
  readonly liveness: EndpointLiveness
  /** Set when the target's endpoint answered but its dial was refused for the host's identity. */
  readonly refusal?: "host_identity_unproven"
}

export type GatewayResolution =
  | { readonly kind: "ok"; readonly target: GatewayTarget }
  | { readonly kind: "error"; readonly error: ThreadToolFailure }

export type GatewayResolve = (address: string, options: { readonly all_scope?: boolean }) => Promise<GatewayResolution>

export type GatewayAddressEntry = ThreadAddressEntry & {
  readonly endpoint: GatewayEndpointRef | null
  readonly liveness: EndpointLiveness
  readonly refusal?: "host_identity_unproven"
}

export type GatewayDeliverRequest = {
  readonly sender: GatewaySender
  readonly target: string
  readonly text: string
  readonly mode?: GatewayDeliveryMode
  readonly expected_turn_id?: number
  readonly all_scope?: boolean
  readonly idempotency_key?: string
  /** Replaces the sender's earlier undelivered delivery to this target under the same key (#14428). */
  readonly collapse_key?: string
  readonly root_id?: string
  /** The highest chain hop an input of the caller's current run arrived with from another device (K8): the row continues it. */
  readonly inbound_hop?: number
  /** Set only by thread_create's first prompt to the thread it made (#14045). */
  readonly authority?: DeliveryAuthority
  /** Set only by a sub-session notice (#15221 row 25). */
  readonly notice?: string
}

export type GatewayEngine = {
  readonly deliver: (request: GatewayDeliverRequest) => Promise<GatewayDeliveryResult>
}

export type GatewayEngineOptions = {
  /** Sender-owned context, kept outside every delivery/tool request. */
  readonly makeDeliveryId?: () => string
  readonly senderProvenance?: () => Promise<Provenance>
  readonly store: Pick<
    GatewayStore,
    "now" | "enqueue" | "completeReceipt" | "deliveryView" | "abandonReceipt" | "receiptOutcome"
  >
  readonly endpoints: GatewayEndpointPort
  readonly resolve: GatewayResolve
  readonly now?: () => number
}

export function resolveFromEntries(
  entries: () => readonly GatewayAddressEntry[] | Promise<readonly GatewayAddressEntry[]>,
  callerWorkspaceRoot: () => string,
): GatewayResolve {
  return async (address, options) => {
    const known = await entries()
    const resolved = resolveTarget(known, address, {
      all_scope: options.all_scope,
      callerWorkspaceRoot: callerWorkspaceRoot(),
    })
    if (resolved.kind !== "ok") {
      const details = resolved.candidates === undefined ? undefined : { candidates: resolved.candidates }
      return { kind: "error", error: threadToolFailure(resolved.code, resolved.message, resolved.next_action, details) }
    }
    const entry = resolved.entry as GatewayAddressEntry
    return {
      kind: "ok",
      target: {
        durable_id: entry.thread_id,
        endpoint: entry.endpoint,
        liveness: entry.liveness,
        ...(entry.refusal === undefined ? {} : { refusal: entry.refusal }),
      },
    }
  }
}

const NEXT_ACTION: Partial<Record<ThreadErrorCode, string>> = {
  loop_detected: "A session cannot message itself through the gateway; address another thread.",
  overloaded: "Wait before sending to this session again.",
  queue_full:
    "Read details.reason: the target is not taking its queue. A steer has its own reserve; send repeats with one collapse_key so each replaces the last.",
  idempotency_conflict: "Retry with a new idempotency_key.",
  idempotency_in_progress: "Wait for the earlier call to settle, then retry.",
  idempotency_uncertain: "Read the target transcript before deciding whether to send again; the gateway never resends.",
  invalid_arguments: "Fix the arguments and send again.",
}

const QUEUE_FULL_NOT_RUNNING =
  "The target is not running, so nothing takes its queue until it resumes. Resume it, or send again after details.frees_at, when its oldest queued message expires and frees a slot."

function fail(
  code: ThreadErrorCode,
  message: string,
  details?: Readonly<Record<string, unknown>>,
): GatewayDeliveryResult {
  return {
    kind: "error",
    error: threadToolFailure(
      code,
      message,
      code === "pair_loop_guard"
        ? pairLoopGuardNextAction(Number(details?.["retry_after_ms"]))
        : code === "queue_full" && details?.["target_running"] === false
          ? QUEUE_FULL_NOT_RUNNING
          : (NEXT_ACTION[code] ??
            "Call thread_list (tool.thread_list() in an eval cell) and retry after checking the target."),
      details,
    ),
  }
}

function argsHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}

/**
 * The arguments a delivery receipt is keyed by: a retry with the same ones replays, different ones conflict. The hash
 * keeps the `binding: null` every send carried before the binding removal (#14312), so a receipt written by an older
 * build still replays its unchanged retry instead of answering idempotency_conflict (#14623 review M1).
 */
function deliveryArgsHash(fields: {
  readonly target: string
  readonly text: string
  readonly mode: GatewayDeliveryMode
  readonly expected_turn_id: number | null
  readonly collapse_key?: string
}): string {
  return argsHash({
    target: fields.target,
    text: fields.text,
    mode: fields.mode,
    expected_turn_id: fields.expected_turn_id,
    binding: null,
    ...(fields.collapse_key === undefined ? {} : { collapse_key: fields.collapse_key }),
  })
}

/**
 * Sender half of a delivery: resolve, one `BEGIN IMMEDIATE` transaction that writes the row, its
 * receipt, causal edge, budgets and the target's inbox marker, then a best-effort `wake` of a
 * routable endpoint. The result is read back from the target's row, which only the target's own
 * drain moves out of `queued`; an unreachable target answers `queued_offline`.
 */
export function createGatewayEngine(options: GatewayEngineOptions): GatewayEngine {
  const store = options.store
  const now = options.now ?? store.now

  async function deliver(request: GatewayDeliverRequest): Promise<GatewayDeliveryResult> {
    const mode = request.mode ?? DEFAULT_THREAD_DELIVERY
    if (mode === "steer" && request.expected_turn_id === undefined)
      return fail("invalid_arguments", "A steer needs expected_turn_id (the target's current turn_epoch).")
    const bytes = Buffer.byteLength(request.text)
    if (bytes > TARGET_MAX_BYTES)
      return fail("message_too_large", `The message is ${bytes} bytes, above the ${TARGET_MAX_BYTES}-byte limit.`)
    const resolved = await options.resolve(request.target, { all_scope: request.all_scope })
    if (resolved.kind === "error") return resolved
    const target = resolved.target
    const endpoint = target.liveness === "routable" ? target.endpoint : null
    if (
      endpoint === null &&
      decideDelivery("offline", mode, request.expected_turn_id ?? null, null).kind === "refuse"
    ) {
      return fail("turn_conflict", "The target has no live turn to steer.", { thread: target.durable_id })
    }
    const facts = senderFacts(
      request.sender,
      await (options.senderProvenance?.() ?? resolveProvenance({ cwd: process.cwd() })),
    )
    const deliveryId = (options.makeDeliveryId ?? randomUUID)()
    const idempotencyKey = request.idempotency_key ?? `auto:${deliveryId}`
    const outcome = await dispatchCall(() =>
      store.enqueue({
        provenance: facts.provenance,
        now: now(),
        delivery_id: deliveryId,
        target_durable_id: target.durable_id,
        sender_principal: facts.principal,
        rate_principal: facts.rate_principal,
        sender_node: facts.node,
        sender_turn: facts.turn,
        cause_delivery_id: facts.cause,
        ...(request.inbound_hop === undefined ? {} : { inbound_hop: request.inbound_hop }),
        ...(request.authority === undefined ? {} : { authority: request.authority }),
        ...(request.notice === undefined ? {} : { notice: request.notice }),
        claimed_root_id: request.root_id ?? null,
        origin: facts.origin(deliveryId),
        actor: facts.actor,
        body: request.text,
        mode,
        expected_turn_id: request.expected_turn_id ?? null,
        binding: null,
        receipt: {
          idempotency_key: idempotencyKey,
          args_hash: deliveryArgsHash({
            target: target.durable_id,
            text: request.text,
            mode,
            expected_turn_id: request.expected_turn_id ?? null,
            ...(request.collapse_key === undefined ? {} : { collapse_key: request.collapse_key }),
          }),
        },
        endpoint_kind: endpoint?.kind ?? null,
        ...(request.collapse_key === undefined ? {} : { collapse_key: request.collapse_key }),
      }),
    )
    if (outcome.kind === "busy")
      return fail("overloaded", "The gateway store is locked by a suspended writer; nothing was sent.", {
        budget: "store_lock",
      })
    if (outcome.kind === "refused") return fail(outcome.code, outcome.message, outcome.details)
    if (outcome.kind === "replay") {
      const replayed = outcome.result as GatewayDeliveryResult
      if (replayed.kind !== "ok") return replayed
      return {
        ...replayed,
        deduplicated: true,
        outcome: await store.receiptOutcome({
          now: now(),
          principal: facts.principal,
          delivery_id: replayed.delivery_id,
          target_durable_id: replayed.thread_id,
        }),
      }
    }
    const settle = async (result: GatewayDeliveryResult): Promise<GatewayDeliveryResult> => {
      await store.completeReceipt({ now: now(), principal: facts.principal, idempotency_key: idempotencyKey, result })
      return result
    }
    if (outcome.kind === "collapsed") {
      const absorbed = resultFromRow(outcome.row, outcome.queue_position, endpoint?.kind ?? null, true, false)
      return await settle(absorbed.kind === "ok" ? { ...absorbed, collapsed: true } : absorbed)
    }
    try {
      if (endpoint === null) {
        const offline = resultFromRow(outcome.row, outcome.queue_position, null, false, true)
        return await settle(target.refusal === undefined ? offline : waitingOnHostIdentity(offline))
      }
      let reply: Awaited<ReturnType<GatewayEndpointPort["wake"]>> | undefined
      try {
        reply = await options.endpoints.wake(endpoint, [deliveryId])
      } catch {
        reply = undefined
      }
      const view = await store.deliveryView(deliveryId)
      if (view === null) throw new Error(`delivery ${deliveryId} vanished after commit`)
      // A live drain pass that finds a queued row always reports one (admitted, refused or held), so a
      // reply naming nothing while this row is still queued means no drain ran: the session has no
      // registered control endpoint, and nothing starts it before the session's next run (#12486).
      // Conversely, a row that has already left `queued` (e.g. `admitting`) was claimed by a live drain
      // even if the wake RPC timed out before replying (#17644).
      const drained =
        view.row.state !== "queued" ||
        (reply !== undefined && reply.unroutable === undefined && (reply.admitted ?? []).length > 0)
      return await settle(resultFromRow(view.row, view.queue_position, endpoint.kind, false, !drained))
    } catch (error) {
      await store
        .abandonReceipt({
          now: now(),
          principal: facts.principal,
          idempotency_key: idempotencyKey,
          error_note: error instanceof Error ? error.message : String(error),
        })
        .catch(() => false)
      throw error
    }
  }

  return { deliver }
}

/**
 * A target whose endpoint answered but was refused for its host's identity is not offline: a live host holds the session
 * and its own drain takes the row from the store, while this process never wakes or dials it.
 */
function waitingOnHostIdentity(result: GatewayDeliveryResult): GatewayDeliveryResult {
  if (result.kind !== "ok" || result.delivery.kind !== "queued_offline") return result
  return {
    ...result,
    delivery: {
      kind: "follow_up",
      queue_position: result.delivery.queue_position,
      waiting_on: { kind: "host_identity_unproven" },
    },
  }
}
