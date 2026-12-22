import type { ResolveRouteGateway } from "../task-route"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DEFAULT_TEST_TIMEOUT_MS, remainingTestTime } from "../../../../../test-support/test-deadline"

import { OmoTaskSettingsSchema, type OmoTaskSettings } from "@oh-my-opencode/omo-config-core"

import type { RunnerOutcome } from "../../runners/in-process/child-handle"
import type { SuspensionReason } from "../../state"
import type { ManagedChildEvent, ManagedChildListener } from "../child-handle"
import type { StartResult, TaskManager, TaskManagerOptions } from "../types"
import { createTaskRecordStore } from "../../store"
import type { TaskRecordStore } from "../../store"
import type { ManagedChildHandle } from "../child-handle"
import type { ExecutionModeGate } from "../execution-mode"
import { createTaskManager } from "../manager"
import type { AdmitResident, ChildPlanner, ManagedRunner, ManagedStartSpec, ManagerStartSpec } from "../types"
import { ownedTaskState } from "../../store/__fixtures__/owned-task-state"
import type { DestructionPort } from "../../steering"

const cleanupRoots: string[] = []

export function cleanupProjects(): void {
  for (const root of cleanupRoots.splice(0)) rmSync(root, { recursive: true, force: true })
}

export function tempProject(): string {
  const directory = mkdtempSync(join(tmpdir(), "senpi-task-manager-"))
  cleanupRoots.push(directory)
  return directory
}

export function settings(overrides: Record<string, unknown> = {}): OmoTaskSettings {
  return OmoTaskSettingsSchema.parse({ global_concurrency: 0, ...overrides })
}

export type FakeHandle = {
  readonly handle: ManagedChildHandle
  settle: (outcome: RunnerOutcome) => void
  emit: (event: ManagedChildEvent) => void
  readonly steerCalls: string[]
  readonly followUpCalls: string[]
  subscribeCount(): number
  unsubscribeCount(): number
  parkWatchCount(): number
  park(reason: SuspensionReason): void
  waitForSubscription(): Promise<void>
  waitForUnsubscription(): Promise<void>
  selfResume(): void
}

export function makeHandle(
  taskId: string,
  pid?: number,
  effectiveModel?: { readonly provider: string; readonly id: string },
): FakeHandle {
  let resolveOutcome: (outcome: RunnerOutcome) => void = () => {}
  // Re-armable: each settle resolves the current cycle's promise and arms a fresh one for the next
  // tracking cycle, so a revived task (re-tracked under a new epoch) awaits its OWN completion.
  let outcome = new Promise<RunnerOutcome>((resolve) => {
    resolveOutcome = resolve
  })
  const steerCalls: string[] = []
  const followUpCalls: string[] = []
  const listeners = new Set<ManagedChildListener>()
  const parkWatches = new Set<(event: { readonly reason: SuspensionReason }) => void>()
  let subscribeCalls = 0
  let unsubscribeCalls = 0
  const subscriptionWaiters: Array<() => void> = []
  const unsubscriptionWaiters: Array<() => void> = []
  const resumedListeners = new Set<() => void>()
  const handle: ManagedChildHandle = {
    task_id: taskId,
    sessionId: `sess-${taskId}`,
    pid,
    ...(effectiveModel === undefined ? {} : { effectiveModel: () => effectiveModel }),
    steer: async (text) => {
      steerCalls.push(text)
    },
    followUp: async (text) => {
      followUpCalls.push(text)
    },
    abort: async () => {},
    subscribe: (listener) => {
      subscribeCalls += 1
      for (const resolve of subscriptionWaiters.splice(0)) resolve()
      listeners.add(listener)
      return () => {
        unsubscribeCalls += 1
        for (const resolve of unsubscriptionWaiters.splice(0)) resolve()
        listeners.delete(listener)
      }
    },
    onParked: (listener) => {
      parkWatches.add(listener)
      return () => parkWatches.delete(listener)
    },
    waitForOutcome: () => outcome,
    onSelfResumed: (listener) => {
      resumedListeners.add(listener)
      return () => resumedListeners.delete(listener)
    },
    lastAssistantText: () => undefined,
    dispose: async () => {},
  }
  const settle = (value: RunnerOutcome): void => {
    const resolveCurrent = resolveOutcome
    outcome = new Promise<RunnerOutcome>((resolve) => {
      resolveOutcome = resolve
    })
    resolveCurrent(value)
  }
  return {
    handle,
    settle,
    emit: (event) => {
      for (const listener of [...listeners]) listener(event)
    },
    steerCalls,
    followUpCalls,
    subscribeCount: () => subscribeCalls,
    unsubscribeCount: () => unsubscribeCalls,
    parkWatchCount: () => parkWatches.size,
    park: (reason) => {
      for (const listener of [...parkWatches]) listener({ reason })
    },
    waitForSubscription: () =>
      subscribeCalls > 0 ? Promise.resolve() : new Promise((resolve) => subscriptionWaiters.push(resolve)),
    waitForUnsubscription: () =>
      unsubscribeCalls > 0 ? Promise.resolve() : new Promise((resolve) => unsubscriptionWaiters.push(resolve)),
    selfResume: () => {
      for (const listener of [...resumedListeners]) listener()
    },
  }
}

