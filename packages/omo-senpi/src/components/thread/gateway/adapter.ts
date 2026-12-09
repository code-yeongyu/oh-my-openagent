/**
 * The narrow seam between the gateway and senpi. Every senpi interaction the store, engine and
 * drain need goes through these two ports, typed against the senpi `feat/tui-control-endpoint`
 * branch contracts (session-control-types.ts, rpc.md `wake` / `release_session`,
 * host-endpoint-liveness.ts, rpc-types.ts). Those shapes are PROVISIONAL until the senpi release
 * that ships them is adopted (both branches were still changing when this was aligned, 2026-09-29);
 * the real implementations are wired then, and nothing else here changes.
 */

export type GatewayEndpointKind = "rpc_host" | "tui"

export type EndpointLiveness = "routable" | "live_unresponsive" | "dead"

export type GatewayEndpointRef = {
  readonly kind: GatewayEndpointKind
  readonly socket: string
  readonly routing_id: string | null
  readonly durable_session_id: string
}

/**
 * `held` (senpi#7014): kept under a hold a peer cannot release; it starts once a person releases that hold. With
 * `engine_turn_cap` (senpi#7138) it is kept behind the engine-turn cap instead: no turn started, and the turn a person's
 * message or a Resume starts answers it.
 */
export type ExternalAdmissionKind =
  "started" | "queued" | "steered" | "turn_conflict" | "held_draft" | "held" | "already_admitted" | "busy"

export type GatewayAdmissionKind = ExternalAdmissionKind | "not_steerable" | "expired" | "sender_not_admitted"

/**
 * `unroutable`: the endpoint names its session only by durable id and its host lists no live session under
 * it, so no wake was sent; the delivery stays queued for the session's next start.
 */
export type GatewayWakeReply = SessionControlDrainResult & { readonly unroutable?: "no_live_session" }

export type ReleaseDropped = { readonly deliveries: readonly string[]; readonly user_messages: readonly string[] }

/** senpi `release_session { sessionId, reason: "takeover", interrupt?, force? }`; any other reason is refused. */
export type ReleaseSessionRequest = {
  readonly reason: "takeover"
  readonly interrupt?: boolean
  readonly force?: boolean
}

export type ReleaseRefusalCode =
  | "turn_active"
  | "session_busy"
  | "attached"
  | "invalid_release_reason"
  | "release_unsupported"
  | "host_draining"
  | "session_closing"
  | "unknown_session"

/**
 * A refusal is senpi's generic RPC failure: `success: false`, the code in `error`, and the details in
 * `errorData` (`dropped` is present when an `interrupt` already took queued work out before the
 * refusal, and those delivery ids must be requeued all the same).
 */
export type ReleaseSessionReply =
  | {
      readonly success: true
      readonly data: {
        readonly released: true
        readonly session_path: string
        readonly attachments: number
        readonly dropped: ReleaseDropped
      }
    }
  | {
      readonly success: false
      readonly error: ReleaseRefusalCode | (string & {})
      readonly errorData?: {
        readonly attachments?: number
        readonly busy?: readonly string[]
        readonly interrupted?: boolean
        readonly dropped?: ReleaseDropped
        readonly detail?: "worker_runtime" | "no_session_file"
        readonly hint?: string
        readonly retry_with?: { readonly interrupt: true }
      }
    }

/** Sender side: reaching another session's endpoint. */
export type GatewayEndpointPort = {
  readonly wake: (endpoint: GatewayEndpointRef, deliveryIds: readonly string[]) => Promise<GatewayWakeReply>
  readonly releaseSession?: (
    endpoint: GatewayEndpointRef,
    request: ReleaseSessionRequest,
  ) => Promise<ReleaseSessionReply>
}

export type RuntimePhase = "idle" | "mid_turn" | "waiting_question" | "compacting"

export type SessionAdmissionGate = {
  readonly can_admit: boolean
  readonly hold_reason?: "draft" | "ime" | "attachment"
  readonly editor_revision: number
  readonly turn_epoch: number
}

/** senpi `SessionControlSender`: who sent a delivery, for the surfaces a human reads. */
export type DeliverySender =
  | { readonly kind: "agent"; readonly session_id: string; readonly name?: string }
  | { readonly kind: "command_line"; readonly user?: string }
  | { readonly kind: "external"; readonly platform: string; readonly author?: string }

export type AdmitExternalMessageInput = {
  readonly delivery_id: string
  readonly text: string
  readonly deliverAs: "steer" | "followUp"
  readonly expected_turn_id?: number
  /** senpi `whenIdle`: `queue` puts a delivery to an idle session in its `deliverAs` queue without starting a turn. */
  readonly whenIdle?: "start" | "queue"
  /** Ignored by a senpi from before delivery senders; the header in `text` still names the sender. */
  readonly sender?: DeliverySender
  readonly display_text?: string
  /** The turn id this follow-up was promised (#15871): it opens its own turn at it, or senpi answers `busy`. */
  readonly start_turn_epoch?: number
}

