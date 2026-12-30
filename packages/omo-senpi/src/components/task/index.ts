// allow: SIZE_OK - register() is the remaining host-wiring graph after engine/runners/liveness splits; further cuts would scatter the register surface.
import { loadSenpiOmoConfig, resolveSenpiAgentPromptAppends } from "../config-resolution"
import {
  TEAM_LEAD_SENTINEL,
  buildLeadTeamTools,
  createLeadDeliveryJournal,
  createTaskCancelTool,
  createTaskOutputTool,
  createTaskSendTool,
  createTaskTool,
  defaultResolveCallerSessionId,
  evaluateSpawnPolicy,
  isTeamMemberProcess,
  loadPiTui,
  readSessionRole,
  resolveTeamRuntimeDirs,
  teamStorageBaseDir,
  toTeamCoreConfig,
  type EngineRefusalProbe,
  type LeadDeliveryJournal,
  type SkillLoader,
  type TaskSendTeamRouting,
  type TeamToolsService,
} from "@oh-my-opencode/senpi-task"

import type { IdleInjectionCoordinator } from "../../extension/idle-injection-coordinator"
import type { ComponentContext, OmoSenpiComponent, SenpiExtensionAPI } from "../../extension/types"
import { createLateSendOutcomeDeliverer } from "./late-send-outcome"
import { CATEGORY_UNAVAILABLE_MESSAGE_TYPE } from "./category-unavailable-warning"
import { registerTaskCommands } from "./commands"
import { registerDagCommands } from "./dag-commands"
import { createLiveConfigProvider, stricterAllowedProviders } from "./live-config-provider"
import { createDagReloadSource } from "./dag-reload-source"
import { createDagRuntime, type DagRuntime } from "./dag-runtime"
import { registerDagTool } from "./register-workflow-tool"
import { composeTaskEngine, type TaskEngine, type TaskRunnerFactories } from "./engine"
import { registerEvalHandleHost } from "./eval-handle-host"
import { TASK_USAGE_HINT_FLAG, wireEventBridge, type EventBridge } from "./event-bridge"
import { wireHostPrewarm } from "./host-prewarm"
import { installJobWidgetAuthor } from "./job-widget-author"
import { loadJobWidgetHost, type JobWidgetHostApi } from "./job-widget-host"
import { createTaskJobWidgetFeed } from "./job-widget-sources"
import { createLeadPollerLifecycle, type LeadPollerLifecycle } from "./lead-poller-lifecycle"
import { TEAM_MEMBER_LIVENESS_MESSAGE_TYPE } from "./member-liveness"
import { registerModelRoutingRpc } from "./model-routing-rpc"
import { TASK_COMPLETION_MESSAGE_TYPE } from "./parent-notifier"
import { renderCategoryUnavailable, renderTaskCompletion, renderTeamMemberLiveness } from "./renderers"
import { createResumptionChannelEmitter } from "./resumption-channel-emitter"
import { createTeamMailboxReconciler, createTeamService } from "./team-service"
import { createSessionTransitionBridge } from "./session-transition-bridge"
import { createSkillInvocationTracker, type SkillInvocationTracker } from "./skill-invocation-tracker"
import { wireSessionStartProcessSweep } from "./process-sweep"
import { createTaskStatusUi } from "./status-ui"
import { createSubagentLifecycleEventEmitter } from "./subagent-lifecycle-events"
import { missingTaskCapabilities } from "./surface"
import { createTaskSkillLoader } from "./task-skill-loader"
import { registerWorkpoolTool } from "./workpool-tool"
import { registerDelegatedProviderGate } from "./delegated-provider-gate"

const TASK_ENABLED_FLAG = "omo-task"

export { wireEventBridge } from "./event-bridge"
export { createInProcessJudgeRunner, findModelReference, isModelUnavailableStart } from "./judge-runner"
export type { InProcessRunnerLike } from "./judge-runner"

export interface TaskComponentOptions {
  // Project root the task engine anchors its state dir + omo.json load to. Defaults to the cwd the
  // host reports for THIS session; injectable so tests never write task state into the repo tree.
  readonly loadConfig?: typeof loadSenpiOmoConfig
  readonly loadSkills?: SkillLoader
  readonly resolveCwd?: () => string
  readonly loadJobWidgetHost?: () => Promise<JobWidgetHostApi>
  // Whether the engine refuses a provider request the task.allowedProviders gate throws on; absent, the loaded engine
  // is asked at each request.
  readonly engineRefusesProviderRequests?: EngineRefusalProbe
  // The runners the engine launches children through; the real ones when absent. Lets a suite capture what a child is
  // started with (its instructions, the allow-list its launch reads) at the component's own boundary.
  readonly runnerFactories?: TaskRunnerFactories
}