export class FakeRunner implements ManagedRunner {
  readonly handles = new Map<string, FakeHandle>()
  throwOnStart = false
  startError: unknown = undefined
  readonly startedSpecs: ManagedStartSpec[] = []
  // When set, every handle this runner produces reports this pid (an rpc-style child with a real OS
  // process). Left undefined it mimics an in-process child with no pid.
  childPid: number | undefined = undefined
  // The model every produced child reports as its own effective route (#9722); left undefined the
  // handle observes none.
  childEffectiveModel: { readonly provider: string; readonly id: string } | undefined = undefined

  start(spec: ManagedStartSpec): Promise<ManagedChildHandle> {
    this.startedSpecs.push(spec)
    if (this.startError !== undefined) throw this.startError
    if (this.throwOnStart) throw new Error("runner boom")
    const fake = makeHandle(spec.taskId, this.childPid, this.childEffectiveModel)
    this.handles.set(spec.taskId, fake)
    return Promise.resolve(fake.handle)
  }
}

export function categoryPlanner(models: Record<string, string> = {}): ChildPlanner {
  return (spec: ManagerStartSpec) => {
    const key = spec.category ?? spec.subagent_type ?? "default"
    const model = spec.model ?? models[key] ?? "anthropic/claude"
    return {
      kind: "resolved",
      plan: {
        model,
        ...(spec.category !== undefined ? { category: spec.category } : {}),
        ...(spec.subagent_type !== undefined ? { agentType: spec.subagent_type } : {}),
      },
    }
  }
}

export function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

export function makeManager(
  options: {
    project?: string
    // A caller-owned store (e.g. a wrapper that injects persistence faults) over the same project dir.
    store?: TaskRecordStore
    config?: OmoTaskSettings
    planner?: ChildPlanner
    modelCatalog?: TaskManagerOptions["modelCatalog"]
    inProcess?: FakeRunner
    process?: ManagedRunner
    admit?: AdmitResident
    executionModeGate?: ExecutionModeGate
    onNicknameConflict?: NonNullable<TaskManagerOptions["onNicknameConflict"]>
    destruction?: DestructionPort
    resolveRouteGateway?: ResolveRouteGateway
  } = {},
) {
  const project = options.project ?? tempProject()
  const store = options.store ?? createTaskRecordStore(ownedTaskState(project))
  const inProcess = options.inProcess ?? new FakeRunner()
  const processRunner: ManagedRunner = options.process ?? new FakeRunner()
  const manager = createTaskManager({
    store,
    runners: { "in-process": inProcess, process: processRunner },
    planner: options.planner ?? categoryPlanner(),
    config: options.config ?? settings({ default_concurrency: 5, max_depth: 1 }),
    nicknameAgentHome: project,
    cwd: project,
    ...(options.onNicknameConflict !== undefined && { onNicknameConflict: options.onNicknameConflict }),
    ...(options.admit !== undefined && { admit: options.admit }),
    ...(options.modelCatalog !== undefined && { modelCatalog: options.modelCatalog }),
    ...(options.executionModeGate !== undefined && { executionModeGate: options.executionModeGate }),
    ...(options.destruction !== undefined && { destruction: options.destruction }),
    ...(options.resolveRouteGateway !== undefined && { resolveRouteGateway: options.resolveRouteGateway }),
  })
  return { manager, store, inProcess, process: processRunner, project }
}

/**
 * Waits until a started task's launch settled: its child is up and the manager tracks the live handle.
 * `start` reports a launch slower than its report window as still starting, so a test that uses the
 * child's session or emits records to it right after `start` must wait here first.
 */
type LaunchObserver = { whenLaunched?(taskId: string): Promise<void>; get?: TaskManager["get"] }

export function launchSettled(manager: LaunchObserver, taskId: string, testTimeoutMs?: number): Promise<void>
export function launchSettled(manager: LaunchObserver, result: StartResult, testTimeoutMs?: number): Promise<string>
export async function launchSettled(
  manager: LaunchObserver,
  input: string | StartResult,
  testTimeoutMs = DEFAULT_TEST_TIMEOUT_MS,
): Promise<void | string> {
  if (typeof input !== "string" && (input.kind !== "started" || input.starting !== true)) return input.kind
  if (manager.whenLaunched === undefined) throw new Error("the manager exposes no whenLaunched")
  const taskId = typeof input === "string" ? input : input.task_id
  // This is the manager's latched in-flight promise, not a next-event listener: even a launch
  // that settled before `start` returned cannot be missed. Subscribe before arming the deadline.
  const launched = manager.whenLaunched(taskId)
  // All launches in a test share its budget; each child must not start a new stopwatch.
  const remainingMs = remainingTestTime(testTimeoutMs)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      launched,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `awaited whenLaunched(${taskId}); exhausted launch settlement share of ${testTimeoutMs} ms test budget`,
              ),
            ),
          remainingMs,
        )
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
  if (typeof input !== "string") {
    const record = manager.get?.(taskId)
    if (record === undefined) throw new Error(`settled launch has no record: ${taskId}`)
    return record.status
  }
}

export function baseSpec(overrides: Partial<ManagerStartSpec> = {}): ManagerStartSpec {
  return {
    prompt: "do the thing",
    parent_session_id: "parent-1",
    depth: 1,
    category: "quick",
    ...overrides,
  }
}
