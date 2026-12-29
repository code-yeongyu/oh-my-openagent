import { log } from "@oh-my-opencode/utils"

import type { RunnerOutcome } from "../in-process/child-handle"
import { finishedTurnOutcome, pendingWorkOf } from "../pending-async-work"
import { exitTurnOutcome, promptFailureOutcome } from "../rpc/turn-outcome"
import { sessionIsIdle } from "../rpc/turn-settlement"
import { createTurnTracking } from "../rpc/turn-tracking"
import type { ChildEventListener, ChildExitOutcome, RpcTerminalAssistantMessage } from "../types"
import { classifySessionExit, isParkingReason, type SessionCloseIntent, type SessionExitCause } from "./exit-mapping"
import { bindHostSessionPort } from "./handle-client-binding"
import { settleClassifiedSessionExit } from "./handle-exit"
import type {
  HostSessionChildHandle,
  HostSessionHandleOptions,
  HostSessionOpenDisposition,
  HostSessionPort,
} from "./handle-port"
import { startHostHeartbeat } from "./handle-heartbeat"
import { createHandleListeners } from "./handle-listeners"
import { createHandleRecovery } from "./handle-recovery"
import { createHandleSessionIdentity } from "./handle-session-identity"
import { createHandleReconciliation } from "./handle-reconciliation"
import { createHandleStop } from "./handle-stop"
import { createHandleTeardown } from "./handle-teardown"
import { createHandleWaiters } from "./handle-waiters"
import type { HostSessionParked, HostSessionReplaced } from "./session-client"
import { extractTerminalAssistantMessage } from "./terminal-message"
import { createInputEffects } from "../input-effects"
import { readHostAdmissions } from "../input-admission-read"
import { toHostInput } from "./input-command"
import { createInputDelivery } from "../input-delivery"
import { createRpcRunPause } from "../rpc/native-run-pause"
import { createTurnClaim } from "../rpc/turn-claim"
import { createTaskParentControl, TaskParentControlError } from "../task-parent-control"
import { HostSessionUnresponsiveError } from "./session-wire"
import { createUnresponsiveClose } from "./unresponsive-close"

/**
 * The steerable child handle over ONE daemon session: identical turn semantics to
 * `runners/rpc/handle.ts` (steer with followUp fallback, agent_end outcome tracking, idle/outcome
 * waiters, get_state heartbeat), with process facts replaced by session facts. `pid` is ALWAYS
 * undefined - the daemon's pid belongs to no child - and nothing here signals a process:
 * `terminate()` is `abort` then `close_session`, both bounded.
 */