export function createTaskComponent(options: TaskComponentOptions = {}): OmoSenpiComponent {
  const loadConfig = options.loadConfig ?? loadSenpiOmoConfig
  return {
    name: "task",
    async register(pi: SenpiExtensionAPI, ctx: ComponentContext): Promise<void> {
      const cwd = options.resolveCwd?.() ?? sessionCwd(pi)
      const loaded = loadConfig({ cwd })
      const getLiveOmoConfig = createLiveConfigProvider({
        cwd,
        loadConfig,
        initialResult: loaded,
        logger: ctx.logger,
      })
      // task.allowedProviders is read from the files at every provider request, never from the planner's cache above:
      // a list narrowed inside that cache window applies to the very next request (omo#10378). It still keeps the last
      // good config while a file is half-saved, seeded from the load above.
      const getDispatchPolicy = createLiveConfigProvider({
        cwd,
        loadConfig,
        initialResult: loaded,
        logger: ctx.logger,
        cacheTtlMs: 0,
        onRejectedReload: stricterAllowedProviders,
      })
      // Before every gate below: a DAG child, a team member and a session with the task engine off are task
      // children all the same, and task.allowedProviders holds each of their provider requests (omo#10378).
      registerDelegatedProviderGate(pi, getDispatchPolicy, options.engineRefusesProviderRequests)

      // One extension set serves every session of the shared daemon, so the component gates itself
      // on what THIS session is. A DAG child never boots a task engine (parity with the per-child
      // launch, which drops omo's own `-e` entry for DAG-owned children) and a team member gets the
      // member bundle instead; every other session - parent or plain child - keeps the full surface.
      const role = readSessionRole(pi)
      if (role === "dag_child" || role === "member") return
      if (isTeamMemberProcess()) return

      // Unconditional omo process hygiene (T16): fires on session_start before any
      // flag/capability gate can skip the rest of the component.
      wireSessionStartProcessSweep(pi, ctx)

      registerTaskFlags(pi)
      if (pi.getFlag(TASK_ENABLED_FLAG) === false) {
        ctx.logger.info("omo-senpi task component disabled by flag")
        return
      }

      const missing = missingTaskCapabilities(pi)
      if (missing.length > 0) {
        ctx.logger.warn("omo-senpi task component skipped: missing ExtensionAPI capabilities", { missing })
        return
      }

      // The task runtime ships as its own bundle (omo-task.js) with its own copy of the lazy
      // pi-tui module state; compose's warm-up only reaches the omo.js copy. Warming here keeps
      // this bundle's dynamic import alive through minification and covers a standalone load.
      await loadPiTui()

      const promptAppends = resolveSenpiAgentPromptAppends(loaded, { cwd })
      for (const diagnostic of promptAppends.diagnostics) {
        ctx.logger.warn("omo-senpi task: agent prompt_append dropped", {
          path: diagnostic.path,
          message: diagnostic.message,
        })
      }
      const loadSkills = options.loadSkills ?? createTaskSkillLoader({ logger: ctx.logger })

      const engine = composeTaskEngine({
        pi,
        omoConfig: loaded.config,
        agentPromptAppends: promptAppends.appends,
        // Re-read the user/project chain per plan so mid-session omo.json(c) category edits
        // reach the planner seam instead of pinning the register-time snapshot forever, while
        // caching within the plan window and retaining the last good config on diagnostics.
        getOmoConfig: getLiveOmoConfig,
        allowedProviders: () => getDispatchPolicy().task?.allowedProviders,
        cwd,
        loadSkills,
        sharedParentTools: () => ctx.getCapturedTools?.() ?? [],
        ...(ctx.idleCoordinator !== undefined && { coordinator: ctx.idleCoordinator }),
        ...(options.runnerFactories !== undefined && { runnerFactories: options.runnerFactories }),
      })

      // The same inputs the planner resolves a spawn against: the register-time cwd its live config reads,
      // the agent table it was composed with, and the parent's service tier for the fast-tier step.
      registerModelRoutingRpc(pi, {
        cwd: () => cwd,
        loadConfig: (projectDir) => loadConfig({ cwd: projectDir }),
        registry: () => engine.runtime.modelRegistry(),
        planner: () => ({
          agents: engine.agents,
          ...(engine.runtime.parentServiceTier() === undefined
            ? {}
            : { parentServiceTier: engine.runtime.parentServiceTier() }),
        }),
      })
      pi.registerMessageRenderer?.(TASK_COMPLETION_MESSAGE_TYPE, renderTaskCompletion)
      pi.registerMessageRenderer?.(TEAM_MEMBER_LIVENESS_MESSAGE_TYPE, renderTeamMemberLiveness)
      pi.registerMessageRenderer?.(CATEGORY_UNAVAILABLE_MESSAGE_TYPE, renderCategoryUnavailable)
      const teamTools = createTeamToolContext(pi, ctx, engine)
      const skillInvocations = createSkillInvocationTracker(pi)
      const dagRuntime = createDagRuntime({
        pi,
        engine,
        logger: ctx.logger,
        nodeSpawnPolicy: (node) =>
          evaluateSpawnPolicy(
            {
              manager: engine.manager,
              omoConfig: engine.omoConfig,
              agents: engine.agents,
              resolveSkillInvocations: (sessionId: string) => skillInvocations.stateFor(sessionId),
            },
            node.subagentType,
            node.prompt,
            node.parentSessionId,
            cwd,
          ),
        ...(ctx.idleCoordinator === undefined ? {} : { coordinator: ctx.idleCoordinator }),
      })
      const { forgetTaskOutputReads } = registerTaskTools(
        pi,
        engine,
        teamTools.service,
        teamTools.leadPollers.resolveDefaultTeamRunId,
        skillInvocations,
        dagRuntime,
        ctx.idleCoordinator,
      )
      registerTeamTools(pi, teamTools)
      registerRemovedTeamWaitHint(pi)
      registerTaskCommands(pi, engine.manager)
      registerDagCommands(pi, {
        list: dagRuntime.manager.list,
        snapshot: dagRuntime.manager.snapshot,
        taskRecord: dagRuntime.taskRecord,
      })

      const statusUi = createTaskStatusUi({
        manager: engine.manager,
        runtime: engine.runtime,
        terminalWidth: () => process.stdout.columns,
        logger: ctx.logger,
      })
      const resumptionChannels = createResumptionChannelEmitter({
        pi,
        manager: engine.manager,
        sessionId: () => engine.runtime.sessionId(),
        stateDir: {
          project_dir: cwd,
          ...(engine.settings.state_dir !== undefined ? { task: { state_dir: engine.settings.state_dir } } : {}),
        },
        settings: engine.settings,
        logger: ctx.logger,
      })
      const subagentLifecycleEvents = createSubagentLifecycleEventEmitter({
        events: pi.events,
        sessionId: () => engine.runtime.sessionId(),
        logger: ctx.logger,
      })
      const forgetSubagentLifecycleEvents = engine.onStoreMutation((change) => {
        statusUi.observeRecord(change)
        statusUi.scheduleSync()
        subagentLifecycleEvents.observe(change)
        dagRuntime.sync()
        void resumptionChannels.emitIfChanged().catch((error: unknown) => {
          ctx.logger.warn("omo-senpi task resumption-channel emission failed", {
            error: error instanceof Error ? error.message : String(error),
          })
        })
      })
      pi.on("session_shutdown", () => {
        forgetSubagentLifecycleEvents()
        subagentLifecycleEvents.dispose()
      })
      const transitions = createSessionTransitionBridge({ runtime: engine.runtime, notifier: engine.notifier })

      // Ahead of the recovery chain's session_start, so a revived child's host boots during the reconcile.
      wireHostPrewarm(pi, engine)

      wireDagLifecycle(
        pi,
        dagRuntime,
        () =>
          wireEventBridge(pi, ctx, engine, statusUi, transitions, {
            reconcileTeamMailbox: teamTools.reconcileTeamMailbox,
            leadPollers: teamTools.leadPollers,
            resumptionChannels,
            forgetTaskOutputReads,
            dagReloadSource: createDagReloadSource({
              manager: dagRuntime.manager,
              sessionId: () => engine.runtime.sessionId(),
            }),
          }),
        (error) => ctx.logger.warn("omo-senpi DAG attach after reconcile failed", { error: String(error) }),
      )

      wireJobWidgets(pi, engine, cwd, await readJobWidgetHost(options.loadJobWidgetHost ?? loadJobWidgetHost, ctx))
    },
  }
}

