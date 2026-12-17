import type { ThreadErrorCode, ThreadToolFailure } from "../errors"
import type { EngineTurnCap } from "./adapter"

export type GatewayDeliveryMode = "auto" | "steer" | "follow_up"

export type DeliveryState = "queued" | "admitting" | "admitted" | "applied" | "refused" | "uncertain"

/** Application evidence, separate from the historical admission lane of a retained receipt. */
export type ReceiptRefusalReason = "expired" | "not_steerable" | "turn_conflict" | "target_closed" | "target_retired"

export type ReceiptOutcome =
  | { readonly kind: "pending" | "admitted" | "applied" | "outcome_unavailable" }
  | { readonly kind: "refused"; readonly reason: ReceiptRefusalReason }

export type RefusalNotice = {
  readonly row_id: string
  readonly delivery_id: string
  readonly device: string
  readonly session: string
  readonly target_durable_id: string
  readonly reason: ReceiptRefusalReason
}

/**
 * The lane a delivery took at its receiver: `start` began a turn on an idle session (through the engine's followUp lane),
 * `steer` joined the running turn, `follow_up` waits behind a turn or a hold.
 */
export type EffectiveLane = "start" | "steer" | "follow_up"

export type RefusalReason =
  | "not_steerable"
  | "turn_conflict"
  | "expired"
  | "sender_not_admitted"
  /** The target was closed on request after the row was queued, before it took the message (#14273). */
  | "target_closed"
  /** The target is retired (`retired.ts`): closed on request, or its seat taken over; it takes no message. */
  | "target_retired"
  /** A newer delivery from the same sender under the same collapse key replaced it before the target took it (#14428). */
  | "superseded"
  /** Dropped or re-queued on another session by the SDK's backlog call before the target took it (#15187). */
  | "cancelled"
  | "moved"
  /** Its sender withdrew the follow-up before its turn started (`thread_retract`, #15871). */
  | "retracted"

export type ProcessIdentity = {
  readonly pid: number
  readonly process_start_time: string | null
  readonly instance_id: string
  /** The senpi host generation the claiming runtime runs in (`pi.sessionContext.host_instance`); null in a terminal. */
  readonly runtime_instance: string | null
}

export type ExternalOrigin = {
  readonly platform: string
  readonly account_id: string
  readonly chat_id: string
  readonly thread_id: string
  readonly message_id: string
}

export type EnvelopeOrigin = { readonly session: string } | { readonly external: ExternalOrigin }

export type Provenance = {
  readonly workspace: string
  readonly project: string
  readonly lane?: string
  readonly session?: string
  /**
   * The account device the delivery left from, stamped on every send on both transports by the one device reader
   * (`stampThisDevice`, remote/this-device.ts). A local wait names it as the device the receiver waits on (#13014).
   */
  readonly device?: string
  /** Why `device` is absent: a delivery never omits its sender device silently (#13004). */
  readonly device_absent?: DeviceAbsentReason
}

/** No device service is set up here, it did not answer, or it answered without a device id. */
export type DeviceAbsentReason = "no_device_service" | "device_service_unavailable" | "no_device_id"

/**
 * `creator`: the first prompt of a thread_create, sent by the session that created the target (#14045). The target
 * receives it as its own first user message, with the creator's authority, instead of a relayed peer message.
 */
export type DeliveryAuthority = "creator"

export type DeliveryEnvelope = {
  readonly provenance: Provenance
  readonly origin: EnvelopeOrigin
  readonly actor: string
  readonly via: readonly string[]
  readonly root_id: string
  readonly hop: number
  readonly delivery_id: string
  readonly authority?: DeliveryAuthority
  /** A sub-session notice (#15221 row 25): the delivery id of the outside send it reports, rendered as `notice=` in the header. */
  readonly notice?: string
}

/** JSON written before provenance was recorded remains readable, never attributed to the receiver. */
export type StoredDeliveryEnvelope = Omit<DeliveryEnvelope, "provenance"> & { readonly provenance?: Provenance }

