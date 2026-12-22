import type { ToolDefinition } from "@code-yeongyu/senpi"
import { OmoTaskSettingsSchema, type OmoConfig, type OmoTaskSettings } from "@oh-my-opencode/omo-config-core"
import { readTurnTraceparent } from "@oh-my-opencode/telemetry-core"
import { log } from "@oh-my-opencode/utils"
import {
  createCompletionNotifier,
  createFsSkillLoader,
  createIsolationRuntime,
  createTaskManager,
  createTeamMemberRespawnLaunchResolver,
  createTaskRecordStore,
  readSessionAncestry,
  readSettingsDefaultRoute,
  refreshableModelCatalog,
  resolveMemberExtensionEntryPath,
  TASK_CHILD_EXTENSION_EVENT,
  type AgentDefinition,
  type ChildPlanner,
  type CompletionNotifier,
  type OwnerResumeFence,
  type PersistedTaskEvent,
  type ResolveAncestry,
  type SessionAncestry,
  type SkillInvocationState,
  type SkillLoader,
  type TaskLifecycle,
  type TaskManager,
  type TaskRecord,
  type TaskToolDeps,
  endpointHost,
} from "@oh-my-opencode/senpi-task"

import type { IdleInjectionCoordinator } from "../../extension/idle-injection-coordinator"
import type { SenpiExtensionAPI } from "../../extension/types"
import { resolveAgentHome } from "../agent-home/resolve-agent-home"
import type { EngineHostRuntime } from "./host-execution-mode"
import {
  createCategoryConfigGenerations,
  createGenerationObservingPlanner,
  type CategoryConfigGenerations,
} from "./category-config-generation"
import { createCategoryUnavailableWarningPlanner } from "./category-unavailable-warning"
import { createCmuxCompletionNotice } from "./cmux-notify"
import { configuredNicknameModelIds } from "./nickname-model-ids"
import { createTaskStoreChain } from "./engine-store-chain"
import type { StoreMutation } from "./store-mutation-observer"
import { createEngineKernelTools } from "./engine-kernel-tools"
import { composeEngineHostWiring } from "./engine-host-wiring"
import { createEngineLiveness } from "./engine-liveness"
import {
  DEFAULT_RUNNER_FACTORIES,
  buildRespawnRunner,
  resolveTaskAgents,
  type TaskRunnerFactories,
} from "./engine-runners"
import { registerTaskMemoryReporter } from "./memory-reporter"
import { createParentNotifier } from "./parent-notifier"
import { notifyHostLiveness } from "./host-liveness-notice"
import { createTaskChildPlanner, type ResolveModelRegistry } from "./planner"
import type { TeamMemberLivenessNotifier } from "./member-liveness"
import { createManagerResidencyRegistry } from "./residency-registry"
import { TaskRuntimeContext } from "./runtime-context"
import { sharedTaskTerminalObservers, type TaskTerminalObservers } from "./terminal-observers"
import { admitAdapter } from "./engine-admission"
import { AdmissionBarrier } from "../../../../senpi-task/src/pause/admission-barrier"
import type { ChildPausePort, ChildCreationPort } from "../../../../senpi-task/src/pause/ports"
import type { TaskPauseMethods } from "../../../../senpi-task/src/manager/run-pause"
import { createEngineRunPause } from "./engine-run-pause"
import { nativeChildPausePort } from "../../../../senpi-task/src/pause/native-child-pause"

export { admitAdapter } from "./engine-admission"

