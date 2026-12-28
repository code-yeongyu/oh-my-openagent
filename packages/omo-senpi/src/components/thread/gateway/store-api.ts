import type { ExtensionFacade } from "./store-extension-facade"
import type { RemoteReceipt, ReconcileRemoteReceiptRequest, ToolReceiptBegin } from "./store-tool-receipts"
import type { TargetBacklog } from "./backlog"
import type { BacklogTransferOutcome, BacklogTransferRequest } from "./store-backlog-transfer"
import type { ReceiptOutcomeRequest } from "./store-ops"
import type { IntakeMarkStore, SessionWaitStore } from "./session-wait-types"
import type { WokenSessionStore } from "./woken-types"
import type {
  ClearEndpointRequest,
  PublishedSession,
  RegisterIncarnationRequest,
  SessionOwner,
} from "./store-ownership"
import type {
  ClaimOutcome,
  ClaimRequest,
  DeliveryRow,
  EnqueueOutcome,
  EnqueueRequest,
  GatewayStoreEvent,
  GatewayStoreStats,
  IntakeOutcome,
  IntakeRequest,
  ProcessIdentity,
  ReconcileOutcome,
  ReconcileRequest,
  RecordOutcomeRequest,
  RefusalReason,
  ReceiptOutcome,
  RefusalNotice,
} from "./types"

/** The gateway store facade's API (`createGatewayStore` in `store.ts`). */
export type DeliveryView = { readonly row: DeliveryRow; readonly queue_position: number }

export type ReceiptScope = { readonly principal: string; readonly operation: string; readonly idempotency_key: string }