export type DeliveryRow = {
  readonly delivery_id: string
  readonly target_durable_id: string
  readonly seq: number
  readonly sender: string
  readonly sender_turn: string | null
  readonly envelope: StoredDeliveryEnvelope
  readonly body: string
  readonly bytes: number
  readonly mode_requested: GatewayDeliveryMode
  readonly mode_effective: EffectiveLane | null
  readonly expected_turn_id: number | null
  readonly state: DeliveryState
  readonly reason: string | null
  readonly admitted_by: ProcessIdentity | null
  readonly claimed_at: number | null
  readonly attempt: number
  readonly admission_kind: string | null
  /** What the receiver was parked on when it queued the delivery (#13014); null when it was not. */
  readonly wait_kind: "approval" | null
  /**
   * The engine-turn cap an admitted `held` row is kept behind (senpi#7138); null on every other row. Stored in the row's
   * `reason` column, which only a refused row otherwise uses, so no schema step is needed and older binaries ignore it.
   */
  readonly engine_turn_cap?: EngineTurnCap | null
  readonly turn_epoch: number | null
  /** The turn id a follow-up was promised at enqueue (#15871); null on every other row. */
  readonly reserved_turn_epoch?: number | null
  readonly root_id: string
  readonly hop: number
  readonly created_at: number
  readonly updated_at: number
  readonly expires_at: number
  /** The engine ledger key of a delivery taken in from another device (`device:<attested device>/<sender's id>`); null on every other row. */
  readonly ledger_id?: string | null
  /** The sender's rendered text and display text of such a delivery, handed to the engine unrendered; null on every other row. */
  readonly verbatim_text?: string | null
  readonly verbatim_display_text?: string | null
  /** The sender's collapse key (#14428); null on a row sent without one. */
  readonly collapse_key?: string | null
}

/** A delivery record another device's service attested, as the sender's relay leg writes it (`remote/relay-transport.ts`). */
export type IntakeRecord = {
  readonly sessionId: string
  readonly deliveryId: string
  readonly text: string
  readonly displayText: string
  readonly sender: { readonly kind: string; readonly session_id?: string; readonly name?: string }
  readonly deliverAs: "followUp" | "steer"
  readonly chainCount: number
}

/**
 * Takes a record in for a session on this device that is not running (#13037). `attested_device` comes from the receiving
 * device service, never from the record; `target_session_kind` and `chain_count_limit` are this device's facts.
 */
export type IntakeRequest = {
  readonly now: number
  readonly attested_device: string
  readonly record: IntakeRecord
  readonly provenance: Pick<Provenance, "workspace" | "project" | "lane" | "session">
  readonly target_session_kind: "interactive" | "worker" | "child"
  /** The machine's chain limit setting; absent when the user set none. */
  readonly chain_count_limit?: number
}

export type IntakeOutcome =
  | {
      readonly kind: "queued"
      /** The sender's own delivery id. */
      readonly delivery_id: string
      readonly row_id: string
      readonly ledger_id: string
      readonly queue_position: number
      readonly deduplicated: boolean
    }
  | StoreRefusal
  | { readonly kind: "busy" }

/**
 * Who is sending. Every kind maps to one receipt/budget principal and one causal-graph node:
 * a session is `session:<durable id>`, the CLI is `cli:<uid>`, a person is `person:<uid>`.
 * `turn_id` and `cause_delivery_id` come from the sender's runtime context, never from a model.
 */
export type GatewaySender =
  | {
      readonly kind: "session"
      readonly durable_id: string
      readonly name?: string
      readonly turn_id?: string
      readonly cause_delivery_id?: string
    }
  | { readonly kind: "cli"; readonly uid: number | string; readonly user: string }
  /** The person at a terminal sending their own input to a session on another device (`omo remote send`): a prompt, never a delivery with an envelope. */
  | { readonly kind: "person"; readonly uid: number | string; readonly user: string }

/** Every gateway sender kind is first party (a person, a script or a session); a connector or a service names its own. */
export const senderClass = (sender: GatewaySender): "first_party" => {
  switch (sender.kind) {
    case "session":
    case "cli":
    case "person":
      return "first_party"
  }
}

