import type { ChildHandle as InProcessChildHandle, RunnerOutcome } from "../runners/in-process/child-handle"
import { mapExitOutcomeToError } from "../runners/rpc/exit-mapping"
import { finishedTurnOutcome } from "../runners/pending-async-work"
import type { HostSessionChildHandle } from "../runners/rpc-host/handle-port"
import type { HostSessionReplaced } from "../runners/rpc-host/session-client"
import type {
  InputIdentity,
  RpcChildHandle,
  RpcEntriesResult,
  RpcSpawnSpec,
  RpcSwitchSessionResult,
  TerminateOptions,
} from "../runners/types"
import type { SuspensionReason, TaskStatus } from "../state"
import type { ChildExtensionListener } from "../runners/child-extension-events"
import { HOST_TURN_RESUMED_EVENT } from "./host-turn-resumed"
import type { EffectiveModel } from "../runners/pinned-model-equivalence"
import type { ReconciledTurnNotice } from "../runners/rpc-host/reconcile-turn"
import type { NativeRunPause } from "../pause/native-child-pause"
import type { HostLivenessStatus } from "../runners/rpc-host/handle-heartbeat"

export type { RunnerOutcome } from "../runners/in-process/child-handle"

// The child-event seam the manager subscribes to for transcript logging. `type` is the discriminator;
// the transcript-bearing fields are OPTIONAL so both runners' concrete events (in-process
// ChildSessionEvent and rpc AgentSessionEvent) remain assignable to this widened shape.
export type ManagedChildEvent = {
  readonly type: string
  readonly message?: unknown
  readonly toolCallId?: string
  readonly toolName?: string
  readonly args?: unknown
  readonly input?: unknown
  readonly result?: unknown
  readonly isError?: boolean
  readonly to?: string
}

export type ManagedChildListener = (event: ManagedChildEvent) => void

// The ONE handle seam the TaskManager (and todos 10-12) program against. Both runners' divergent
// handle surfaces are normalized here: a promise-returning dispose, an optional pid/sessionId, and a
// single waitForOutcome() that yields the unified RunnerOutcome for either runner.
export type ManagedChildHandle = {
  liveness?(): HostLivenessStatus
  onLiveness?(listener: (status: HostLivenessStatus) => void): () => void
  reconcileInputs?(): Promise<void>
  readonly task_id: string
  // The child engine's run hold controls; absent when that engine has none (senpi#3811).
  readonly runPause?: NativeRunPause
  // Which runner owns this child. `pid` cannot answer that: a daemon session has no pid either.
  // Absent only on handles built before the field shipped (they are in-process by construction).
  readonly kind?: "in-process" | "rpc" | "host-session"
  readonly sessionId: string | undefined
  readonly pid: number | undefined
  // Present only on a daemon-session child: what the record persists so a later process can find
  // that session again. A daemon has no pid this handle may expose (I1: never signal it).
  readonly hostSession?: {
    readonly socket: string
    readonly routingId: string
    readonly sessionPath: string
    readonly instanceId: string
  }
  readonly spawnSpec?: RpcSpawnSpec
  /** The model the child actually runs on: in-process reads the live session; a host child carries
   *  its open-session state read. Absent where the runner cannot observe one (#9722). */
  effectiveModel?(): EffectiveModel | undefined
  // A daemon-session child whose session parked - itself (its recorded endpoint refused a reattach) or
  // by its host (idle sweep, generation handoff): the record parks with that reason either way.
  // `settledTurn`: the park itself ended the run's turn, whose outcome is persisted before the record parks.
  onParked?(listener: (event: { readonly reason: SuspensionReason; readonly settledTurn?: true }) => void): () => void
  // A daemon-session child the host swapped under its live routing handle: the record's session
  // identity is re-stamped from this event (F9); the child keeps running on the new transcript.
  onReplaced?(listener: (event: HostSessionReplaced) => void): () => void
  // A daemon-session child whose durable id arrived after spawn: the record's child_session_id follows (#10873).
  onDurableSessionId?(listener: (id: string) => void): () => void
  // A daemon-session child whose connection dropped and is being recovered (omo#9403).
  transportRecovering?(): boolean
  // A cancel was accepted: no transport recovery may bring this child back as running, and an
  // in-process turn held on the child's own work ends cancelled at once, never held again (omo#10487).
  markStopping?(): void
  // Host-session: the host answered this child's end of its session (omo#11765).
  hostEndAnswered?(): boolean
  // Host-session: in-flight confirmed close that outlived closeGraceMs while still listening (#17468).
  pendingHostEnd?(): { readonly settled: Promise<boolean>; readonly cancel: () => Promise<void> } | undefined
  // Host-session: publish `task_status` in the session's context while still attached (omo#10778).
  publishTaskStatus?(status: TaskStatus): Promise<void>
  // Stop it once reachable, before it runs anything else; resolves once it has ended on this side.
  stopWhenReachable?(): Promise<void>
  // `identity` names the input by the caller's own durable id (a queued steer's entry id), which the
  // child then holds it under (#2838 step 4); without it the runner mints one.
  steer(text: string, identity?: InputIdentity): Promise<void>
  followUp(text: string, identity?: InputIdentity): Promise<void>
  abort(): Promise<void>
  subscribe(listener: ManagedChildListener): () => void
  subscribeExtensionEvents?(listener: ChildExtensionListener): () => void
  waitForOutcome(): Promise<RunnerOutcome>
  // Present on process children: fires when the child starts a run on its own after its turn
  // settled (a monitor or background job woke it), so the manager can reopen the record.
  onSelfResumed?(listener: () => void): () => void
  onReconciled?(listener: (notice: ReconciledTurnNotice) => void): () => void
  // Host-session children: reconciliation sent this handle the continuation of an interrupted turn,
  // whose run will reopen the record its notice marked interrupted (#15125).
  continuationDelivered?(): boolean
  // RPC handles expose a settled process signal; in-process handles omit it because their session
  // lifecycle has no separate child process to observe.
  hasExited?(): boolean
  switchSession?(sessionPath: string): Promise<RpcSwitchSessionResult>
  getEntries?(since?: string): Promise<RpcEntriesResult>
  // Partial assistant text captured so far (used by interrupt to preserve work-in-progress).
  lastAssistantText(): string | undefined
  lastSeen?(): number | undefined
  terminate?(options?: TerminateOptions): Promise<void>
  dispose(): Promise<void>
}