export interface TaskEngine {
  readonly runPause?: ReturnType<typeof createEngineRunPause>
  readonly admissionBarrier: AdmissionBarrier
  readonly manager: TaskManager & TaskPauseMethods
  // The session's package-aware inherited extension list, shared with every child-launch producer.
  readonly resolveInheritedExtensions: () => Promise<readonly string[]>
  readonly lifecycle: TaskLifecycle
  readonly notifier: CompletionNotifier
  readonly runtime: TaskRuntimeContext
  readonly planner: ChildPlanner
  // Session-local category config generations observed at the planner seam. Telemetry reads the
  // current snapshot; every task record carries the generation that planned it.
  readonly categoryConfigGenerations: CategoryConfigGenerations
  readonly agents: Readonly<Record<string, AgentDefinition>>
  readonly omoConfig: OmoConfig
  readonly settings: OmoTaskSettings
  // Where THIS session sits in the task tree (undefined = top-level). Every spawn entry point - task,
  // workpool, workflow, team - counts its children's depth from here so max_depth holds (#9036).
  readonly ancestry: SessionAncestry | undefined
  readonly resolveAncestry: ResolveAncestry
  // This session's task-host wiring: the ONE answer to `task.default_execution_mode: "auto"`, the
  // per-call shard routing, and the deduped reasons its host could not take its children.
  readonly host: EngineHostRuntime
  readonly stateDir: string
  readonly loadSkills: SkillLoader
  readonly memberLiveness: TeamMemberLivenessNotifier
  readonly notifyOwnedMemberLiveness: (record: TaskRecord) => Promise<void>
  /**
   * Everything the `task` tool resolves a spawn against, including the child tool names a parent
   * kernel-tool grant is decided from (item 6) - assembled here because this engine owns the
   * manager, the agent map and the shared parent tool surface they are derived from.
   */
  readonly taskToolDeps: (resolveSkillInvocations: (sessionId: string) => SkillInvocationState) => TaskToolDeps
  readonly appendTaskEvent: (taskId: string, event: PersistedTaskEvent) => void
  // Subscribe to every store mutation (spawn/transition/replace/remove). The UI status sync attaches
  // here so the footer/widget refresh on background task activity. Returns an unsubscribe.
  onStoreMutation(listener: (change: StoreMutation) => void): () => void
  /** The DAG runtime registers its self-resume fence here once it is built over this manager (#11381). */
  registerOwnerResumeFence(fence: OwnerResumeFence): () => void
}

export interface ComposeTaskEngineDeps {
  readonly admissionBarrier?: AdmissionBarrier
  readonly childPausePort?: ChildPausePort
  readonly childCreationPort?: ChildCreationPort
  readonly pi: SenpiExtensionAPI
  readonly omoConfig: OmoConfig
  // Resolved `agents.<name>.prompt_append` `file://` contents by agent (resolveSenpiAgentPromptAppends); the config
  // view keeps the reference.
  readonly agentPromptAppends?: Readonly<Record<string, string>>
  // Live user-config source for the planner seam. Defaults to the composition-time snapshot;
  // the task component passes a re-loader so mid-session omo.json(c) edits apply to new plans.
  readonly getOmoConfig?: () => OmoConfig
  // task.allowedProviders as each child provider request reads it (omo#10378). Defaults to getOmoConfig; the task
  // component passes an uncached read so the planner's cache never holds a narrowed list back.
  readonly allowedProviders?: () => readonly string[] | undefined
  readonly cwd: string
  readonly sharedParentTools: () => readonly ToolDefinition[]
  readonly coordinator?: IdleInjectionCoordinator
  readonly loadSkills?: SkillLoader
  // Per-execution-mode runner construction, injectable so tests can prove `execution_mode:"process"`
  // routes to the process (rpc) runner and not the in-process one. Defaults wire the real runners.
  readonly runnerFactories?: TaskRunnerFactories
  // Terminal status-edge ledger notified on every nonterminal -> terminal write. Defaults to the
  // process-shared ledger; tests inject an isolated one so edges cannot leak between engines.
  readonly terminalObservers?: TaskTerminalObservers
  // This session's shared-daemon wiring. Defaults to the real one (ensure + capability check); a
  // suite injects it whole so no test ever ensures a daemon and its notices are the engine's.
  readonly host?: EngineHostRuntime
  // The process env the per-child launch channel is read from. Defaults to this process's env.
  readonly env?: NodeJS.ProcessEnv
}

export type { RunnerBuildContext, TaskRunnerFactories } from "./engine-runners"

/**
 * Assemble the full senpi-task engine graph and wire the W1-V contracts:
 * - the store is completion-observing, so notifyTerminal is driven by terminal transitions (F7);
 * - the manager consults lifecycle.admitResident at spawn (F7) and shares one forget path with the
 *   residency registry (F3/F7);
 * - notifier delivery routes idle wakes through the idle coordinator.
 * Construction order breaks the store<->manager and lifecycle<->manager cycles via late binding.
 */