export type EnqueueRequest = {
  readonly provenance: Provenance
  readonly now: number
  readonly delivery_id: string
  readonly target_durable_id: string
  readonly sender_principal: string
  /** The pair rate bucket's sender key; `sender_principal` when absent. */
  readonly rate_principal?: string
  readonly sender_node: string
  readonly sender_turn: string | null
  readonly cause_delivery_id: string | null
  /** The highest hop an input of the sender's run arrived with from another device (no row here); the chain continues from it (K8). */
  readonly inbound_hop?: number
  readonly authority?: DeliveryAuthority
  readonly notice?: string
  readonly claimed_root_id: string | null
  readonly origin: EnvelopeOrigin
  readonly actor: string
  readonly body: string
  readonly mode: GatewayDeliveryMode
  readonly expected_turn_id: number | null
  /**
   * Always null: no send carries a binding since #14312. Kept on the wire because a store worker of an older build reads it
   * on every enqueue, and a session still running schema 14 keeps that worker across an upgrade (#14382).
   */
  readonly binding: null
  readonly receipt: { readonly idempotency_key: string; readonly args_hash: string }
  readonly endpoint_kind: "rpc_host" | "tui" | null
  /** Replaces the sender's earlier undelivered delivery to this target under the same key (#14428). */
  readonly collapse_key?: string
}

export type StoreRefusal = {
  readonly kind: "refused"
  readonly code: ThreadErrorCode
  readonly message: string
  readonly details?: Readonly<Record<string, unknown>>
}

export type EnqueueOutcome =
  | { readonly kind: "inserted"; readonly row: DeliveryRow; readonly queue_position: number }
  /** The sender's earlier delivery under the same collapse key, already in the session's runtime, absorbed this one. */
  | { readonly kind: "collapsed"; readonly row: DeliveryRow; readonly queue_position: number }
  | { readonly kind: "replay"; readonly result: unknown }
  | StoreRefusal
  | { readonly kind: "busy" }

export type AdmissionLedger = {
  readonly pending: readonly string[]
  readonly emitted: readonly string[]
}

export type ReconcileRequest = {
  readonly now: number
  readonly target_durable_id: string
  /** The runtime reconciling its own claims; null for a caller that runs none for the target (it holds no claim). */
  readonly self: ProcessIdentity | null
  readonly ledger: AdmissionLedger
  readonly session_path: string | null
  /** The session's current turn id, recorded as issued so no reservation names it (#15871). */
  readonly turn_epoch?: number
}

export type ReconcileOutcome = {
  readonly queued: readonly DeliveryRow[]
  /** The highest turn id the session reported issuing, and the highest one reserved for its open follow-ups (#15871). */
  readonly turn_epoch_issued: number
  readonly reserved_through: number
  readonly transitions: readonly {
    readonly delivery_id: string
    readonly from: DeliveryState
    readonly to: DeliveryState
  }[]
  readonly dual_runtime: readonly string[]
}

export type ClaimRequest = {
  readonly now: number
  readonly delivery_id: string
  /** A registered drain must still own this endpoint when the store takes the claim. */
  readonly incarnation?: string
  readonly self: ProcessIdentity
  readonly lane: EffectiveLane
}

export type ClaimOutcome =
  | { readonly kind: "claimed"; readonly row: DeliveryRow }
  | { readonly kind: "lost"; readonly state: DeliveryState | null; readonly reason?: "opening" }

export type OutcomeRecord =
  | {
      readonly kind: "admitted"
      readonly admission_kind: string
      readonly turn_epoch: number
      readonly wait_kind?: "approval"
      readonly engine_turn_cap?: EngineTurnCap
      /** The lane the admission actually took, when it differs from the one claimed (decided again at admission). */
      readonly mode_effective?: EffectiveLane
    }
  | {
      readonly kind: "applied"
      readonly admission_kind: string
      readonly turn_epoch: number
      readonly wait_kind?: "approval"
      readonly engine_turn_cap?: EngineTurnCap
      readonly mode_effective?: EffectiveLane
    }
  | { readonly kind: "requeue" }
  | { readonly kind: "refused"; readonly reason: RefusalReason }

export type RecordOutcomeRequest = {
  readonly now: number
  readonly delivery_id: string
  readonly self: ProcessIdentity
  readonly outcome: OutcomeRecord
}