export function adaptInProcessHandle(handle: InProcessChildHandle): ManagedChildHandle {
  return {
    task_id: handle.task_id,
    kind: "in-process",
    sessionId: handle.sessionId,
    pid: undefined,
    ...(handle.runPause === undefined ? {} : { runPause: handle.runPause }),
    effectiveModel: () => handle.effectiveModel(),
    steer: (text, identity) => handle.steer(text, identity),
    followUp: (text, identity) => handle.followUp(text, identity),
    abort: () => handle.abort(),
    markStopping: () => handle.markStopping?.(),
    subscribe: (listener) => handle.subscribe(listener),
    waitForOutcome: () => handle.waitForIdle(),
    lastAssistantText: () => handle.lastAssistantText(),
    dispose: async () => {
      await handle.dispose()
    },
  }
}

export function adaptRpcHandle(handle: RpcChildHandle): ManagedChildHandle {
  const switchSession = handle.switchSession
  const getEntries = handle.getEntries
  const hostSession = readHostSession(handle)
  return {
    task_id: handle.task_id,
    kind: "kind" in handle && handle.kind === "host-session" ? "host-session" : "rpc",
    ...(handle.reconcileInputs === undefined ? {} : { reconcileInputs: handle.reconcileInputs }),
    ...(handle.runPause === undefined ? {} : { runPause: handle.runPause }),
    ...(hostSession === undefined ? {} : { hostSession }),
    get sessionId() {
      return handle.sessionId
    },
    get pid() {
      return handle.pid
    },
    ...(handle.reportedModel === undefined ? {} : { effectiveModel: () => handle.reportedModel }),
    ...(handle.spawnSpec === undefined ? {} : { spawnSpec: handle.spawnSpec }),
    ...(isHostSessionHandle(handle)
      ? {
          onParked: (listener) => handle.onParked(listener),
          liveness: () => handle.liveness(),
          onLiveness: (listener) => handle.onLiveness(listener),
          onReplaced: (listener) => handle.onReplaced(listener),
          onDurableSessionId: (listener) => handle.onDurableSessionId(listener),
          transportRecovering: () => handle.transportRecovering(),
          markStopping: () => handle.markStopping(),
          hostEndAnswered: () => handle.hostEndAnswered(),
          ...(handle.pendingHostEnd === undefined ? {} : { pendingHostEnd: () => handle.pendingHostEnd?.() }),
          publishTaskStatus: (status: TaskStatus) => handle.publishTaskStatus(status),
          stopWhenReachable: () => handle.stopWhenReachable(),
          onReconciled: (listener: (notice: ReconciledTurnNotice) => void) => handle.onReconciled(listener),
          continuationDelivered: () => handle.continuationDelivered(),
        }
      : {}),
    steer: (text, identity) => handle.steer(text, identity),
    followUp: (text, identity) => handle.followUp(text, identity),
    abort: () => handle.abort(),
    subscribe: (listener) => subscribeManagedRpc(handle, listener),
    ...(handle.subscribeExtensionEvents === undefined
      ? {}
      : { subscribeExtensionEvents: handle.subscribeExtensionEvents }),
    ...(handle.onSelfResumed === undefined
      ? {}
      : { onSelfResumed: (listener: () => void) => handle.onSelfResumed?.(listener) ?? (() => undefined) }),
    waitForOutcome: () => (handle.waitForOutcome === undefined ? rpcOutcome(handle) : handle.waitForOutcome()),
    hasExited: () => handle.hasExited?.() ?? handle.exitOutcome() !== undefined,
    ...(switchSession === undefined ? {} : { switchSession: (sessionPath: string) => switchSession(sessionPath) }),
    ...(getEntries === undefined ? {} : { getEntries: (since?: string) => getEntries(since) }),
    lastAssistantText: () => handle.lastAssistantText(),
    lastSeen: () => handle.lastSeen(),
    terminate: (options) => handle.terminate(options),
    dispose: () => handle.dispose(),
  }
}

