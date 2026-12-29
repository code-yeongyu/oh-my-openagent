import type { ToolDefinition } from "@code-yeongyu/senpi"
import type { OmoTaskSettings } from "@oh-my-opencode/omo-config-core"
import {
  InProcessRunner,
  RpcHostRunner,
  childModelScope,
  RpcProcessRunner,
  createInProcessManagedRunner,
  createParentRegistrySessionContext,
  createRpcManagedRunner,
  parseExtensionEntries,
  refuseChildWhenEngineCannotEnforce,
  refuseLaunchOutsideAllowedProviders,
  selectPackageExtensionPaths,
  withoutExcludedFallbacks,
  withoutExcludedSelectors,
  type EngineRefusalProbe,
  type KernelToolBindingRegistry,
  type ManagedRunner,
  type RpcChildHandle,
  type RpcRunnerSpec,
  type ChildDialogForwarder,
  type ParentPermissionMode,
} from "@oh-my-opencode/senpi-task"

import { createRpcModelAdmission } from "@oh-my-opencode/senpi-task/rpc-model-admission"
import { log } from "@oh-my-opencode/utils"

import { loadSenpiBarrel } from "../../../../senpi-task/src/lazy/senpi-barrel"
import { resolveAgentHome } from "../agent-home/resolve-agent-home"
import type { TaskRuntimeContext } from "./runtime-context"
import type { TaskHostRouting } from "./shard-routing"

// Question tools need a parent user UI. Memory stays available to match process children; its
// invocation context supplies the child session identity while the shared definition preserves the
// parent's live service/client instances.
export const TASK_CHILD_UI_ONLY_TOOL_NAMES: readonly string[] = ["request_user_input", "ask_user_question"]

export interface RunnerBuildContext {
  readonly runtime: TaskRuntimeContext
  readonly sharedParentTools: () => readonly ToolDefinition[]
  readonly settings: OmoTaskSettings
  // The engine's runtime-only parent kernel-tool map (item 6); absent in bare test wirings.
  readonly kernelToolBindings?: KernelToolBindingRegistry
  // Where the shared daemon lives and which platform decides it can be used. Injected so a suite
  // can pin the win32 branch without pretending to run on Windows; both default to this process.
  readonly platform?: NodeJS.Platform
  readonly agentDir?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly listInstalledPackageRoots?: () => readonly string[]
  // The session's shared package-aware inherited list. Injected so every child-launch producer -
  // initial spawn, revival, team members, workpool workers - resolves the SAME list.
  readonly resolveInheritedExtensions?: () => Promise<readonly string[]>
  // Where a daemon fallback reason goes. Defaults to the module logger; the engine passes the
  // session's deduped notice list so the same reason reaches `task_output` exactly once.
  readonly onHostWarning?: (message: string, token?: string) => void | (() => void)
  // WHERE this session's `process` children open (its own task host) and the task store the index
  // records. The engine always passes it; the host runner cannot be built without it.
  readonly hostRouting?: TaskHostRouting
  // omo.json exclude_models: an in-process child respawned or resumed on an excluded model fails
  // model_unavailable instead of running it. Read at every launch, so a mid-session edit applies.
  readonly excludeModels?: () => readonly string[] | undefined
  // omo.json task.allowedProviders (omo#10378): every provider request an in-process child sends is refused outside the
  // list read at that request (a process child runs omo, whose own gate does the same), and fallback chains are cut
  // to the listed providers at every launch so a child never falls back onto a refused one.
  readonly allowedProviders?: () => readonly string[] | undefined
  // Whether the engine refuses a provider request the allowedProviders gate throws on; absent, the loaded engine is asked.
  readonly engineRefusesProviderRequests?: EngineRefusalProbe
  // Where children ask: the parent's UI, and the parent's approval mode they open with and follow (#6189).
  readonly dialogForwarder?: ChildDialogForwarder
  readonly parentPermission?: ParentPermissionMode
}

export interface TaskRunnerFactories {
  readonly inProcess: (context: RunnerBuildContext) => ManagedRunner
  readonly process: (context: RunnerBuildContext) => ManagedRunner
}

export const DEFAULT_RUNNER_FACTORIES: TaskRunnerFactories = {
  inProcess: buildInProcessRunner,
  process: buildProcessRunner,
}

export { resolveTaskAgents } from "@oh-my-opencode/senpi-task"

const NO_CONTEXT_FILES_FLAGS = ["--no-context-files", "-nc"]

