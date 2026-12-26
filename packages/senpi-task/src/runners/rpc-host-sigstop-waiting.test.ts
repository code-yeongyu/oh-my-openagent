import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"

import { removeTree } from "../../../../test-support/remove-tree"
import { cleanupProjects, settings, tempProject } from "../manager/__fixtures__/manager-fakes"
import { startSocketHost } from "../manager/__fixtures__/model-chain-engines"
import { ENGINE_MODELS, startHttpProviders } from "../manager/__fixtures__/model-chain-http"
import { createTaskManager } from "../manager/manager"
import { createRpcManagedRunner } from "../manager/runner"
import type { ResolvedChildPlan } from "../manager/types"
import { launchPresentation } from "../state/cancel-presentation"
import { createTaskRecordStore } from "../store"
import { ownedTaskState } from "../store/__fixtures__/owned-task-state"
import { runTaskOutput } from "../tools/output/output"
import { recordSummary } from "../tools/task/result-details"
import { RpcHostRunner } from "./rpc-host"
import { HostSessionClient } from "./rpc-host/session-client"
import { waitForCondition } from "./rpc-host/__fixtures__/cancel-lane"

const BUDGET_MS = 30_000
setDefaultTimeout(BUDGET_MS)

const MODEL = "deepseek/deepseek-flash"
const PARENT_SESSION = "parent-sigstop"
const PLAN: ResolvedChildPlan = {
  model: MODEL,
  category: "quick",
  requested_model: { source: "category", provider: "deepseek", model_id: "deepseek-flash", display: MODEL },
  resolved_model: { source: "category", provider: "deepseek", model_id: "deepseek-flash", display: MODEL },
  fallback_models: [],
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  cleanupProjects()
})

describe.skipIf(process.platform === "win32")("process task waits for host before showing running (#17620)", () => {
  test("#given a real senpi task host paused with SIGSTOP #when task B starts #then B stays pending waiting_for_host until SIGCONT lets the host accept B's session", async () => {
    // given
    const root = mkdtempSync(join(tmpdir(), "rhs-"))
    const home = join(root, "home")
    const agentDir = join(root, "agent")
    mkdirSync(home, { recursive: true })
    mkdirSync(agentDir, { recursive: true, mode: 0o700 })
    const providers = startHttpProviders({}, { holdModel: MODEL })
    writeFileSync(join(agentDir, "models.json"), providers.modelsJson)
    writeFileSync(
      join(agentDir, "auth.json"),
      JSON.stringify(
        Object.fromEntries(Object.keys(ENGINE_MODELS).map((name) => [name, { type: "api_key", key: "t" }])),
      ),
      { mode: 0o600 },
    )
    const host = await startSocketHost(root, {
      PATH: process.env["PATH"] ?? "",
      HOME: home,
      SENPI_CODING_AGENT_DIR: agentDir,
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    })
    let stopped = false
    const clients: HostSessionClient[] = []
    cleanups.push(async () => {
      if (stopped) {
        try {
          process.kill(host.pid, "SIGCONT")
        } catch (error) {
          void error
        }
        stopped = false
      }
      providers.release()
      for (const client of clients) await client.close().catch(() => undefined)
      await host.stop()
      providers.stop()
      removeTree(root)
    })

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
        socket: host.socket,
        shard: { kind: "p", key: "0000000000000000", ownerSessionId: PARENT_SESSION, inherited: false },
        root: "primary",
      }),
      ownHostSocket: () => undefined,
      insideHost: () => false,
      onNotice: () => undefined,
      shardEvents: {},
      ensureDaemon: () =>
        Promise.resolve({
          action: "reuse",
          reason: "compatible",
          socket: host.socket,
          pid: host.pid,
          reused: true,
          upgradeable: true,
        }),
    })
    const managed = createRpcManagedRunner(runner)
    const project = tempProject()
    const store = createTaskRecordStore(ownedTaskState(project))
    const manager = createTaskManager({
      store,
      runners: { "in-process": managed, process: managed },
      planner: () => ({ kind: "resolved", plan: PLAN }),
      config: settings({ default_concurrency: 2, max_depth: 1 }),
      cwd: project,
      destruction: { destroyResidentTask: async () => {} },
    })

    process.kill(host.pid, "SIGSTOP")
    stopped = true

    // when
    const started = await manager.start({
      prompt: "run task B",
      parent_session_id: PARENT_SESSION,
      depth: 1,
      execution_mode: "process",
      category: "quick",
      run_in_background: true,
      task_summary: "Task B",
    })
    if (started.kind !== "started") throw new Error(`expected started, got ${started.kind}`)
    const taskId = started.task_id
    await waitForCondition(() => store.load(taskId)?.launch_state === "waiting_for_host", "B enters waiting_for_host")

    const whileStopped = store.load(taskId)
    const stoppedOutput = await runTaskOutput(
      { manager, stateDir: store.stateDir, now: () => Date.now() },
      { task_id: taskId },
      PARENT_SESSION,
    )

    // then
    expect(whileStopped?.status).toBe("pending")
    expect(whileStopped?.launch_state).toBe("waiting_for_host")
    expect(whileStopped?.started_at).toBeUndefined()
    expect(whileStopped !== null ? launchPresentation(whileStopped) : undefined).toEqual({
      state: "waiting_for_host",
      label: "waiting for host",
    })
    expect(whileStopped !== null ? recordSummary(whileStopped) : undefined).toMatchObject({
      status: "pending",
      launch_state: "waiting_for_host",
    })
    expect(stoppedOutput.details).toMatchObject({
      kind: "status",
      snapshot: { status: "pending", launch_state: "waiting_for_host" },
    })
    expect(stoppedOutput.content[0]?.type === "text" ? stoppedOutput.content[0].text : "").toContain(
      "[waiting for host]",
    )

    // when
    process.kill(host.pid, "SIGCONT")
    stopped = false
    await manager.whenLaunched?.(taskId)
    await providers.held

    // then
    const afterContinue = store.load(taskId)
    expect(afterContinue?.status).toBe("running")
    expect(afterContinue?.launch_state).toBeUndefined()
    expect(afterContinue?.started_at).toBeDefined()
    expect(afterContinue?.host_session?.socket).toBe(host.socket)

    // when
    providers.release()
    const completed = await manager.waitFor(taskId)

    // then
    expect(completed.status).toBe("completed")
  })
})
