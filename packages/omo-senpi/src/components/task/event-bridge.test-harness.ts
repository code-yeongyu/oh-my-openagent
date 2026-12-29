import type {
  ManagedChildEvent,
  ReconcileResult,
  SendInput,
  SuspendInput,
  SuspendSummary,
  TaskLifecycle,
  TaskRecord,
  TaskRunStats,
} from "@oh-my-opencode/senpi-task"

import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import type { ComponentContext, SenpiExtensionAPI } from "../../extension/types"
import { wireEventBridge } from "./event-bridge"
import { fakeSummary } from "./event-bridge.test-fixtures"
import type { TaskEngine } from "./engine"
import type { TaskRpcTimers } from "./task-rpc-bridge"
import type { SessionTransitionBridge } from "./session-transition-bridge"
import type { TaskStatusUi } from "./status-ui"

type HarnessOptions = {
  readonly outcomes?: ReconcileResult["outcomes"]
  readonly records?: Readonly<Record<string, TaskRecord>>
  // Task ids this engine currently holds live handles for (`manager.residentTaskIds()`).
  readonly resident?: readonly string[]
  readonly liveRunStats?: Readonly<Record<string, TaskRunStats>>
  readonly cleanupDeleted?: readonly string[]
  readonly resumptionChannelCount?: number
  readonly withRpc?: boolean | "emit-only"
  // Drives the task RPC bridge's progress-coalescing timer deterministically (no wall-clock waits).
  readonly taskRpcTimers?: TaskRpcTimers
  // What the lifecycle's session-shutdown suspension reports (defaults to an empty summary).
  readonly summary?: SuspendSummary
  // This engine's task store directory (`engine.stateDir`).
  readonly stateDir?: string
  // The run-pause bridge the event bridge drives (absent: run-pause wiring is off).
  readonly runPause?: Parameters<typeof wireEventBridge>[5]["runPause"]
  // The real transition bridge, for a test that follows a buffered completion through the session's events.
  readonly transitions?: SessionTransitionBridge
  // Runs after the recorded capture, so a test can read the event ctx the way the real runtime does.
  readonly captureFrom?: (ctx: unknown) => void
}

