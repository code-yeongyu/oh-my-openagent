import type { OwnerProcessView } from "./owner-process"
import type { OmoTaskSettings } from "@oh-my-opencode/omo-config-core"
import type { TeardownStepDeadline } from "./teardown-budget"

import type { ManagedChildHandle } from "../manager/child-handle"
import type { ForgetOptions } from "../manager/types"
import type { TerminateOptions } from "../runners/types"
import type { AwaitingInputReason, TaskRecord, TaskStatus } from "../state"
import type { IsolationRuntime, OwnerProbe } from "../isolation"
import type { TaskRecordStore } from "../store"
import type { KernelToolBindingRegistry } from "../kernel-tools/bindings"
import type {
  HostEndpointPort,
  HostGenerationView,
  HostSessionCloser,
  HostSessionProbe,
  HostSessionRetryPolicy,
} from "./host-session"
import type { BatchAdmissionOptions } from "./residency"
import type { RevivePolicyPort } from "./revive-policy"

// Why a task is being torn down. Cancel (todo 10), LRU eviction, TTL cleanup, and session_start
// reconciliation ALL route their destruction through the single-writer port. Session shutdown is
// NOT here: it suspends revivable children (shutdown.ts) and only routes deliberately-stopped
// children through the port, under the "cancel" deliberate-stop family.
export type DestroyCause =
  | "cancel"
  | "evict"
  | "ttl"
  | "reconcile_lost"
  | "fallback_handoff"
  | "revive_failure"
  | "recovery_detach"
  | "target_gone"
  | "redispatch"

// The teardown surface the destruction port operates against. In production this wraps a live
// ManagedChildHandle (in-process) or an rpc child handle (rpc); tests inject fakes. ONLY lifecycle
// code ever calls abort/dispose/terminate on it - that is the single-writer rule.
export type ResidentHandle = {
  readonly runPause?: import("../pause/native-child-pause").NativeRunPause
  reconcileInputs?(): Promise<void>
  readonly task_id: string
  // "host-session" is a SESSION of the shared daemon: it has no pid, so nothing may signal it.
  readonly kind: "in-process" | "rpc" | "host-session"
  readonly pid: number | undefined
  // Interrupt an in-flight turn. Safe to call on an already-idle child.
  abort(): Promise<void>
  // In-process: tear down the child session. Rpc: detach the protocol client + heartbeat.
  // Host-session: DETACH - the session keeps running on the daemon and the record parks.
  dispose(): Promise<void>
  // Rpc: SIGTERM then SIGKILL escalation. Host-session: abort + close_session, never a signal.
  // In-process: no-op (no OS process to signal).
  terminate(options?: TerminateOptions): Promise<void>
  // From here no transport recovery may bring the child back; a host reached again only ends it (omo#9403).
  markStopping?(): void
  // Host-session: the host ANSWERED this handle's end of the session (its close_session, or a close it
  // reported itself). A released port - park, detach, transport loss - never counts (omo#11765).
  hostEndAnswered?(): boolean
  // Host-session: publish `task_status` in the session's context while still attached, so a successor
  // host drops a finished session's park instead of reopening it unattended (omo#10778).
  publishTaskStatus?(status: TaskStatus): Promise<void>
}

// The live view of which handles are resident in THIS process, plus pending-mail state. Records
// persist residency across restarts; the registry only knows handles this process owns.
export type ResidencyRegistry = {
  get(taskId: string): ResidentHandle | undefined
  entries(): readonly ResidentHandle[]
  forget(taskId: string, options: ForgetOptions): void
  // A terminal resident with a queued send must NOT be evicted (codex is_unloadable parity).
  hasPendingSends(taskId: string): boolean
  // Only sends being delivered right now (no durable queue). A finished child's durable queue does not
  // pin its slot: it parks with the queue kept on its record for the next revival (#9861).
  hasInFlightSends?(taskId: string): boolean
  // Synchronous per-task arbitration held across async teardown. Eviction and sends are mutually
  // exclusive; callers that lose the race must not touch the child handle.
  tryClaimEviction?(taskId: string): boolean
  releaseEviction?(taskId: string): void
  isEvicting?(taskId: string): boolean
  tryBeginSend?(taskId: string): boolean
  endSend?(taskId: string): void
  // Whether THIS engine's session owns the record (omo#9785). One process can host one engine per
  // session, so host_pid alone cannot tell a handle-less child of this session from a live sibling's.
  ownsRecord?(record: Pick<TaskRecord, "parent_session_id">): boolean
}