export type GatewayDeliveryDelivery =
  | { readonly kind: "new_turn" | "steer"; readonly turn_id: string }
  | {
      readonly kind: "follow_up"
      readonly queue_position: number
      readonly waiting_on?: DeliveryWait
      /** A follow-up's own turn id, promised at enqueue (#15871). */
      readonly turn_id?: string
    }
  /** `reason: wake_unavailable`: the same-device switch is on and the target was asked to wake, but no carrier runs (#13037). */
  | {
      readonly kind: "queued_offline"
      readonly queue_position: number
      readonly reason?: "wake_unavailable"
      readonly next_action?: { readonly resume: "reopen"; readonly tool: "thread_create"; readonly thread: string }
      /** A follow-up's own turn id, promised at enqueue (#15871). */
      readonly turn_id?: string
    }

/**
 * What the receiver is parked on while the delivery waits (omo#13037 5.1): an approval (a tool permission or question) a
 * human must answer on that device, a hold on the session, the wake of a session no engine runs, or the engine-turn cap
 * that stopped the turn it would start (senpi#7138: `reason` and `count` name the cap; a person's message or a Resume
 * lifts it). `device` is the account device it waits on; absent when this install has no device identity (#13014).
 */
export type DeliveryWait =
  | {
      readonly kind: "approval" | "hold" | "wake" | "host_identity_unproven"
      readonly device?: string
      /** On a `hold`: how the message can move, the guarded resume of an interrupted run (contract row 30). */
      readonly next_action?: string
    }
  | ({ readonly kind: "engine_turn_cap"; readonly device?: string; readonly next_action?: string } & EngineTurnCap)

export type GatewayDeliverySuccess = {
  readonly kind: "ok"
  readonly thread_id: string
  readonly delivery_id: string
  readonly message_seq: number
  readonly delivery: GatewayDeliveryDelivery
  readonly outcome?: ReceiptOutcome
  readonly effective_mode: GatewayDeliveryMode | EffectiveLane
  readonly endpoint_kind: "rpc_host" | "tui" | null
  readonly deduplicated: boolean
  /** A collapse-key repeat the target already held an earlier message for: this send's text was not delivered (#14428). */
  readonly collapsed?: true
}

export type GatewayDeliveryResult =
  GatewayDeliverySuccess | { readonly kind: "error"; readonly error: ThreadToolFailure }

export type GatewayStoreEvent =
  | {
      readonly kind: "extension_error"
      readonly extension: string
      readonly phase: "stale_transaction" | "after_commit" | "after_rollback" | "async"
      readonly error: string
    }
  | { readonly kind: "busy"; readonly op: string }
  | { readonly kind: "lock_wait_exceeded"; readonly op: string; readonly waited_ms: number }
  | { readonly kind: "completions_emitted"; readonly session_durable_id: string; readonly cursors: readonly number[] }
  | { readonly kind: "paused"; readonly hook: string }
  | { readonly kind: "barrier"; readonly op: string }
  | { readonly kind: "legacy_mailbox_invalid"; readonly directory: string; readonly error: string }
  | {
      readonly kind: "legacy_mailbox_skipped"
      readonly directory: string
      readonly items: readonly LegacyMailboxSkip[]
    }
  /** The worker closed the database after a failed open (a migration that rolled back); it exits next. */
  | { readonly kind: "store_closed" }

/** A legacy mailbox item that can never be delivered (its target is not a durable session id); it is reported, not imported. */
export type LegacyMailboxSkip = {
  readonly message_seq: number
  readonly target: string
  readonly reason: "invalid_target"
}

export type GatewayTestHookAction = "pause" | "sigkill" | "throw"

export type GatewayStoreTestHooks = {
  readonly beforeDbCommit?: GatewayTestHookAction
  readonly afterDbCommit?: GatewayTestHookAction
  readonly announceBarrier?: boolean
}

export type GatewayStoreConfig = {
  readonly agent_dir: string
  readonly busy_timeout_ms: number
  /** Total lock wait of one operation before it fails (`GATEWAY_LOCK_WAIT_MAX_MS`). */
  readonly lock_wait_max_ms: number
  readonly instance_id: string
  readonly runtime_instance: string | null
  readonly legacy_mailbox_directories: readonly string[]
  readonly test_hooks: GatewayStoreTestHooks
}

export type GatewayStoreStats = {
  readonly writes: number
  readonly marker_unlinks: number
  readonly transactions: number
}
