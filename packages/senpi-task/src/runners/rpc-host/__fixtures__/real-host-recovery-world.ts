import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { removeTree } from "../../../../../../test-support/remove-tree"
import { startSocketHost } from "../../../manager/__fixtures__/model-chain-engines"
import { ENGINE_MODELS, startHttpProviders, type HttpProviders } from "../../../manager/__fixtures__/model-chain-http"
import { settings, tempProject } from "../../../manager/__fixtures__/manager-fakes"
import { composeHostTaskLifecycle } from "../../../lifecycle/compose-host-task-lifecycle"
import { NO_HOST_ENDPOINT, type HostSessionRetryPolicy } from "../../../lifecycle/host-session"
import type { ResidencyRegistry, ResidentHandle } from "../../../lifecycle/port"
import { createTaskManager } from "../../../manager/manager"
import type { TaskManager } from "../../../manager/manager-contract"
import { createRpcManagedRunner } from "../../../manager/runner"
import type { ResolvedChildPlan } from "../../../manager/types"
import { createTaskRecordStore, type TaskRecordStore } from "../../../store"
import { ownedTaskState } from "../../../store/__fixtures__/owned-task-state"
import { buildTaskExecute } from "../../../tools/task/execute"
import { makeDeps } from "../../../tools/task/__fixtures__/task-tool-fakes"
import type { HostShardEvents } from "../handle-reattach"
import { HostSessionClient } from "../session-client"
import { ClosingHostRunner } from "./closing-host-runner"
import { startHoldingProxy, type HoldingProxy } from "./holding-proxy"

const HELD_MODEL = "deepseek/deepseek-flash"
export const PARENT_SESSION = "parent-1"

export type RealHostRecoveryWorldOptions = {
  readonly closeGraceMs?: number
  readonly hostRetry?: HostSessionRetryPolicy
}

export type RealHostRecoveryWorld = {
  readonly proxy: HoldingProxy
  readonly providers: HttpProviders
  readonly manager: TaskManager
  readonly store: TaskRecordStore
  readonly events: readonly { readonly taskId: string; readonly type: string }[]
  /** Starts one background child on HELD_MODEL; its first turn stays in flight until `providers.release()`. */
  startChild(): Promise<string>
  dispose(): Promise<void>
}

const HELD_PLAN: ResolvedChildPlan = {
  model: HELD_MODEL,
  category: "quick",
  requested_model: { source: "category", provider: "deepseek", model_id: "deepseek-flash", display: HELD_MODEL },
  resolved_model: { source: "category", provider: "deepseek", model_id: "deepseek-flash", display: HELD_MODEL },
  fallback_models: [],
}

async function realHost(root: string, providers: HttpProviders) {
  const home = join(root, "home")
  const agentDir = join(root, "agent")
  mkdirSync(home, { recursive: true })
  // The host refuses a group/other-writable agent dir (#12131).
  mkdirSync(agentDir, { recursive: true, mode: 0o700 })
  writeFileSync(join(agentDir, "models.json"), providers.modelsJson)
  writeFileSync(
    join(agentDir, "auth.json"),
    JSON.stringify(Object.fromEntries(Object.keys(ENGINE_MODELS).map((name) => [name, { type: "api_key", key: "t" }]))),
    { mode: 0o600 },
  )
  const host = await startSocketHost(root, {
    PATH: process.env["PATH"] ?? "",
    HOME: home,
    SENPI_CODING_AGENT_DIR: agentDir,
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
  })
  return { agentDir, host }
}

/**
 * A parent whose host-mode child runs as a session of a REAL senpi host, reached through a holding relay. The
 * runner, its recovery, the session client and the host are the shipped ones; the relay only drops connections and
 * holds chosen replies, which is how a test puts the child's transport recovery in a known state.
 */