// Injectable OS-process signalling so unit tests never spawn real children. Defaults use
// process.kill (the sole audited process.kill site lives in src/lifecycle).
export type ProcessSignaller = {
  isAlive(pid: number): boolean
  signal(pid: number, signal: "SIGTERM" | "SIGKILL"): void
}

export type RespawnFailureCode =
  | "model_unavailable"
  | "usage_limit"
  | "tools_unavailable"
  | "spawn_spec_unavailable"
  | "session_unavailable"
  | "team_inactive"
  // A previous generation of the daemon still holds this session path while it drains. Retryable
  // by construction: the child is NEVER lost for it.
  | "host_draining"
  // The agent-dir store index could not be written, or the recorded host is incompatible: the child
  // was opened nowhere and waits for the next reconcile.
  | "store_index_unavailable"
  | "host_incompatible"
  // The recorded host cannot hold the child's instructions and tool policy (#13057): retryable, never lost.
  | "host_persona_unsupported"
  // The child's run is stopped: nothing launches until its Resume (which respawns it paused).
  | "run_paused"
  | "respawn_failed"

export type RespawnResult =
  | {
      readonly ok: true
      readonly handle: ManagedChildHandle
      // The respawn re-joined a session whose last turn ended aborted (or never answered) and idle:
      // the reattach stamps this on the record so the task reads "resumed, waiting for input" (senpi#3266).
      readonly awaitingInput?: { readonly reason: AwaitingInputReason }
    }
  | {
      readonly ok: false
      readonly disposition: "retryable" | "unrecoverable"
      readonly code: RespawnFailureCode
      readonly reason: string
      // How long the host asked the caller to wait before retrying (`host_draining` only).
      readonly retryAfterMs?: number
    }

export type ReattachResult =
  { readonly ok: true } | { readonly ok: false; readonly kind: "already_attached" | "failed"; readonly reason: string }

export type DetachedRevivalReservation = {
  commit(): void
  release(): void
}

export type ColdRevivalFailureCode = "admission_refused" | "cwd_unavailable" | "config_generation_mismatch"
export type DetachedRevivalResult =
  { readonly ok: true } | { readonly ok: false; readonly reason: string; readonly code?: ColdRevivalFailureCode }

export type DetachedRevivalRollbackResult = "rolled_back" | "not_owner"

export type CapacityReservation = { readonly ok: false } | { readonly ok: true; release(): void }

export type RespawnPort = (record: TaskRecord, resumeSessionPath?: string) => Promise<RespawnResult>
export type ReattachPort = (
  record: TaskRecord,
  handle: ManagedChildHandle,
  awaitingInput?: { readonly reason: AwaitingInputReason },
) => Promise<ReattachResult>
export type ReserveReattachPort = (record: TaskRecord) => CapacityReservation

export type LifecycleReattachPorts = {
  readonly reserve: ReserveReattachPort
  readonly respawn: RespawnPort
  readonly reattach: ReattachPort
}

const registeredReattachPorts = new WeakMap<TaskRecordStore, LifecycleReattachPorts>()
const registeredDetachedRevivals = new WeakMap<
  TaskRecordStore,
  (taskId: string, reservation: DetachedRevivalReservation) => Promise<DetachedRevivalResult>
>()
const registeredDetachedRevivalRollbacks = new WeakMap<
  TaskRecordStore,
  (prior: TaskRecord) => DetachedRevivalRollbackResult
>()

export function registerLifecycleReattachPorts(store: TaskRecordStore, ports: LifecycleReattachPorts): void {
  registeredReattachPorts.set(store, ports)
}

export function getLifecycleReattachPorts(store: TaskRecordStore): LifecycleReattachPorts | undefined {
  return registeredReattachPorts.get(store)
}

export function registerLifecycleDetachedRevival(
  store: TaskRecordStore,
  revive: (taskId: string, reservation: DetachedRevivalReservation) => Promise<DetachedRevivalResult>,
): void {
  registeredDetachedRevivals.set(store, revive)
}

export function getLifecycleDetachedRevival(
  store: TaskRecordStore,
): ((taskId: string, reservation: DetachedRevivalReservation) => Promise<DetachedRevivalResult>) | undefined {
  return registeredDetachedRevivals.get(store)
}

export function registerLifecycleDetachedRevivalRollback(
  store: TaskRecordStore,
  rollback: (prior: TaskRecord) => DetachedRevivalRollbackResult,
): void {
  registeredDetachedRevivalRollbacks.set(store, rollback)
}