// senpi loads one extension instance per session and builds its ExtensionAPI with that session's
// cwd. A multi-session host keeps every session in ONE process, so process.cwd() is the process
// launch directory: anchoring there collapses every session's task state into a single store and
// hides child artifacts from the host's per-project readers. It remains the fallback only for
// hosts that predate `cwd` on the extension API.
function sessionCwd(pi: SenpiExtensionAPI): string {
  return typeof pi.cwd === "string" && pi.cwd.length > 0 ? pi.cwd : process.cwd()
}

async function readJobWidgetHost(
  load: () => Promise<JobWidgetHostApi>,
  ctx: ComponentContext,
): Promise<JobWidgetHostApi> {
  try {
    return await load()
  } catch (error) {
    ctx.logger.warn("omo-senpi job widgets unavailable: senpi module could not be read", {
      error: error instanceof Error ? error.message : String(error),
    })
    return {}
  }
}

// The widget author writes specs on omo's `quick` category model; background tasks offer their
// children's tool calls as widget sources. A senpi without the job-widget API leaves both unwired.
function wireJobWidgets(pi: SenpiExtensionAPI, engine: TaskEngine, cwd: string, host: JobWidgetHostApi): void {
  if (host.setAuthorResolver === undefined && host.sources === undefined) return
  const releaseAuthor = installJobWidgetAuthor(host, cwd, engine.omoConfig)
  const feed =
    host.sources === undefined
      ? undefined
      : createTaskJobWidgetFeed({
          sources: host.sources,
          manager: engine.manager,
          sessionId: () => engine.runtime.sessionId(),
        })
  const stopObserving = feed === undefined ? undefined : engine.onStoreMutation((change) => feed.observe(change))
  pi.on("session_start", () => feed?.sync())
  pi.on("session_shutdown", () => {
    stopObserving?.()
    feed?.dispose()
    releaseAuthor()
  })
}