export type GatewayStore = ExtensionFacade & {
  /** The store's busy timeout: the delay before a caller re-arms an operation that failed with a lock-wait error. */
  readonly busyTimeoutMs: number
  /** The clock this store's rows are stamped and expired against; drains, engines and relays built on the store default to it. */
  readonly now: () => number
  readonly identity: () => Promise<ProcessIdentity>
  readonly enqueue: (request: EnqueueRequest) => Promise<EnqueueOutcome>
  /** A record another device's service attested, for a session here that is not running (#13037); nothing calls it in production yet. */
  readonly intake: (request: IntakeRequest) => Promise<IntakeOutcome>
  /** The record of woken sessions (#13037 A3.1); nothing calls it in production yet. */
  readonly woken: WokenSessionStore
  /** A session's held or waiting state, read by the carrier, the sweep and the row answers (#13037 A2.6, A3.2.8). */
  readonly sessionWait: SessionWaitStore
  /** The newest queued command per (sender device, session), for the device service's hand-over mark (#13037). */
  readonly intakeMarks: IntakeMarkStore
  readonly reconcile: (request: ReconcileRequest) => Promise<ReconcileOutcome>
  readonly claim: (request: ClaimRequest) => Promise<ClaimOutcome>
  readonly recordOutcome: (request: RecordOutcomeRequest) => Promise<ClaimOutcome>
  /** A live receiver holds a queued follow-up in order (#15871): it does not expire, and a question wait is named. */
  readonly holdQueued: (request: {
    readonly now: number
    readonly delivery_id: string
    readonly wait_kind: "approval" | null
  }) => Promise<boolean>
  /** The engine refused a follow-up's promised id as taken: record the issued id and promise the next free one. */
  readonly rereserveTurn: (request: {
    readonly delivery_id: string
    readonly target_durable_id: string
    readonly issued: number
  }) => Promise<number>
  readonly refuseQueued: (request: {
    readonly now: number
    readonly delivery_id: string
    readonly reason: RefusalReason
  }) => Promise<boolean>
  /** A delivery its session took in and handed back unread at a graceful close (omo#14313); never an applied row. */
  readonly refuseReturned: (request: {
    readonly now: number
    readonly delivery_id: string
    readonly reason: RefusalReason
  }) => Promise<boolean>
  readonly completeReceipt: (request: {
    readonly now: number
    readonly principal: string
    readonly idempotency_key: string
    readonly result: unknown
  }) => Promise<boolean>
  readonly abandonReceipt: (request: {
    readonly now: number
    readonly principal: string
    readonly idempotency_key: string
    readonly error_note: string
  }) => Promise<boolean>
  readonly deliveryView: (deliveryId: string) => Promise<DeliveryView | null>
  readonly receiptOutcome: (request: ReceiptOutcomeRequest) => Promise<ReceiptOutcome>
  /** `receiptOutcome` for several deliveries of one session, its transcript read once. */
  readonly receiptOutcomes: (requests: readonly ReceiptOutcomeRequest[]) => Promise<readonly ReceiptOutcome[]>
  readonly refusalNotices: (now: number) => Promise<readonly RefusalNotice[]>
  readonly claimRefusalNotice: (request: {
    readonly now: number
    readonly notice: RefusalNotice
    readonly suppress?: boolean
  }) => Promise<boolean>
  readonly remoteReceipt: (request: {
    readonly now: number
    readonly principal: string
    readonly delivery_id: string
  }) => Promise<RemoteReceipt | null>
  readonly reconcileRemoteReceipt: (request: ReconcileRemoteReceiptRequest) => Promise<ReceiptOutcome>
  readonly list: (filter?: {
    readonly target_durable_id?: string
    readonly root_id?: string
    readonly states?: readonly DeliveryRow["state"][]
  }) => Promise<readonly DeliveryRow[]>
  readonly isReferenced: (durableId: string) => Promise<boolean>
  /** Whether any delivery is claimed, and the targets holding a claim past its TTL (#14558), at most a batch. */
  readonly openClaims: () => Promise<{ readonly open: boolean; readonly expired_targets: readonly string[] }>
  /** Each session's undelivered deliveries (#14428), keyed by durable id; a session holding none is absent. */
  readonly backlogs: (durableIds: readonly string[]) => Promise<Readonly<Record<string, TargetBacklog>>>
  /** Cancels or moves one session's queued deliveries in one transaction, keyed by the request (#15187). */
  readonly transferBacklog: (request: BacklogTransferRequest) => Promise<BacklogTransferOutcome>
  readonly journalMode: () => Promise<string>
  readonly stats: () => Promise<GatewayStoreStats>
  readonly legacyMigrated: () => Promise<number>
  readonly toolReceiptBegin: (
    request: ReceiptScope & {
      readonly now: number
      readonly args_hash: string
      readonly retry_uncertain?: boolean
      readonly inspect?: boolean
    },
  ) => Promise<ToolReceiptBegin>
  readonly toolReceiptSettle: (
    request: ReceiptScope & { readonly now: number } & ({ readonly result: unknown } | { readonly error_note: string }),
  ) => Promise<boolean>
  /** Replaces a completed receipt's answer with the call's later final one (a held relayed steer refused `turn_conflict`); false when this instance settled no such receipt. */
  readonly toolReceiptRevise: (
    request: ReceiptScope & { readonly now: number; readonly result: unknown },
  ) => Promise<boolean>
  /** Drops this instance's `prepared` receipt for a call that wrote nothing, so the same key runs again; true when one was dropped. A reserved retry of an uncertain call is never dropped. */
  readonly toolReceiptRelease: (request: ReceiptScope) => Promise<boolean>
  readonly registerIncarnation: (request: RegisterIncarnationRequest) => Promise<void>
  readonly clearEndpoint: (request: ClearEndpointRequest) => Promise<void>
  readonly sessionOwner: (durableId: string) => Promise<SessionOwner | null>
  readonly sessionsPublishedOn: (sockets: readonly string[]) => Promise<readonly PublishedSession[]>
  readonly onEvent: (listener: (event: GatewayStoreEvent) => void) => () => void
  /** Releases a `pause` test hook. */
  readonly resume: (hook: "beforeDbCommit" | "afterDbCommit") => void
  readonly dispose: () => Promise<void>
}