function buildInProcessRunner(build: RunnerBuildContext): ManagedRunner {
  const inProcess = new InProcessRunner({
    get sharedParentTools(): readonly ToolDefinition[] {
      return build.sharedParentTools()
    },
    uiOnlyToolNames: TASK_CHILD_UI_ONLY_TOOL_NAMES,
    depthPolicy: { maxDepth: Math.max(build.settings.max_depth + 1, 1) },
    ...(build.kernelToolBindings === undefined ? {} : { kernelToolBindings: build.kernelToolBindings }),
    ...(build.dialogForwarder === undefined ? {} : { dialogs: build.dialogForwarder }),
    ...(build.allowedProviders === undefined ? {} : { allowedProviders: build.allowedProviders }),
    ...(build.engineRefusesProviderRequests === undefined
      ? {}
      : { engineRefusesProviderRequests: build.engineRefusesProviderRequests }),
  })
  const context = createParentRegistrySessionContext(
    () => build.runtime.modelRegistry(),
    (childFolder) => build.runtime.projectTrustFor(childFolder),
    () => build.excludeModels?.(),
  )
  return withoutExcludedFallbacks(
    createInProcessManagedRunner(inProcess, context, () => {
      if (!build.runtime.readsContextFiles()) return "denied"
      return NO_CONTEXT_FILES_FLAGS.some((flag) => process.argv.includes(flag)) ? "skip" : "read"
    }),
    build.excludeModels,
    build.allowedProviders,
  )
}

// Package discovery reads settings and stats every installed package root. On a stuck mount that
// can block rather than throw, and it sits directly in front of every child spawn, so it is bounded
// and the child falls back to argv-only instead of never starting.
const PACKAGE_DISCOVERY_TIMEOUT_MS = 5_000

async function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * The ONE answer to "which extensions should a child of this session inherit".
 *
 * Every producer of a child launch list - the initial spawn, revival, team members, workpool
 * workers - resolves through this, because a list assembled from argv alone is exactly the #8492
 * defect.
 *
 * Both inputs are read fresh on every call, never memoized: a package installed mid-session and an
 * extension registered after the last capture must both reach the next child. That freshness is a
 * pinned contract (`package-extensions.test.ts` asserts a changed root set between two spawns is
 * picked up), so the cost of the lookup is bounded by a timeout instead of by a cache.
 */
export function createInheritedExtensionsResolver(build: RunnerBuildContext): () => Promise<readonly string[]> {
  const argvEntries = parseExtensionEntries(process.argv)

  const discoverRoots = async (): Promise<readonly string[]> => {
    if (build.listInstalledPackageRoots !== undefined) return build.listInstalledPackageRoots()
    const { DefaultPackageManager, SettingsManager } = await loadSenpiBarrel()
    const cwd = build.runtime.cwd()
    const agentDir = build.agentDir ?? resolveAgentHome({ env: build.env ?? process.env })
    // The parent's own trust decision decides whether project packages reach a child; an unknown decision is untrusted,
    // as for in-process children (senpi#8334).
    return new DefaultPackageManager({
      cwd,
      agentDir,
      settingsManager: SettingsManager.create(cwd, agentDir, {
        projectTrusted: build.runtime.projectTrusted() ?? false,
      }),
    })
      .listConfiguredPackages()
      .flatMap(({ installedPath }) => (installedPath === undefined ? [] : [installedPath]))
  }

  return async () => {
    const loadedExtensionPaths = build.runtime.loadedExtensionPaths()
    if (loadedExtensionPaths.length === 0) return argvEntries
    let installedPackageRoots: readonly string[] = []
    try {
      installedPackageRoots = await withTimeout(discoverRoots(), PACKAGE_DISCOVERY_TIMEOUT_MS, "package discovery")
    } catch (error) {
      // no-excuse-ok: catch - discovery is best-effort and must never block a spawn.
      log("omo-senpi package extension discovery failed; task children inherit argv extensions only", {
        error: String(error),
      })
      installedPackageRoots = []
    }
    return [...argvEntries, ...selectPackageExtensionPaths(argvEntries, loadedExtensionPaths, installedPackageRoots)]
  }
}

function buildProcessRunner(build: RunnerBuildContext): ManagedRunner {
  const runner = buildProcessChildRunner(build)
  const resolveInheritedExtensions = build.resolveInheritedExtensions ?? createInheritedExtensionsResolver(build)
  return createRpcManagedRunner({
    settleTeardowns: () => runner.settleTeardowns(),
    async start(spec) {
      const admitted = await admitProcessLaunch(spec, build)
      if (admitted.extensions !== undefined) return runner.start(admitted)
      return runner.start({ ...admitted, extensions: await resolveInheritedExtensions() })
    },
  })
}