/** The child's events, plus - for a daemon session - the turn a reattach left running on the new port. */
function subscribeManagedRpc(handle: RpcChildHandle, listener: ManagedChildListener): () => void {
  const events = handle.subscribe(listener)
  if (!isHostSessionHandle(handle)) return events
  const resumed = handle.onTurnResumed(() => listener({ type: HOST_TURN_RESUMED_EVENT }))
  return () => {
    events()
    resumed()
  }
}

/** The daemon-session identity a host-backed handle carries; every other handle carries none. */
function readHostSession(handle: RpcChildHandle): ManagedChildHandle["hostSession"] {
  if (!isHostSessionHandle(handle)) return undefined
  const { socket, routingId, sessionPath, instanceId } = handle.hostSession
  return { socket, routingId, sessionPath, instanceId }
}

function isHostSessionHandle(handle: RpcChildHandle): handle is HostSessionChildHandle {
  return "kind" in handle && handle.kind === "host-session" && "hostSession" in handle
}

async function rpcOutcome(handle: RpcChildHandle): Promise<RunnerOutcome> {
  await handle.waitForIdle()
  const exit = handle.exitOutcome()
  if (exit !== undefined && exit.kind !== "clean") {
    const facts = mapExitOutcomeToError(exit, { alreadyTerminal: false })
    const message = facts?.error_message ?? "RPC child terminated abnormally"
    const processExit =
      exit.facts.pid !== undefined && exit.kind !== "spawn_error"
        ? { exit: { kind: exit.kind, code: exit.facts.code, signal: exit.facts.signal } }
        : {}
    return {
      status: "error",
      failure: { kind: "child-prompt-failed", message, ...processExit },
      killed: facts?.killed === true,
    }
  }
  // A user-requested abort is a cancellation, never a turn failure. Handles that expose the tracked
  // per-turn outcome never reach here; this fallback serves legacy/custom handles only.
  if (handle.wasAbortedByUser?.() === true) return { status: "cancelled" }

  const hasTerminalReader = handle.terminalAssistantMessage !== undefined
  const terminal = handle.terminalAssistantMessage?.()
  if (terminal?.stopReason === "error" || terminal?.stopReason === "aborted") {
    return {
      status: "error",
      failure: {
        kind: "child-turn-failed",
        message: terminal.errorMessage ?? `child turn ended with stopReason "${terminal.stopReason}"`,
      },
    }
  }

  // Legacy handles without the observation seam retain their prior text behavior, so a revived turn
  // cannot silently reuse the previous turn's final text.
  const finalResponse = hasTerminalReader ? terminal?.text : handle.lastAssistantText()
  // A legacy handle reports no engine lifecycle: the documented unrecorded case (omo#10487).
  if (finalResponse !== undefined && finalResponse.length > 0) return finishedTurnOutcome(finalResponse, "unrecorded")
  return {
    status: "error",
    failure: {
      kind: "child-turn-failed",
      message: terminal?.errorMessage ?? "child turn produced no assistant output",
    },
  }
}

/**
 * The same child, reporting `onReleased` only once a teardown of it succeeds: a rejected dispose
 * leaves it owned, so the next teardown attempt retries it.
 */
export function releaseOnDispose(
  handle: ManagedChildHandle,
  onReleased: (owner: ManagedChildHandle) => void,
): ManagedChildHandle {
  const owner: ManagedChildHandle = new Proxy(handle, {
    get: (target, property) => {
      if (property === "dispose") {
        return async (): Promise<void> => {
          await target.dispose()
          onReleased(owner)
        }
      }
      const value: unknown = Reflect.get(target, property, target)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
  return owner
}

export async function discardManagedHandle(handle: ManagedChildHandle): Promise<void> {
  try {
    if (handle.terminate !== undefined) await handle.terminate()
  } finally {
    await handle.dispose()
  }
}

/**
 * Let go of a handle whose child now belongs to another owner: drop this process's connection and
 * never end the child. For a daemon session that is a detach; `discardManagedHandle` would close it.
 */
export async function releaseSupersededHandle(handle: ManagedChildHandle): Promise<void> {
  await handle.dispose()
}

export async function discardRpcHandle(handle: RpcChildHandle): Promise<void> {
  try {
    await handle.terminate()
  } finally {
    await handle.dispose()
  }
}
