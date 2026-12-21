import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { removeTree } from "../../../../../../test-support/remove-tree"
import { startSocketHost } from "../../../manager/__fixtures__/model-chain-engines"
import { ENGINE_MODELS, startHttpProviders, type HttpProviders } from "../../../manager/__fixtures__/model-chain-http"
import { settings, tempProject } from "../../../manager/__fixtures__/manager-fakes"
import { createTaskManager } from "../../../manager/manager"
import type { TaskManager } from "../../../manager/manager-contract"
import { createRpcManagedRunner } from "../../../manager/runner"
import type { ResolvedChildPlan } from "../../../manager/types"
import { createTaskRecordStore } from "../../../store"
import { ownedTaskState } from "../../../store/__fixtures__/owned-task-state"
import { buildTaskExecute } from "../../../tools/task/execute"
import { makeDeps } from "../../../tools/task/__fixtures__/task-tool-fakes"
import { RpcHostRunner } from "../../rpc-host"
import type { HostShardEvents } from "../handle-reattach"
import { HostSessionClient } from "../session-client"
import { startHoldingProxy, type HoldingProxy } from "./holding-proxy"

export const HELD_MODEL = "deepseek/deepseek-flash"
export const PARENT_SESSION = "parent-1"

export type RealHostRecoveryWorld = {
  readonly proxy: HoldingProxy
  readonly providers: HttpProviders
  readonly manager: TaskManager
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
export async function startRealHostRecoveryWorld(shardEvents: HostShardEvents): Promise<RealHostRecoveryWorld> {
  const root = mkdtempSync(join(tmpdir(), "rhr-"))
  const providers = startHttpProviders({}, { holdModel: HELD_MODEL })
  const { agentDir, host } = await realHost(root, providers)
  const proxy = await startHoldingProxy(host.socket)
  const clients: HostSessionClient[] = []
  const runner = new RpcHostRunner({
    createClient: (socketPath, _taskId, keyRoot) => {
      const client = new HostSessionClient({ socketPath, keyRoot })
      clients.push(client)
      return client
    },
    policy: "upgrade",
    agentDir,
    env: {},
    heartbeatIntervalMs: 60_000,
    closeGraceMs: 50,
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
  const manager = createTaskManager({
    store: createTaskRecordStore(ownedTaskState(project)),
    runners: { "in-process": managed, process: managed },
    planner: () => ({ kind: "resolved", plan: HELD_PLAN }),
    config: settings({ default_concurrency: 2, max_depth: 1 }),
    cwd: project,
    destruction: { destroyResidentTask: async () => {} },
  })
  const deps = makeDeps(manager)
  const execute = buildTaskExecute({
    ...deps,
    omoConfig: { ...deps.omoConfig, task: settings({ default_execution_mode: "process" }) },
  })

  return {
    proxy,
    providers,
    manager,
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
      providers.release()
      try {
        manager.workpools.dispose()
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