/**
 * Every process launch, fresh or respawned, under omo.json task.allowedProviders (omo#10378): refused outright on an
 * engine that cannot refuse a provider request; otherwise its fallback chain is cut to the listed providers, the
 * launch demands the child's spawn ancestry, which the child's own gate keys on, and it carries the model scope the
 * child must hold (refused when no listed model is available, since an empty scope means every model).
 */
async function admitProcessLaunch(spec: RpcRunnerSpec, build: RunnerBuildContext): Promise<RpcRunnerSpec> {
  const allowed = build.allowedProviders?.()
  await refuseChildWhenEngineCannotEnforce(allowed, build.engineRefusesProviderRequests)
  refuseLaunchOutsideAllowedProviders(spec.model, allowed)
  const filtered =
    spec.fallbackModels === undefined
      ? spec
      : { ...spec, fallbackModels: withoutExcludedSelectors(spec.fallbackModels, build.excludeModels?.(), allowed) }
  const scopedModels = childModelScope(build.runtime.modelRegistry(), allowed)
  return scopedModels === undefined ? filtered : { ...filtered, requireAncestry: true, scopedModels }
}

/**
 * The respawn seam. `TaskManagerImpl` otherwise defaults to a bare `new RpcProcessRunner()`, which
 * carries no inherited extensions at all, so a revived child lost every package provider its first
 * launch had and failed admission against the model recorded in its own record.
 */
export function buildRespawnRunner(build: RunnerBuildContext): {
  start(spec: RpcRunnerSpec): Promise<RpcChildHandle>
  settleTeardowns(): Promise<void>
} {
  const runner = buildProcessChildRunner(build)
  const resolveInheritedExtensions = build.resolveInheritedExtensions ?? createInheritedExtensionsResolver(build)
  return {
    settleTeardowns: () => runner.settleTeardowns(),
    start: async (spec) => {
      const admitted = await admitProcessLaunch(spec, build)
      return runner.start(
        admitted.extensions === undefined ? { ...admitted, extensions: await resolveInheritedExtensions() } : admitted,
      )
    },
  }
}

/**
 * WHICH runner a `process` child gets. The default is a session of this session's OWN task host
 * (its shard); `task.process_runner: "child-process"` and win32 (no host runner path there) keep the
 * per-child process runner, which is also the host runner's loud fallback for the narrow set of
 * reasons the engine marks fallback-allowed. There is no shared-host branch.
 */
export function buildProcessChildRunner(build: RunnerBuildContext): RpcHostRunner | RpcProcessRunner {
  const inheritedExtensions = parseExtensionEntries(process.argv)
  const modelAdmission =
    build.excludeModels === undefined
      ? {}
      : { modelAdmission: createRpcModelAdmission({ excludeModels: build.excludeModels }) }
  const parentLink = {
    ...(build.dialogForwarder === undefined ? {} : { dialogs: build.dialogForwarder }),
    ...(build.parentPermission === undefined ? {} : { parentPermission: build.parentPermission }),
  }
  const perChild = new RpcProcessRunner({
    inheritedExtensions,
    ...(build.allowedProviders === undefined ? {} : { allowedProviders: build.allowedProviders }),
    ...modelAdmission,
    ...parentLink,
    ...(build.onHostWarning === undefined ? {} : { onWarning: build.onHostWarning }),
  })
  const platform = build.platform ?? process.platform
  if (build.settings.process_runner !== "host" || platform === "win32") return perChild
  const routing = build.hostRouting
  if (routing === undefined) throw new Error("omo-senpi task host runner built without the session's shard routing")
  const env = build.env ?? process.env
  return new RpcHostRunner({
    ...modelAdmission,
    policy: build.settings.host_engine_policy,
    agentDir: build.agentDir ?? resolveAgentHome({ env }),
    env,
    inheritedExtensions,
    ...parentLink,
    fallback: perChild,
    ...(build.onHostWarning === undefined ? {} : { onWarning: build.onHostWarning }),
    ensureDaemon: routing.ensureDaemon,
    shardResolver: () => routing.shardResolver(),
    storeDir: routing.storeDir,
    ownHostSocket: routing.ownHostSocket,
    insideHost: routing.insideHost,
    onNotice: routing.onNotice,
    shardEvents: routing.shardEvents,
    liveChildren: routing.liveChildren,
    probeHost: routing.probeHost,
  })
}