function registerRemovedTeamWaitHint(pi: SenpiExtensionAPI): void {
  pi.registerRemovedToolHint?.(
    "team_wait",
    "team_wait was removed - team messages arrive as steered notifications; send updates with task_send and end your turn.",
  )
}

function registerTaskFlags(pi: SenpiExtensionAPI): void {
  pi.registerFlag(TASK_ENABLED_FLAG, {
    type: "boolean",
    default: true,
    description: "Enable the omo-senpi task engine (use --no-omo-task to disable).",
  })
  pi.registerFlag(TASK_USAGE_HINT_FLAG, {
    type: "boolean",
    default: true,
    description: "Inject once-per-session omo-senpi task usage guidance.",
  })
}

// senpi-task tool factories return fully-typed ToolDefinitions whose typed renderCall breaks a plain
// structural assignment to the registerTool(Record) seam; spreading each into a fresh object literal
// lands it through the record-shaped registration boundary without a cast (no behavioural change).
// Subagent, workflow and team tools run on the loop side of a split session (engine `ToolDefinition.runs`).
function registerTaskTools(
  pi: SenpiExtensionAPI,
  engine: TaskEngine,
  teamService: TeamToolsService,
  resolveDefaultTeamRunId: TaskSendTeamRouting["resolveDefaultTeamRunId"],
  skillInvocations: SkillInvocationTracker,
  dagRuntime: DagRuntime,
  coordinator?: IdleInjectionCoordinator,
): { forgetTaskOutputReads: (sessionId: string) => void } {
  const resolveCallerSessionId = defaultResolveCallerSessionId
  const manager = engine.manager
  pi.registerTool({
    ...createTaskTool(engine.taskToolDeps((sessionId: string) => skillInvocations.stateFor(sessionId))),
    runs: "brain",
  })
  pi.registerTool({
    ...createTaskSendTool({
      manager,
      resolveCallerSessionId,
      deliverLateOutcome: createLateSendOutcomeDeliverer(pi, () => engine.runtime.sessionId()),
      teamRouting: {
        service: teamService,
        from: TEAM_LEAD_SENTINEL,
        ...(resolveDefaultTeamRunId !== undefined ? { resolveDefaultTeamRunId } : {}),
      },
    }),
    runs: "brain",
  })
  pi.registerTool({ ...createTaskCancelTool({ manager, resolveCallerSessionId }), runs: "brain" })
  const output = createTaskOutputTool({
    manager,
    stateDir: engine.stateDir,
    resolveCallerSessionId,
    notices: engine.host.notices.list,
  })
  const { forgetSession, ...outputTool } = output
  pi.registerTool({ ...outputTool, runs: "brain" })
  registerDagTool(pi, engine, dagRuntime)
  registerWorkpoolTool(pi, engine, skillInvocations, coordinator)
  registerEvalHandleHost(pi, engine)
  return { forgetTaskOutputReads: forgetSession }
}