export async function startRealHostRecoveryWorld(
  shardEvents: HostShardEvents,
  options: RealHostRecoveryWorldOptions = {},
): Promise<RealHostRecoveryWorld> {
  const root = mkdtempSync(join(tmpdir(), "rhr-"))
  const providers = startHttpProviders({}, { holdModel: HELD_MODEL })
  const { agentDir, host } = await realHost(root, providers)
  const proxy = await startHoldingProxy(host.socket)
  const clients: HostSessionClient[] = []
  const runner = new ClosingHostRunner({
    createClient: (socketPath, _taskId, keyRoot) => {
      const client = new HostSessionClient({ socketPath, keyRoot })
      clients.push(client)
      return client
    },
    policy: "upgrade",
    agentDir,
    env: {},
    heartbeatIntervalMs: 60_000,
    ...(options.closeGraceMs === undefined ? { closeGraceMs: 50 } : { closeGraceMs: options.closeGraceMs }),
    reattachDelaysMs: [0, 0],
    modelAdmission: () => Promise.resolve(),
    storeDir: join(root, "host-store"),
    shardResolver: () => ({
      socket: proxy.socketPath,
      shard: { kind: "p", key: "0000000000000000", ownerSessionId: "root-0", inherited: false },
      root: "primary",
    }),
    ownHostSocket: () => undefined,
    insideHost: () => false,
    onNotice: () => undefined,
    shardEvents,
    ensureDaemon: () =>
      Promise.resolve({
        action: "reuse",
        reason: "compatible",
        socket: proxy.socketPath,
        pid: host.pid,
        reused: true,
        upgradeable: true,
      }),
  })
  const managed = createRpcManagedRunner(runner)
  const project = tempProject()
  const events: Array<{ readonly taskId: string; readonly type: string }> = []
  const baseStore = createTaskRecordStore(ownedTaskState(project))
  const store: TaskRecordStore = {
    ...baseStore,
    appendEvent: (taskId, event) => {
      events.push({ taskId, type: event.type })
      return baseStore.appendEvent(taskId, event)
    },
  }
  const config = settings({ default_concurrency: 2, max_depth: 1 })
  let managerRef: TaskManager | undefined
  const toResident = (handle: ReturnType<TaskManager["getResidentHandle"]>): ResidentHandle | undefined => {
    if (handle === undefined) return undefined
    const kind = handle.kind ?? "in-process"
    return {
      task_id: handle.task_id,
      ...(handle.markStopping === undefined ? {} : { markStopping: () => handle.markStopping?.() }),
      ...(handle.hostEndAnswered === undefined ? {} : { hostEndAnswered: () => handle.hostEndAnswered?.() === true }),
      kind,
      pid: handle.pid,
      abort: () => handle.abort(),
      dispose: () => handle.dispose(),
      terminate: (opts) => (handle.terminate === undefined ? Promise.resolve() : handle.terminate(opts)),
    }
  }
  const registry: ResidencyRegistry = {
    get: (taskId) => toResident(managerRef?.getResidentHandle(taskId)),
    entries: () =>
      (managerRef?.residentTaskIds() ?? [])
        .map((taskId) => toResident(managerRef?.getResidentHandle(taskId)))
        .filter((entry): entry is ResidentHandle => entry !== undefined),
    forget: (taskId, opts) => managerRef?.forget(taskId, opts),
    hasPendingSends: (taskId) => managerRef?.hasPendingSends?.(taskId) ?? false,
    ownsRecord: (record) => record.parent_session_id === PARENT_SESSION,
  }
  const { lifecycle, destruction } = composeHostTaskLifecycle({
    store,
    registry,
    config,
    hostEndpoint: NO_HOST_ENDPOINT,
    agentDir,
    ...(options.hostRetry === undefined ? {} : { hostRetry: options.hostRetry }),
  })
  const manager = createTaskManager({
    store,
    runners: { "in-process": managed, process: managed },
    planner: () => ({ kind: "resolved", plan: HELD_PLAN }),
    config,
    cwd: project,
    destruction,
  })
  managerRef = manager
  const deps = makeDeps(manager)
  const execute = buildTaskExecute({
    ...deps,
    omoConfig: { ...deps.omoConfig, task: settings({ default_execution_mode: "process" }) },
  })

  return {
    proxy,
    providers,
    manager,
    store,
    events,
    startChild: async () => {
      const result = await execute(
        "call-1",
        { prompt: "do the thing", category: "quick", run_in_background: true },
        undefined,
        undefined,
        {
          cwd: project,
          sessionManager: { getSessionId: () => PARENT_SESSION },
          model: { provider: "zai", id: "glm-5.3" },
        },
      )
      const taskId = result.details.task_id
      if (typeof taskId !== "string") throw new Error(`child did not start: ${JSON.stringify(result.details)}`)
      return taskId
    },
    dispose: async () => {
      lifecycle.dispose?.()
      providers.release()
      try {
        manager.workpools.dispose()
        await runner.closeHandles()
        await runner.settleTeardowns()
        for (const client of clients.splice(0)) await client.detach().catch(() => undefined)
        await proxy.stop()
        await host.stop()
        await providers.stop()
      } finally {
        await removeTree(root)
      }
    },
  }
}