/**
 * senpi#7138: the engine-turn cap that stopped the turn a delivery would start: `reason` is the `engine-paused` record's
 * reason (`cap-per-resume-window`, `cap-per-message`, `cap-per-minute` today), `count` the count it stopped at.
 */
export type EngineTurnCap = { readonly reason: string; readonly count: number }

const CAP_REASON = /^[a-z0-9][a-z0-9-]{0,63}$/

/**
 * The one reading of an engine-turn cap from outside this process (the extension API's `engine_turn_cap`, the RPC's
 * `engineTurnCap`, a stored row): a reason token and a non-negative integer count, else none. The reason is shown to
 * people and models, so anything but a short lowercase token is refused rather than displayed.
 */
export function engineTurnCapOf(value: unknown): EngineTurnCap | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const { reason, count } = value as { readonly reason?: unknown; readonly count?: unknown }
  if (typeof reason !== "string" || !CAP_REASON.test(reason)) return undefined
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) return undefined
  return { reason, count }
}

/** `engine_turn_cap` is present only on `held` from an engine with senpi#7138, and then `holds` is not. */
export type AdmitExternalMessageResult = {
  readonly kind: ExternalAdmissionKind
  readonly turn_epoch: number
  readonly engine_turn_cap?: EngineTurnCap
}

/**
 * Receiver side: the target session's own runtime, called from its drain. All four calls are
 * synchronous and microsecond-scale in senpi (`pi.session.*`); `admitExternalMessage` may throw
 * once a `release_session` closed admission, which the drain treats as "not admitted here".
 */
export type SessionRuntimePort = {
  readonly phase: () => RuntimePhase
  readonly admissionGate: () => SessionAdmissionGate
  readonly admitExternalMessage: (input: AdmitExternalMessageInput) => AdmitExternalMessageResult
  readonly listAdmittedDeliveries: () => { readonly pending: readonly string[]; readonly emitted: readonly string[] }
  /** Turn ids up to `epoch` are promised to queued follow-ups (#15871); absent on a senpi without reserved turns. */
  readonly reserveTurnsThrough?: (epoch: number) => void
  /** The session issued turn ids up to `epoch` before this engine started; absent on a senpi without reserved turns. */
  readonly restoreTurnEpoch?: (epoch: number) => void
}

/** senpi's `SessionControlWakeReason` plus the drain-internal `start` (first pass after registration). */
export type WakeReason =
  "idle" | "submission" | "draft_cleared" | "command" | "inbox" | "emitted" | "continue" | "start"

export type DrainWakeEvent = {
  readonly reason: WakeReason
  readonly delivery_ids?: readonly string[]
}

export type SessionControlDrainResult = {
  readonly admitted?: readonly { readonly delivery_id: string; readonly kind: ExternalAdmissionKind }[]
}

export type RegisterControlEndpointOptions = {
  readonly inboxDir: string
  readonly drain: (event: {
    readonly type: "session_control_wake"
    readonly reason: Exclude<WakeReason, "start">
    readonly reasons: readonly Exclude<WakeReason, "start">[]
    readonly delivery_ids?: readonly string[]
  }) => SessionControlDrainResult | undefined | Promise<SessionControlDrainResult | undefined>
  readonly isSessionReferenced?: () => boolean | Promise<boolean>
}

/** `pi.session.registerControlEndpoint` resolves this union; only `registered` exposes the session. */
export type SessionControlRegistration =
  | { readonly status: "registered"; readonly socket: string; readonly dispose: () => Promise<void> }
  | { readonly status: "unsupported"; readonly reason: "unsupported_platform" | "unsupported_mode" }
  | { readonly status: "failed"; readonly reason: string }

export type SessionControlRegistrar = (options: RegisterControlEndpointOptions) => Promise<SessionControlRegistration>

/**
 * The drain reports two omo-only outcomes senpi's `ExternalAdmissionKind` has no member for:
 * `not_steerable` and `expired` are REFUSALS decided by the gateway before the runtime was asked,
 * so nothing was admitted. They are left out of senpi's `admitted` list (which names what this
 * runtime took); the refusal is on the row, where the sender reads its outcome.
 */
export function toSessionControlDrainResult(result: {
  readonly admitted: readonly { readonly delivery_id: string; readonly kind: GatewayAdmissionKind }[]
}): SessionControlDrainResult {
  const admitted: { delivery_id: string; kind: ExternalAdmissionKind }[] = []
  for (const entry of result.admitted) {
    if (entry.kind === "not_steerable" || entry.kind === "expired" || entry.kind === "sender_not_admitted") continue
    admitted.push({ delivery_id: entry.delivery_id, kind: entry.kind })
  }
  return { admitted }
}