export function composeTaskEngine(deps: ComposeTaskEngineDeps): TaskEngine {
  const admissionBarrier = deps.admissionBarrier ?? new AdmissionBarrier()
  const settings: OmoTaskSettings = deps.omoConfig.task ?? OmoTaskSettingsSchema.parse({})
  const ancestry = readSessionAncestry(deps.pi, deps.env ?? process.env)
  const runtime = new TaskRuntimeContext(deps.cwd)
  const loadSkills = deps.loadSkills ?? createFsSkillLoader()
  const stateDir = {
    project_dir: deps.cwd,
    ...(settings.state_dir !== undefined && { task: { state_dir: settings.state_dir } }),
  }
  const baseStore = createTaskRecordStore(stateDir)
  const { memberLiveness, notifyOwnedMemberLiveness } = createEngineLiveness({
    pi: deps.pi,
    ...(deps.coordinator === undefined ? {} : { coordinator: deps.coordinator }),
    runtime,
    store: baseStore,
    stateDir,
    settings,
  })
  const agents = resolveTaskAgents(deps.omoConfig, deps.agentPromptAppends)

  // The coordinator's async receipt closes the loop on batched delivery: a completion the coordinator
  // accepted but never delivered (failed flush, or a batch window dropped when /reload retires it)
  // rolls notified_epoch back and stamps the failure, so the post-reload session_start reconcile
  // redelivers it instead of skipping the record forever.
  const parentNotifier = createParentNotifier(
    deps.pi,
    deps.coordinator,
    () => runtime.parentState().kind === "streaming",
    (taskIds, error) => notifier.recordDeliveryFailure({ taskIds, error }),
    () => runtime.parentModel(),
    createCmuxCompletionNotice(),
  )
  const notifier = createCompletionNotifier({
    notifier: parentNotifier,
    store: baseStore,
    stateDir: baseStore.stateDir,
    getParentState: () => runtime.parentState(),
    getCurrentSessionId: () => runtime.sessionId(),
  })

  const appendTaskEvent = (taskId: string, event: PersistedTaskEvent): void => {
    try {
      baseStore.appendEvent(taskId, event)
    } catch (error) {
      log("omo-senpi task event append failed", {
        taskId,
        eventType: event.type,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  let managerRef: TaskManager | undefined
  const getManager = (): TaskManager => {
    if (managerRef === undefined) throw new Error("task manager accessed before composition finished")
    return managerRef
  }

  const categoryConfigGenerations = createCategoryConfigGenerations()
  const kernelTools = createEngineKernelTools(deps.sharedParentTools)
  const kernelToolBindings = kernelTools.bindings
  const storeChain = createTaskStoreChain({
    baseStore,
    runtime,
    notifier,
    terminal: {
      wasBackground: (taskId) => managerRef?.wasBackground(taskId) ?? false,
      notifyOwnedMemberLiveness: (record) => void notifyOwnedMemberLiveness(record),
      observers: deps.terminalObservers ?? sharedTaskTerminalObservers(),
    },
    generations: categoryConfigGenerations,
  })

  const registry = createManagerResidencyRegistry(getManager, () => runtime.sessionId())
  // The engine owns ONE isolation runtime: the manager clones the checkout for an isolated child
  // with it, and the lifecycle salvages and sweeps a crashed host's clones through the same object.
  // Without it every `isolated: true` spawn is refused as `isolation_unavailable`.
  const isolation = createIsolationRuntime()
  const getOmoConfig = deps.getOmoConfig ?? (() => deps.omoConfig)
  const { host, lifecycle, destruction, resolveInheritedExtensions, runnerContext } = composeEngineHostWiring({
    pi: deps.pi,
    getOmoConfig,
    allowedProviders: deps.allowedProviders ?? (() => getOmoConfig().task?.allowedProviders),
    settings,
    runtime,
    sharedParentTools: deps.sharedParentTools,
    ...(deps.host === undefined ? {} : { host: deps.host }),
    baseStore,
    generations: categoryConfigGenerations,
    lifecycle: {
      store: storeChain.store,
      registry,
      kernelToolBindings,
      isolation,
      onStoreMutation: storeChain.onMutation,
    },
  })

  const factories = deps.runnerFactories ?? DEFAULT_RUNNER_FACTORIES
  const resolveRegistry: ResolveModelRegistry = () => runtime.modelRegistry()
  // The default route a pin-less child would ride, named in model_unavailable refusals (#9722) so
  // the caller sees the substitution the failure prevented. Read lazily per plan: a mid-session
  // default change reaches the next spawn's message.
  const resolveDefaultRoute = () =>
    readSettingsDefaultRoute({
      cwd: runtime.cwd(),
      agentDir: host.agentDir ?? resolveAgentHome({ env: deps.env ?? process.env }),
    })
  const basePlanner = createGenerationObservingPlanner({
    planner: createTaskChildPlanner(
      getOmoConfig,
      agents,
      resolveRegistry,
      () => runtime.parentServiceTier(),
      resolveDefaultRoute,
    ),
    omoConfig: getOmoConfig,
    resolveRegistry,
    generations: categoryConfigGenerations,
  })
  const planner = createCategoryUnavailableWarningPlanner({
    planner: basePlanner,
    pi: deps.pi,
    runtime,
    omoConfig: deps.omoConfig,
    getOmoConfig,
    settings,
  })
  let ownerResumeFence: OwnerResumeFence | undefined
  const manager = createTaskManager({
    ownerResumeFence: (record) => ownerResumeFence?.(record) ?? { kind: "allow" },
    onChildLiveness: (record, status) => {
      if (record.parent_session_id === runtime.sessionId())
        notifyHostLiveness(deps.pi, deps.coordinator, record, status, () => runtime.parentState().kind === "streaming")
    },
    onPausedChild: (record, owner, childSeq) => runPause.notePausedChild(record, owner, childSeq),
    admissionBarrier,
    childPausePort: deps.childPausePort ?? nativeChildPausePort,
    ...(deps.childCreationPort === undefined ? {} : { childCreationPort: deps.childCreationPort }),
    // An in-process child's task tool shares this manager; its owner connection is still ours.
    onChildExtensionEvent: (event, owner) =>
      deps.pi.events?.emit(TASK_CHILD_EXTENSION_EVENT, {
        parent_session_id: runtime.sessionId(),
        root_session_id: owner.root_session_id,
        event,
      }),
    store: storeChain.store,
    modelCatalog: () => refreshableModelCatalog(runtime.modelRegistry()),
    isolation,
    runners: { "in-process": factories.inProcess(runnerContext), process: factories.process(runnerContext) },
    kernelToolBindings,
    resolveChildToolNames: kernelTools.childToolNames,
    resolveRouteGateway: (provider, modelId) => endpointHost(runtime.modelRegistry()?.find(provider, modelId)),
    planner,
    config: settings,
    nicknameAgentHome: host.agentDir ?? resolveAgentHome({ env: deps.env ?? process.env }),
    nicknameModelIds: () => configuredNicknameModelIds(getOmoConfig()),
    onNicknameConflict: (conflict) => {
      const rules = conflict.rules.map(({ key, set }) => `"${key}" -> "${set}"`).join(", ")
      runtime
        .ui()
        ?.notify(
          `Nickname wildcard rules conflict for "${conflict.modelId}": ${rules}. Using alphabetical winner "${conflict.chosenKey}" -> "${conflict.chosenSet}".`,
          "warning",
        )
    },
    onNicknameAllocationError: (error) =>
      log("omo-senpi task nickname reservation failed", { error: error instanceof Error ? error.message : String(error) }),
    resolveInheritedExtensions,
    rpcRespawnRunner: buildRespawnRunner(runnerContext),
    executionModeGate: host.executionModeGate,
    // A process child continues the trace of the parent turn that delegated it (telemetry todo 41).
    traceparentFor: readTurnTraceparent,
    cwd: deps.cwd,
    destruction,
    admit: (parentSessionId) => admitAdapter(lifecycle, parentSessionId),
    trustedRespawnLaunch: createTeamMemberRespawnLaunchResolver({
      stateDir,
      taskSettings: settings,
      memberExtension: {
        entryPath: resolveMemberExtensionEntryPath(),
        inheritedExtensions: resolveInheritedExtensions,
      },
    }),
  })
  managerRef = manager
  const runPause = createEngineRunPause({ stateDir: baseStore.stateDir, manager, barrier: admissionBarrier, runtime })
  registerTaskMemoryReporter(deps.pi, {
    residentTaskIds: () => manager.residentTaskIds(),
    residentFigures: () => baseStore.residentFigures(),
  })

  const resolveAncestry: ResolveAncestry = (sessionId) => {
    // In-process children share our tool closures, but call them as their own sessions.
    const caller = manager.findTaskByChildSession?.(sessionId)
    if (caller?.execution_mode === "in-process") {
      return { depth: caller.depth, rootSessionId: caller.root_session_id }
    }
    return ancestry === undefined
      ? undefined
      : { depth: ancestry.depth, rootSessionId: ancestry.rootSessionId ?? sessionId }
  }

  return {
    runPause,
    admissionBarrier,
    manager,
    resolveInheritedExtensions,
    lifecycle,
    notifier,
    runtime,
    planner,
    categoryConfigGenerations,
    agents,
    omoConfig: deps.omoConfig,
    settings,
    ancestry,
    resolveAncestry,
    host,
    stateDir: baseStore.stateDir,
    loadSkills,
    memberLiveness,
    notifyOwnedMemberLiveness,
    taskToolDeps: (resolveSkillInvocations) => ({
      manager,
      omoConfig: deps.omoConfig,
      agents,
      resolveAncestry,
      loadSkills,
      resolveSkillInvocations,
      resolveChildToolNames: kernelTools.childToolNames,
      executionModeGate: host.executionModeGate,
    }),
    appendTaskEvent,
    onStoreMutation: storeChain.onMutation,
    registerOwnerResumeFence: (fence) => {
      ownerResumeFence = fence
      return () => {
        if (ownerResumeFence === fence) ownerResumeFence = undefined
      }
    },
  }
}