export function wireDagLifecycle(
  pi: SenpiExtensionAPI,
  runtime: Pick<DagRuntime, "attach" | "detach" | "pauseForShutdown" | "dispose" | "resend">,
  wireTaskLifecycle: () => Pick<EventBridge, "afterSessionStartReconcile">,
  onAttachError: (error: unknown) => void = () => {},
): { readonly lastAttach: () => Promise<void> } {
  pi.on("session_shutdown", async () => {
    await runtime.pauseForShutdown()
    runtime.detach()
  })
  const bridge = wireTaskLifecycle()
  // DAG recovery assumes the session-start task reconcile finished (a revivable child already carries
  // a handle). Admission does not wait for that reconcile, so the attach waits for it instead (#11335).
  let latest: Promise<void> = Promise.resolve()
  pi.on("session_start", (event) => {
    latest = bridge
      .afterSessionStartReconcile()
      .then((current) => (current ? runtime.attach(event) : undefined))
      .catch(onAttachError)
  })
  // #12113: the attach publishes the recovered omo.dag.updated snapshot. Admission does not wait for
  // it, but a turn does, so the snapshot is on the wire before the turn starts and the turn's own DAG
  // tools see recovered runs. `latest` never rejects, and its reconcile probes are time-bounded.
  // A preview pass (prompt-prefix prewarm) starts no turn, so it does not wait.
  pi.on(
    "before_agent_start",
    async (payload) => {
      if (isPreviewPayload(payload)) return undefined
      await latest
      return undefined
    },
    { previewSafe: true },
  )
  // A client reattaching to a retained session gets no session_start. An attach still in flight
  // publishes on its own, so this only restates an attached bridge.
  pi.on("session_resumed", () => runtime.resend())
  pi.on("session_shutdown", () => runtime.dispose())
  return { lastAttach: () => latest }
}

function createTeamToolContext(pi: SenpiExtensionAPI, ctx: ComponentContext, engine: TaskEngine): TeamToolContext {
  const serviceDeps = {
    manager: engine.manager,
    resolveInheritedExtensions: engine.resolveInheritedExtensions,
    destruction: engine.lifecycle,
    runtime: engine.runtime,
    settings: engine.settings,
    omoConfig: engine.omoConfig,
    cwd: engine.runtime.cwd(),
    agentNames: new Set(Object.keys(engine.agents)),
    resolveAncestry: engine.resolveAncestry,
  }
  const baseService = createTeamService(serviceDeps)
  const stateDir = {
    project_dir: serviceDeps.cwd,
    ...(engine.settings.state_dir !== undefined ? { task: { state_dir: engine.settings.state_dir } } : {}),
  }
  const deliveryJournal = createLeadDeliveryJournal()
  const leadPollers = createLeadPollerLifecycle({
    listTeams: baseService.listTeams,
    runtime: engine.runtime,
    config: toTeamCoreConfig(engine.settings, teamStorageBaseDir(stateDir)),
    runtimeDir: (teamRunId) => resolveTeamRuntimeDirs(stateDir, teamRunId).runtimeDir,
    deliveryJournal,
    appendTaskEvent: engine.appendTaskEvent,
    pi,
    logger: ctx.logger,
    ...(ctx.idleCoordinator !== undefined ? { coordinator: ctx.idleCoordinator } : {}),
  })
  // A team can only appear through this session's own team_create, so that call is what
  // wakes the idled lead poller; every other path leaves it in zero-read standby.
  const service: TeamToolsService = {
    ...baseService,
    createTeam: async (input) => {
      const created = await baseService.createTeam(input)
      leadPollers.kick()
      return created
    },
  }
  return { service, reconcileTeamMailbox: createTeamMailboxReconciler(serviceDeps), deliveryJournal, leadPollers }
}

type TeamToolContext = {
  readonly service: TeamToolsService
  readonly reconcileTeamMailbox: () => Promise<void>
  readonly deliveryJournal: LeadDeliveryJournal
  readonly leadPollers: LeadPollerLifecycle
}

function registerTeamTools(pi: SenpiExtensionAPI, context: TeamToolContext): void {
  for (const tool of buildLeadTeamTools({ service: context.service })) pi.registerTool({ ...tool, runs: "brain" })
}

function isPreviewPayload(value: unknown): boolean {
  return typeof value === "object" && value !== null && "preview" in value && value.preview === true
}