export function createHostSessionHandle(options: HostSessionHandleOptions): HostSessionChildHandle {
  const { taskId, heartbeatIntervalMs, now, closeGraceMs, reattach, shardEvents, transportRecovery } = options
  // Both move on a reattach: a recovered transport is a new port, and a reopened session a new
  // routing handle on a possibly new host generation. The session PATH is the child's identity.
  let client: HostSessionPort = options.client
  let openDisposition: HostSessionOpenDisposition = options.openDisposition
  const listeners = createHandleListeners({
    onListenerError: (error) => log("senpi-task early event replay listener failed", { taskId, error: String(error) }),
  })
  const identity = createHandleSessionIdentity(
    options.session,
    options.durableSessionId,
    listeners.emitDurableSessionId,
  )
  const waiters = createHandleWaiters()
  let reachedIdle = false
  let finalText: string | undefined
  let turnBaseline: string | undefined
  let turnOutcome: RunnerOutcome | undefined
  let terminalAssistantMessage: RpcTerminalAssistantMessage | undefined
  let abortedByUser = false
  // The host answered this child's end of its session; a released port never sets it (omo#11765).
  let hostEndAnswered = false
  const markHostEndAnswered = (): void => {
    hostEndAnswered = true
  }
  let lastSeenAt: number | undefined
  let outcome: ChildExitOutcome | undefined
  let intent: SessionCloseIntent = "running"
  let parked = false
  let detached = false
  let tornDown = false
  let closingUnresponsive = false
  let confirmedUnresponsiveClose = false
  const claims = createTurnClaim()

  const settleTurn = (settled: RunnerOutcome): void => {
    if (closingUnresponsive && !confirmedUnresponsiveClose && outcome === undefined) return
    if (turnOutcome !== undefined) return
    turnOutcome = settled
    reachedIdle = true
    waiters.settleTurn(settled)
  }

  const tracking = createTurnTracking({
    settle: settleTurn,
    abortedByUser: () => abortedByUser,
    baseline: () => turnBaseline,
    finalText: () => finalText,
    probe: () => client.getState(),
    settleConfirmMs: heartbeatIntervalMs,
    disposed: () => tornDown,
    scheduleConfirmation: options.settlementScheduler,
  })
  const settlement = tracking.settlement
  let continuationState: "none" | "pending_delivery" | "awaiting_start" = "none"
  let continuationDelivered = false
  const reconciliation = createHandleReconciliation({
    lastInputId: () => options.inputStore?.load(taskId)?.last_effect_id,
    port: () => client,
    observeState: tracking.observeState,
    settle: (outcome) => settlement.finish(outcome),
    adopt: (finalResponse, evidence) => {
      finalText = finalResponse
      settlement.adopt(finalResponse, evidence)
    },
    continuing: () => {
      continuationState = "pending_delivery"
    },
  })

  const onSessionEvent = (event: Parameters<ChildEventListener>[0]): void => {
    heartbeat.activity()
    // A run the child starts on its own after its turn settled (a monitor or background job woke it)
    // is a new turn: the next outcome is that run's, never the settled one again (omo#9069).
    if (
      event.type === "agent_start" &&
      (continuationState === "awaiting_start" || turnOutcome !== undefined) &&
      outcome === undefined
    ) {
      beginTurn()
      if (!claims.consume()) listeners.emitSelfResumed()
    }
    if (event.type === "message_end") {
      const terminal = extractTerminalAssistantMessage(event.message)
      if (terminal !== undefined) {
        terminalAssistantMessage = terminal
        finalText = terminal.text ?? finalText
      }
    }
    // The host's loose boundary parse fans every tagged record - raw `extension_event` and
    // `session_lifecycle` records included - into this same funnel (session-wire.ts isAgentSessionEvent).
    tracking.observe(event)
  }

  const unresponsiveClose = createUnresponsiveClose({
    taskId,
    closeGraceMs,
    reattach,
    port: () => client,
    session: () => ({ socket: client.socketPath, ...identity.current() }),
    stopped: () => detached || outcome !== undefined,
    adopt: (next) => {
      client = next.client
      identity.adopt(next.session)
      bindHostSessionPort(client, clientBinding)
    },
  })
  const heartbeat = startHostHeartbeat({
    taskId,
    intervalMs: heartbeatIntervalMs,
    paused: () => outcome !== undefined || parked || detached,
    probe: unresponsiveClose.probe,
    onState: (state) => {
      lastSeenAt = now()
      identity.observeDurableId(state.sessionId)
      tracking.observeState(state)
    },
    onStatus: (status) => {
      closingUnresponsive = status.state === "terminal-pending"
    },
    close: unresponsiveClose.close,
    onGone: (closed) => {
      if (!closed) {
        endSession({ kind: "session_closed", reason: "unknown_session" })
        void client
          .detach()
          .catch((error) => log("senpi-task absent session detach failed", { taskId, error: String(error) }))
        return
      }
      confirmedUnresponsiveClose = true
      markHostEndAnswered()
      settleTurn({
        status: "error",
        failure: {
          kind: "child-unresponsive",
          message: "unresponsive, closed: the host confirmed this session is absent",
        },
      })
      settleExit({
        kind: "killed",
        facts: { pid: undefined, code: null, signal: null, stderrTail: "unresponsive, closed" },
      })
    },
  })
  const stopHeartbeat = (): void => {
    heartbeat.stop()
    unresponsiveClose.stop()
  }

  const settleExit = (built: ChildExitOutcome): void => {
    if (outcome) return
    outcome = built
    listeners.clearActive()
    stopHeartbeat()
    waiters.flushIdle()
    if (turnOutcome === undefined)
      settleTurn(
        settlement.pending(intent === "terminated" ? "terminated" : undefined) ??
          exitTurnOutcome(built, finalText, tracking.evidence()),
      )
    settlement.cancelConfirmation()
    waiters.settleExit(built)
  }

  // A parked session is NOT an exit: the child keeps its status and its transcript, and the manager
  // parks the record (`rpc_detached`) until a later turn reopens the session from its JSONL.
  const park = (event: HostSessionParked): void => {
    // A parked session is idle on the host: an outcome held for `agent_idle` is final (omo#9069).
    const held = settlement.pending()
    const settledTurn = turnOutcome === undefined && held !== undefined
    if (settledTurn) settleTurn(held)
    settlement.cancelConfirmation()
    parked = true
    stopHeartbeat()
    listeners.emitParked(settledTurn ? { ...event, settledTurn: true } : event)
  }

  const settleClassified = (classified: ReturnType<typeof classifySessionExit>): void =>
    settleClassifiedSessionExit(classified, { session: identity.current(), exit: settleExit, park })

  /**
   * A session that ends while this child still holds it is the child's exit. Once the session was
   * parked or this client detached, nothing the host says afterwards is this child's death.
   */
  const endSession = (cause: SessionExitCause): void => {
    if (parked || detached || outcome !== undefined) return
    settleClassified(classifySessionExit({ cause, intent }))
  }

  const stop = createHandleStop({
    taskId,
    closeGraceMs,
    settleExit,
    port: () => client,
    exited: () => outcome !== undefined,
    detached: () => detached,
    recovering: () => recovery.recovering(),
    markAborted: () => {
      abortedByUser = true
    },
    intent: () => intent,
    settleClosed: () =>
      settleClassified(classifySessionExit({ cause: { kind: "session_closed", reason: "client_close" }, intent })),
    markHostEndAnswered,
    recoverySettled: () => recovery.settled(),
  })

  const recovery = createHandleRecovery({
    taskId,
    closeGraceMs,
    reattach,
    events: shardEvents,
    bound: transportRecovery,
    stopSignal: stop.stopped,
    // A child being closed or terminated is stopping too: a session a late reattach reopens is ended.
    stopRequested: () => stop.requested() || intent !== "running",
    endOnHost: stop.endOnHost,
    stopUnreached: stop.stopUnreached,
    recoveryEnded: (adopted) => {
      stop.recoveryEnded(adopted)
      if (adopted) teardown.republishStatus()
      if (adopted)
        void inputEffects
          .reconcile()
          .catch((error) => log("senpi-task input reconciliation failed", { taskId, error: String(error) }))
    },
    continueInput: (command) => inputEffects.send(command, (identified) => client.send(toHostInput(identified))),
    port: () => client,
    identity: identity.current,
    alive: () => intent === "running" && !parked && !detached && outcome === undefined,
    detached: () => detached,
    turnSettled: () => turnOutcome !== undefined || reachedIdle,
    adopt: (next) => {
      client = next.client
      identity.adopt(next.session)
      openDisposition = next.attached ? "attached" : "reopened"
      bindHostSessionPort(client, clientBinding)
    },
    turnResumed: () => listeners.emitTurnResumed(),
    // A session reopened from its file runs nothing the old one started: a turn held on its own async
    // work lost that work (omo#10487).
    reconcile: async (reopened: boolean) =>
      reopened && settlement.abandon()
        ? "failed"
        : reconciliation.reconcile(identity.current().sessionPath, undefined, true, reopened),
    beginContinuation: () => beginTurn(),
    endLost: () => endSession({ kind: "transport_gone" }),
    // Transport failures park in recovery; a prompt rejection keeps its own actionable cause.
    continuationFailed: (error) => {
      if (intent === "running" && !stop.requested() && !detached && outcome === undefined)
        settleTurn(promptFailureOutcome(error))
    },
    park: (reason) =>
      park({ sessionId: identity.current().routingId, sessionPath: identity.current().sessionPath, reason }),
  })

  const clientBinding = {
    currentPort: () => client,
    acceptsLifecycleEvent: () => !parked && !detached && outcome === undefined,
    onEvent: (event: Parameters<ChildEventListener>[0]) => {
      onSessionEvent(event)
      listeners.emitEvent(event)
    },
    onExtensionEvent: listeners.extensionEvents.publish,
    // During an unresponsive close a lifecycle frame proves nothing, but the connection releases its
    // client on it: the close path reattaches before its next confirm instead of retrying a detached
    // client forever (#11347).
    onParked: (event: HostSessionParked) => {
      if (closingUnresponsive) unresponsiveClose.transportLost()
      else park(event)
    },
    onClosed: (event: { readonly reason: string | undefined }) => {
      if (closingUnresponsive) {
        unresponsiveClose.transportLost()
        return
      }
      if (!isParkingReason(event.reason)) markHostEndAnswered()
      endSession({ kind: "session_closed", reason: event.reason })
    },
    onReplaced: (event: HostSessionReplaced) => listeners.emitReplaced(identity.followReplace(event)),
    onTransportGone: (lost: HostSessionPort) => {
      if (heartbeat.status().state === "running") recovery.onTransportGone(lost)
      else if (client === lost) unresponsiveClose.transportLost()
    },
  }

  bindHostSessionPort(client, clientBinding)

  const inputEffects = createInputEffects({
    taskId,
    store: options.inputStore,
    send: (command) => recovery.issue(toHostInput(command)),
    read: (ids) => readHostAdmissions(client, ids),
  })

  const beginTurn = (): void => {
    if (continuationState === "pending_delivery") continuationDelivered = true
    continuationState = continuationState === "pending_delivery" ? "awaiting_start" : "none"
    if (outcome !== undefined) return
    teardown.publishRunning()
    if (reachedIdle || turnOutcome !== undefined) {
      reachedIdle = false
      turnOutcome = undefined
    }
    terminalAssistantMessage = undefined
    abortedByUser = false
    turnBaseline = finalText
    tracking.resetTurn()
  }

  const delivery = createInputDelivery({
    effects: inputEffects,
    beginTurn,
    turnSettled: () => turnOutcome !== undefined,
    promptFailed: (error) => settleTurn(promptFailureOutcome(error)),
  })

  const teardown = createHandleTeardown({
    taskId,
    openedAttached: openDisposition === "attached",
    closeGraceMs,
    port: () => client,
    exited: () => outcome !== undefined,
    intent: () => intent,
    markIntent: (next) => {
      intent = next
    },
    markDetached: () => {
      detached = true
    },
    clearActive: listeners.clearActive,
    stopHeartbeat: () => {
      inputEffects.stopRetrying()
      stopHeartbeat()
    },
    settle: settleClassified,
    markHostEndAnswered,
    onTornDown: () => {
      tornDown = true
      settlement.cancelConfirmation()
    },
  })

  return {
    reconcileInputs: inputEffects.reconcile,
    task_id: taskId,
    kind: "host-session",
    get hostSession() {
      return { socket: client.socketPath, ...identity.current() }
    },
    get sessionId() {
      return identity.durableId()
    },
    pid: undefined,
    get attached() {
      return outcome === undefined && !parked && !detached
    },
    get openDisposition() {
      return openDisposition
    },
    getEntries: async (since) => (await recovery.currentPort()).getEntries(since),
    switchSession: async (sessionPath) => (await recovery.currentPort()).switchSession(sessionPath),
    steer: (text, identity) => {
      if (heartbeat.status().state !== "running") return Promise.reject(new HostSessionUnresponsiveError())
      return delivery.steer(text, identity?.clientMessageId)
    },
    followUp: (text, identity) => {
      if (heartbeat.status().state !== "running") return Promise.reject(new HostSessionUnresponsiveError())
      return delivery.runPrompt(text, "followUp", identity?.clientMessageId)
    },
    liveness: heartbeat.status,
    onLiveness: heartbeat.subscribe,
    // A child whose cancel is waiting on its lost connection is stopped by that cancel: an abort (a
    // parent shutting down suspends it) must not wait out the whole recovery for nothing.
    abort: () => {
      abortedByUser = true
      if (stop.requested() && recovery.recovering()) return Promise.resolve()
      return recovery.issue({ type: "abort" })
    },
    transportRecovering: () => recovery.recovering() && outcome === undefined,
    markStopping: stop.markStopping,
    hostEndAnswered: () => hostEndAnswered,
    pendingHostEnd: stop.pendingHostEnd,
    stopWhenReachable: stop.stopWhenReachable,
    ...listeners.registrations,
    reconcileTurn: async (record) => {
      const reopened = openDisposition === "reopened"
      const found = await reconciliation.reconcile(identity.current().sessionPath, record, false, reopened)
      if (found === "streaming") delivery.foundAtWork()
      return found
    },
    onReconciled: reconciliation.subscribe,
    continuationDelivered: () => continuationDelivered,
    adoptFinishedTurn: async (finalResponse, evidence) => {
      if (turnOutcome !== undefined || settlement.pending() !== undefined) return
      // A session reopened from its file runs nothing the old one started (omo#10487).
      if (openDisposition === "reopened" && pendingWorkOf(evidence) !== undefined)
        return settleTurn(finishedTurnOutcome(finalResponse, evidence))
      // A state read that fails is not proof of idleness, and must never cost the reattach: stay busy.
      const state = await client.getState().catch(() => undefined)
      if (state === undefined || !sessionIsIdle(state)) return
      tracking.observeState(state)
      if (turnOutcome === undefined && settlement.pending() === undefined) settlement.adopt(finalResponse, evidence)
    },
    waitForIdle: () => waiters.waitForIdle(reachedIdle || outcome !== undefined),
    hasExited: () => outcome !== undefined,
    // A state read that fails is not proof of idleness, and must never flag the reattach: undefined.
    sessionIdle: async () => {
      const state = await client.getState().catch(() => undefined)
      if (state === undefined) return undefined
      return sessionIsIdle(state)
    },
    waitForOutcome: () => waiters.waitForOutcome(turnOutcome, outcome, finalText, tracking.evidence()),
    runPause: createRpcRunPause({
      taskId,
      claimNextTurn: claims.claim,
      currentOutcome: () => waiters.waitForOutcome(turnOutcome, outcome, finalText, tracking.evidence()),
      control: () => {
        const wire = client.taskParentWire?.()
        if (wire === undefined) throw new TaskParentControlError("unsupported")
        return createTaskParentControl(wire)
      },
    }),
    lastAssistantText: () => finalText,
    terminalAssistantMessage: () => terminalAssistantMessage,
    wasAbortedByUser: () => abortedByUser,
    lastSeen: () => lastSeenAt,
    exitOutcome: () => outcome,
    waitForExit: () => waiters.waitForExit(outcome),
    dispose: teardown.detach,
    detach: teardown.detach,
    close: teardown.close,
    terminate: teardown.terminate,
    publishTaskStatus: teardown.publishTaskStatus,
    startInitialPrompt: (text) => delivery.runPrompt(text),
  }
}