export function getLifecycleDetachedRevivalRollback(
  store: TaskRecordStore,
): ((prior: TaskRecord) => DetachedRevivalRollbackResult) | undefined {
  return registeredDetachedRevivalRollbacks.get(store)
}

export type IdleReclaimerTimer = {
  unref?(): void
}

export type IdleReclaimerScheduler = {
  setInterval(callback: () => void, delayMs: number): IdleReclaimerTimer
  clearInterval(timer: IdleReclaimerTimer): void
}

export type LifecycleDeps = {
  // Adapter's existing mutation channel: parks from manager, daemon loss and reconcile all flow here.
  readonly onStoreMutation?: (listener: () => void) => () => void
  readonly revivePolicy?: RevivePolicyPort
  readonly store: TaskRecordStore
  readonly registry: ResidencyRegistry
  readonly config: OmoTaskSettings
  readonly now?: () => number
  readonly signaller?: ProcessSignaller
  readonly ownerProcesses?: OwnerProcessView
  // Row 17: reclaims stale clones and salvages a crashed host's isolated deltas at session start.
  readonly isolation?: IsolationRuntime
  readonly isolationProbe?: OwnerProbe
  readonly reserveReattach?: ReserveReattachPort
  readonly respawn?: RespawnPort
  readonly reattach?: ReattachPort
  // Delay before escalating an orphan SIGTERM to SIGKILL during reconciliation. Defaults to 5s.
  readonly orphanKillDelayMs?: number
  // Pid of THIS host process. Defaults to process.pid; injectable so reconciliation tests can
  // simulate cross-process ownership deterministically.
  readonly hostPid?: number
  // Remove a queued (never-launched) child from the concurrency queue when session shutdown
  // suspends it. Defaults to a no-op; the manager wires its real dequeue through here.
  readonly dequeuePending?: (taskId: string) => void
  // Test seam for bounded admission-lease timing and deterministic contention.
  readonly reconcileAdmission?: BatchAdmissionOptions
  // Injectable timer seam keeps lifecycle tests deterministic and prevents test-created timers.
  readonly idleReclaimerScheduler?: IdleReclaimerScheduler
  readonly hostCloseScheduler?: IdleReclaimerScheduler
  // How long one teardown step (abort, terminate, dispose) may hold its caller (omo#9785).
  readonly teardownStepDeadline?: TeardownStepDeadline
  // The engine's runtime-only parent kernel-tool map. Destruction and expunge release a child's
  // binding through it; idle parking keeps the binding so a same-host revive still reaches it.
  readonly kernelToolBindings?: KernelToolBindingRegistry
  // Daemon-hosted children: liveness, the single close writer, and the two bounded waits. Defaults
  // never reach a daemon, so a deployment without one behaves exactly as it does today.
  readonly hostSessionProbe?: HostSessionProbe
  readonly hostSessionClose?: HostSessionCloser
  // The agent dir this session's task hosts are launched in: each wrote its launch key record there, so the default
  // probe and closer prove a recorded host under it (senpi#7568). Absent, no host can be proven: the defaults send a
  // host nothing (liveness falls back to the busy check, a close is not confirmed).
  readonly hostKeyRoot?: string
  // What a cancel reads once the serving generation does not list a child (omo#11765). Absent: "not listed"
  // keeps reading as ended, as it did before the view existed.
  readonly hostGenerationView?: HostGenerationView
  readonly hostRetry?: HostSessionRetryPolicy
  // REQUIRED so a composition cannot silently drop the revival ensure and the own-host guard. A
  // lifecycle without a task host passes `NO_HOST_ENDPOINT` explicitly.
  readonly hostEndpoint: HostEndpointPort
  // How long a close this process must see confirmed (a failed rung, an expired record) waits for the
  // daemon's answer before it counts as unconfirmed. Defaults to 10s.
  readonly hostCloseTimeoutMs?: number
  // How much longer a runtime-fallback handoff waits for a close still unconfirmed after that, before it ends the
  // task: the daemon is often still settling the failed turn when it is asked to close it (#16901). Defaults to 50s.
  readonly fallbackHandoffCloseGraceMs?: number
}

export function injectedLifecycleReattachPorts(deps: LifecycleDeps): LifecycleReattachPorts | undefined {
  if (deps.respawn === undefined || deps.reattach === undefined) return undefined
  return {
    reserve: deps.reserveReattach ?? (() => ({ ok: true, release: () => undefined })),
    respawn: deps.respawn,
    reattach: deps.reattach,
  }
}