export function wireHarness(sessionId?: string, options: HarnessOptions = {}) {
  const pi = new FakeExtensionAPI()
  const rpcHandlers = new Map<string, (data: unknown) => unknown | Promise<unknown>>()
  if (options.withRpc !== undefined && options.withRpc !== false) {
    const rpc = {
      emit: (name: string, data: unknown) => pi.rpcEvents.push({ name, data }),
    } as NonNullable<SenpiExtensionAPI["rpc"]>
    if (options.withRpc === true) {
      rpc.handle = (name: string, handler: (data: unknown) => unknown | Promise<unknown>) => {
        rpcHandlers.set(name, handler)
      }
    }
    pi.rpc = rpc
  }
  const records = { ...(options.records ?? {}) }
  const storeMutationListeners = new Set<() => void>()
  const childListeners = new Map<string, Set<(event: ManagedChildEvent) => void>>()
  const calls: SuspendInput[] = []
  const sendCalls: SendInput[] = []
  const cancelCalls: Array<{ idOrName: string; reason?: string }> = []
  const order: string[] = []
  const warnings: Array<{ message: string; details?: unknown }> = []
  const infos: Array<{ message: string; details?: unknown }> = []
  const reconcileCalls: Array<string | undefined> = []
  const notifyCalls: Array<{ sessionId: string; parentState: unknown }> = []
  const livenessCalls: string[] = []
  const resumptionCalls: number[] = []

  const engine = {
    runtime: {
      captureFrom: (ctx: unknown) => {
        order.push("capture")
        options.captureFrom?.(ctx)
      },
      sessionId: () => sessionId,
      clearUi: () => {
        order.push("clearUi")
      },
      parentState: () => ({ kind: "idle" as const }),
    },
    lifecycle: {
      stopRecovery: () => {
        order.push("stopRecovery")
      },
      suspendOnSessionShutdown: async (input: SuspendInput) => {
        calls.push(input)
        order.push("suspend")
        return options.summary ?? fakeSummary
      },
      destroyResidentTask: async () => {},
      admitResident: async () => ({ kind: "admitted" as const }),
      reconcileOnSessionStart: async (parentSessionId?: string) => {
        reconcileCalls.push(parentSessionId)
        order.push("reconcile")
        return { outcomes: options.outcomes ?? [] }
      },
      cleanupExpiredRecords: async () => {
        order.push("cleanup:start")
        await Promise.resolve()
        order.push("cleanup:end")
        return { deleted: options.cleanupDeleted ?? [], retained: [] as readonly string[] }
      },
    } satisfies Partial<TaskLifecycle> as unknown as TaskLifecycle,
    manager: {
      settleLaunchesForShutdown: async () => {
        order.push("settleLaunchesForShutdown")
      },
      get: (taskId: string) => records[taskId],
      residentTaskIds: () => [...(options.resident ?? [])],
      list: (scope: { scope: "all" } | { scope: "parent-session"; session_id: string }) =>
        Object.values(records)
          .filter((record) => scope.scope === "all" || record.parent_session_id === scope.session_id)
          .map((record) => ({ record })),
      runStatsSnapshot: (taskId: string) => options.liveRunStats?.[taskId],
      subscribeChild: (taskId: string, listener: (event: ManagedChildEvent) => void) => {
        const listeners = childListeners.get(taskId) ?? new Set()
        listeners.add(listener)
        childListeners.set(taskId, listeners)
        return () => {
          listeners.delete(listener)
          if (listeners.size === 0) childListeners.delete(taskId)
        }
      },
      sendToTask: async (input: SendInput) => {
        sendCalls.push(input)
        const record = records[input.idOrName]
        if (
          record !== undefined &&
          input.callerSessionId !== undefined &&
          record.parent_session_id !== input.callerSessionId &&
          input.allScope !== true
        ) {
          return { kind: "not_found" as const, reason: `No task found for "${input.idOrName}".`, suggestion: "" }
        }
        return {
          kind: "steered" as const,
          task_id: input.idOrName,
          status: "running" as const,
          delivered: input.deliverAs,
        }
      },
      cancelTask: async (idOrName: string, reason?: string) => {
        cancelCalls.push({ idOrName, ...(reason === undefined ? {} : { reason }) })
        const record = records[idOrName] ?? Object.values(records).find((candidate) => candidate.name === idOrName)
        return {
          kind: "cancelled" as const,
          task_id: record?.task_id ?? idOrName,
          previous_status: record?.status ?? ("running" as const),
        }
      },
    } as unknown as TaskEngine["manager"],
    notifier: {
      reconcileUnnotifiedNotifications: (input: { sessionId: string; parentState: unknown }) => {
        notifyCalls.push(input)
        order.push("notify")
      },
    } as unknown as TaskEngine["notifier"],
    planner: {} as TaskEngine["planner"],
    agents: {},
    omoConfig: {} as TaskEngine["omoConfig"],
    settings: {} as TaskEngine["settings"],
    stateDir: options.stateDir ?? "",
    memberLiveness: { acknowledgePersisted: async () => {} } as unknown as TaskEngine["memberLiveness"],
    notifyOwnedMemberLiveness: async (record: TaskRecord) => {
      livenessCalls.push(record.task_id)
      order.push(`liveness:${record.task_id}`)
    },
    appendTaskEvent: () => {},
    onStoreMutation: (listener: () => void) => {
      storeMutationListeners.add(listener)
      return () => storeMutationListeners.delete(listener)
    },
  } as unknown as TaskEngine

  const statusUi = {
    scheduleSync: () => {
      order.push("statusSync")
    },
    syncNow: () => {},
    dispose: () => {
      order.push("dispose")
    },
  } as unknown as TaskStatusUi

  const recordedTransitions = {
    onBeforeSwitch: () => {},
    onSwitchFailed: () => {},
    onBeforeCompact: () => {},
    onCompact: () => {},
    onShutdown: () => {
      order.push("transition")
    },
    onSessionStart: () => {
      order.push("onSessionStart")
    },
  } as unknown as SessionTransitionBridge
  const transitions = options.transitions ?? recordedTransitions

  const forgottenTaskOutputSessions: string[] = []
  const state = {
    forgetTaskOutputReads: (sessionId: string) => {
      forgottenTaskOutputSessions.push(sessionId)
    },
    reconcileTeamMailbox: async () => {
      order.push("reclaim")
    },
    leadPollers: {
      tick: async () => {
        order.push("poll")
      },
      shutdown: () => {
        order.push("leadShutdown")
      },
    },
    ...(options.runPause === undefined ? {} : { runPause: options.runPause }),
    resumptionChannels: {
      emitSessionStart: async () => {
        const count = options.resumptionChannelCount ?? 0
        resumptionCalls.push(count)
        order.push(`resumptionStart:${count}`)
      },
      emitShutdown: async () => {
        resumptionCalls.push(0)
        order.push("resumptionShutdown:0")
      },
    },
  } as unknown as Parameters<typeof wireEventBridge>[5]

  const ctx = {
    logger: {
      info: (message: string, details?: unknown) => {
        infos.push({ message, details })
      },
      warn: (message: string, details?: unknown) => {
        warnings.push({ message, details })
      },
      error: () => {},
    },
    config: { getFlag: () => undefined },
  } as unknown as ComponentContext

  const bridge = wireEventBridge(pi, ctx, engine, statusUi, transitions, state, {
    ...(options.taskRpcTimers === undefined ? {} : { taskRpc: { timers: options.taskRpcTimers } }),
  })
  // Session-start recovery runs in the background (#11335): a dispatch here returns once that chain
  // has ended too, so the chain tests read its settled order rather than a moment in it.
  const dispatch = pi.dispatch.bind(pi)
  pi.dispatch = async (...args: Parameters<typeof pi.dispatch>) => {
    const result = await dispatch(...args)
    if (args[0] === "session_start") await bridge.sessionStartRecovered()
    return result
  }

  return {
    pi,
    calls,
    order,
    forgottenTaskOutputSessions,
    warnings,
    infos,
    reconcileCalls,
    notifyCalls,
    livenessCalls,
    resumptionCalls,
    rpcHandlers,
    sendCalls,
    cancelCalls,
    records,
    emitChildEvent: (taskId: string, event: ManagedChildEvent) => {
      for (const listener of childListeners.get(taskId) ?? []) listener(event)
    },
    subscriberCount: (taskId: string) => childListeners.get(taskId)?.size ?? 0,
    invokeRpc: async (name: string, data: unknown) => {
      const handler = rpcHandlers.get(name)
      if (handler === undefined) throw new Error(`Missing RPC handler: ${name}`)
      return handler(data)
    },
    emitStoreMutation: () => {
      for (const listener of storeMutationListeners) listener()
    },
  }
}
