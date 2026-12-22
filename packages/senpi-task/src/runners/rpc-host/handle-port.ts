import type { RunnerOutcome } from "../in-process/child-handle"
import type { ChildExtensionListener } from "../child-extension-events"
import type {
  ChildEventListener,
  RpcChildHandle,
  RpcEntriesResult,
  RpcSwitchSessionResult,
  RpcTerminalAssistantMessage,
} from "../types"
import type { HostShardEvents } from "./handle-reattach"
import type { HostSessionReattach } from "./reattach"
import type { HostSessionClosed, HostSessionCommand, HostSessionParked, HostSessionReplaced } from "./session-client"
import type { TransportRecoveryOptions } from "./transport-recovery"
import type { CatalogModelIdentity } from "../pinned-model-equivalence"
import type { PendingWorkEvidence } from "../pending-async-work"
import type { TurnSettlementScheduler } from "../rpc/turn-settlement"
import type { TaskRecord } from "../../state"
import type { HostTurnReconciliation, ReconciledTurnNotice } from "./reconcile-turn"
import type { TaskParentWire } from "../task-parent-control"
import type { HostLivenessStatus } from "./handle-heartbeat"
import type { HostPendingInputs } from "./session-transport"

/**
 * What a child handle needs FROM a daemon session and what it exposes TO the manager. The seam is
 * an interface, not the client class, so a suite can drive the handle over an in-memory session.
 */

/**
 * A park as the handle reports it: `settledTurn` when the park itself ended the run's turn (a turn
 * held on the child's own async work ends as that abandoned work), so the owner persists that outcome
 * before it parks the record (omo#10487).
 */
export type HostSessionParkNotice = HostSessionParked & { readonly settledTurn?: true }

/** The heartbeat reads liveness and the durable session id off `get_state`; recovery reads whether a turn still runs. */
export interface HostSessionLiveness {
  readonly sessionId: string
  readonly isStreaming?: boolean
  readonly isCompacting?: boolean
  readonly steering?: readonly unknown[]
  readonly followUp?: readonly unknown[]
  readonly pendingMessageCount?: number
  // The host's effective model for this session (senpi's get_state carries it); the post-open pin
  // check compares it with the requested provider/modelId (#9722).
  readonly model?: CatalogModelIdentity
  readonly serviceTier?: string
  // The session's model scope as the host holds it; read back after a task.allowedProviders scope is set.
  readonly scopedModels?: readonly unknown[]
  // The engine's SessionLifecycle; its `waitingOn` is the child's pending async work (omo#10487).
  readonly lifecycle?: unknown
}

/** `HostSessionClient` satisfies this structurally. The transport error itself is never read. */
export interface HostSessionPort {
  readonly socketPath: string
  readonly transportGone: Promise<unknown>
  send(command: HostSessionCommand): Promise<void>
  // The run hold commands over this connection; absent on ports that cannot carry them.
  taskParentWire?(): TaskParentWire
  getState(): Promise<HostSessionLiveness>
  onEvent(listener: ChildEventListener): () => void
  onExtensionEvent?(listener: ChildExtensionListener): () => void
  onParked(listener: (event: HostSessionParked) => void): () => void
  onClosed(listener: (event: HostSessionClosed) => void): () => void
  /** The host swapped the session under its live routing handle: the child follows the new transcript. */
  onReplaced?(listener: (event: HostSessionReplaced) => void): () => void
  getEntries(since?: string): Promise<RpcEntriesResult>
  /** What the child holds for each input id; `undefined` from an engine client without the read (senpi#3549). */
  getPendingInputs?(knownClientMessageIds: readonly string[]): Promise<HostPendingInputs | undefined>
  switchSession(sessionPath: string): Promise<RpcSwitchSessionResult>
  /** `true` only when the host answered this connection's close_session; a released port answers `false`. */
  close(): Promise<boolean>
  /** Retain the route after a rejected close so a liveness stop can retry confirmation. */
  closeConfirmed?(): Promise<void>
  detach(): Promise<void>
}

/**
 * The host's word on the open that produced the current port: `attached` re-joined a session the
 * host still had live (its turn, if any, is still running there); `reopened` loaded it from its JSONL.
 */
export type HostSessionOpenDisposition = "attached" | "reopened"

/** Where a child lives on the daemon. `instanceId` is informational - it rotates on a handoff. */
export interface HostSessionIdentity {
  readonly routingId: string
  readonly sessionPath: string
  readonly instanceId: string
}

/** The identity as a record stores it, socket included. */
export interface HostSessionFacts extends HostSessionIdentity {
  readonly socket: string
}

export type HostSessionHandleOptions = {
  readonly inputStore?: import("../../store").TaskRecordStore
  readonly client: HostSessionPort
  readonly session: HostSessionIdentity
  /** The durable session id the open already read; absent, the first heartbeat learns it. */
  readonly durableSessionId?: string
  readonly taskId: string
  readonly heartbeatIntervalMs: number
  readonly now: () => number
  readonly closeGraceMs: number
  readonly openDisposition: HostSessionOpenDisposition
  /** Transport recovery. Absent: a lost transport ends the child as crashed(transport_gone). */
  readonly reattach?: HostSessionReattach
  /** Told when a transport recovery starts and how it ended (the parent's crash notice). */
  readonly shardEvents?: HostShardEvents
  /** How long a lost transport may take to come back before the child ends `transport lost`. */
  readonly transportRecovery?: TransportRecoveryOptions
  /** Test seam: drives the settle confirmation by hand instead of a real timer. */
  readonly settlementScheduler?: TurnSettlementScheduler
}

export type HostSessionChildHandle = RpcChildHandle & {
  liveness(): HostLivenessStatus
  onLiveness(listener: (status: HostLivenessStatus) => void): () => void
  readonly kind: "host-session"
  /** False once the session was parked, closed, lost or deliberately left behind. */
  readonly attached: boolean
  /** How the host answered the open behind the current port - never connection liveness. */
  readonly openDisposition: HostSessionOpenDisposition
  readonly hostSession: HostSessionFacts
  reconcileTurn(record: Pick<TaskRecord, "host_session" | "final_response">): Promise<HostTurnReconciliation>
  onReconciled(listener: (notice: ReconciledTurnNotice) => void): () => void
  /** Reconciliation continued an interrupted turn and this handle sent it the continuation (#15125). */
  continuationDelivered(): boolean
  /** Served by the CURRENT port, so they keep working after a reattach. */
  getEntries(since?: string): Promise<RpcEntriesResult>
  switchSession(sessionPath: string): Promise<RpcSwitchSessionResult>
  /** Publish the task's status in the session's context (`task_status`) before a detach leaves it loaded. */
  publishTaskStatus(status: TaskRecord["status"]): Promise<void>
  /** Drop this child's connection and leave the session running on the daemon. */
  detach(): Promise<void>
  /** End the session on the host without aborting a turn first (`clean`). */
  close(): Promise<void>
  /** The daemon suspended the session: no exit, no status change - the record parks. */
  onParked(listener: (event: HostSessionParkNotice) => void): () => void
  /** The host swapped the session under the live routing handle: the child follows the new transcript. */
  onReplaced(listener: (event: HostSessionReplaced) => void): () => void
  /** A durable session id learned after spawn, because the open's own state read did not return one. */
  onDurableSessionId(listener: (id: string) => void): () => void
  /** A reattach left a turn that was in flight at the loss running on the new port. */
  onTurnResumed(listener: () => void): () => void
  onSelfResumed(listener: () => void): () => void
  adoptFinishedTurn(finalResponse: string, evidence: PendingWorkEvidence): Promise<void>
  startInitialPrompt(text: string): Promise<void>
  /** The connection is down and being recovered: nothing sent to the child can land yet. */
  transportRecovering(): boolean
  /** A cancel was accepted: a recovery that reaches the host ends the session instead of resuming it. */
  markStopping(): void
  /** The host answered this child's end of its session (omo#11765); a park, detach or transport loss never counts. */
  hostEndAnswered(): boolean
  /** An in-flight confirmed close that outlived closeGraceMs while still listening on its connection (#17468). */
  pendingHostEnd?(): { readonly settled: Promise<boolean>; readonly cancel: () => Promise<void> } | undefined
  /**
   * Stop the child. With its transport down the stop waits for the recovered connection and runs
   * there before anything else; it resolves once the child has ended on this side.
   */
  stopWhenReachable(): Promise<void>
  waitForOutcome(): Promise<RunnerOutcome>
  hasExited(): boolean
  terminalAssistantMessage(): RpcTerminalAssistantMessage | undefined
  wasAbortedByUser(): boolean
}
