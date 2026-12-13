import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { RunnerError, type RpcRunnerSpec } from "@oh-my-opencode/senpi-task"

import { buildRespawnRunner, DEFAULT_RUNNER_FACTORIES, type RunnerBuildContext } from "./engine-runners"
import { buildContext, captureProcessStarts, rpcSpec } from "./engine-runners.test-support"

// omo#10378: a process child runs on the same engine, whose before_provider_request gate cannot stop every request
// without code-yeongyu/senpi#8465, so with task.allowedProviders set no process child is spawned or respawned on it.
// On an engine that refuses, the launch goes on and must carry the child's ancestry, which its gate keys on. The
// engine's capability is injected, so both sides run on every engine.

const restores: (() => void)[] = []

afterEach(() => {
  for (const restore of restores.splice(0)) restore()
})

function refusalCause(error: unknown): string | undefined {
  if (!RunnerError.is(error) || error.failure.kind !== "model_unavailable") return undefined
  return error.failure.cause instanceof Error ? error.failure.cause.name : undefined
}

function processContext(overrides: Partial<Omit<RunnerBuildContext, "settings">>): RunnerBuildContext {
  return buildContext({
    settings: { process_runner: "child-process" },
    resolveInheritedExtensions: () => Promise.resolve([]),
    ...overrides,
  })
}

const launches: readonly {
  readonly path: string
  readonly start: (build: RunnerBuildContext) => Promise<unknown>
}[] = [
  { path: "respawned", start: (build) => buildRespawnRunner(build).start(rpcSpec({ parent_session_id: "parent" })) },
  {
    path: "spawned fresh",
    start: (build) =>
      DEFAULT_RUNNER_FACTORIES.process(build).start({
        taskId: "st_characterize",
        cwd: "/project",
        stateDir: "/state/children/st_characterize",
        prompt: "characterize",
        depth: 1,
        parentSessionId: "parent",
        rootSessionId: "parent",
      }),
  },
]

describe("process runner on an engine that cannot refuse a provider request", () => {
  test.each(launches)(
    "#given task.allowedProviders #when a process child is $path #then it is refused before anything spawns",
    async ({ start }) => {
      // given
      const seen = captureProcessStarts(restores)
      const build = processContext({
        allowedProviders: () => ["opencodex"],
        engineRefusesProviderRequests: () => false,
      })

      // when
      const error = await start(build).catch((caught: unknown) => caught)

      // then
      expect(refusalCause(error)).toBe("DelegationRefusedEngineCannotEnforce")
      expect(seen).toEqual([])
    },
  )

  test.each(launches)(
    "#given no task.allowedProviders #when a process child is $path #then it reaches the spawn without an ancestry demand",
    async ({ start }) => {
      // given
      const seen = captureProcessStarts(restores)
      const build = processContext({ engineRefusesProviderRequests: () => false })

      // when
      await expect(start(build)).rejects.toThrow("stop before spawning")

      // then
      expect(seen.map((spec: RpcRunnerSpec) => spec.requireAncestry)).toEqual([undefined])
    },
  )
})

describe("process runner on an engine that refuses a provider request", () => {
  test.each(launches)(
    "#given task.allowedProviders #when a process child is $path #then the launch demands its ancestry",
    async ({ start }) => {
      // given
      const seen = captureProcessStarts(restores)
      const build = processContext({ allowedProviders: () => ["opencodex"], engineRefusesProviderRequests: () => true })

      // when
      await expect(start(build)).rejects.toThrow("stop before spawning")

      // then
      expect(seen.map((spec: RpcRunnerSpec) => spec.requireAncestry)).toEqual([true])
    },
  )
})

// LEAD read of #16403 (F2): a launch whose model sits outside task.allowedProviders is refused at the launch, not left to
// the child's own gate, which a child without the omo extension does not have.
describe("process runner launch under task.allowedProviders", () => {
  const unlisted = "opengateway/deepseek/deepseek-v4-pro"
  const modelLaunches: readonly {
    readonly path: string
    readonly start: (build: RunnerBuildContext, model: string) => Promise<unknown>
  }[] = [
    {
      path: "respawned",
      start: (build, model) => buildRespawnRunner(build).start(rpcSpec({ parent_session_id: "parent", model })),
    },
    {
      path: "spawned fresh",
      start: (build, model) =>
        DEFAULT_RUNNER_FACTORIES.process(build).start({
          taskId: "st_characterize",
          cwd: "/project",
          stateDir: "/state/children/st_characterize",
          prompt: "characterize",
          depth: 1,
          parentSessionId: "parent",
          rootSessionId: "parent",
          model,
        }),
    },
  ]

  test.each(modelLaunches)(
    "#given a model outside the list #when a process child is $path #then it is refused before anything spawns",
    async ({ start }) => {
      // given
      const seen = captureProcessStarts(restores)
      const build = processContext({ allowedProviders: () => ["opencodex"], engineRefusesProviderRequests: () => true })

      // when
      const error = await start(build, unlisted).catch((caught: unknown) => caught)

      // then
      expect(refusalCause(error)).toBe("ProviderRequestRefusedError")
      expect(seen).toEqual([])
    },
  )

  test.each(modelLaunches)(
    "#given a model on the list #when a process child is $path #then it reaches the spawn",
    async ({ start }) => {
      // given
      const seen = captureProcessStarts(restores)
      const build = processContext({ allowedProviders: () => ["opencodex"], engineRefusesProviderRequests: () => true })

      // when
      await expect(start(build, "opencodex/gpt-6")).rejects.toThrow("stop before spawning")

      // then
      expect(seen.map((spec: RpcRunnerSpec) => spec.model)).toEqual(["opencodex/gpt-6"])
    },
  )
})

// LEAD read of #16403: engine-runners.ts hands task.allowedProviders to the production per-child runner, which refuses a
// DAG-owned child (it runs without the omo extension, so without a gate of its own). Built through the real factory, so
// dropping that hand-off fails here. The parent's approval mode is read right after the refusal, so it stops the launch
// before anything spawns. No model: a named one would make the runner's model admission probe a real catalog.
describe("per-child process runner built by the engine", () => {
  test("#given task.allowedProviders #when a DAG-owned child starts #then it is refused before anything spawns", async () => {
    // given
    const root = mkdtempSync(join(tmpdir(), "engine-runners-dag-"))
    restores.push(() => rmSync(root, { recursive: true, force: true }))
    const taskId = "st_dagchild"
    mkdirSync(join(root, "tasks"), { recursive: true })
    writeFileSync(join(root, "tasks", `${taskId}.json`), JSON.stringify({ owner: { kind: "dag", runId: "run-1" } }))
    const reachedSpawn: string[] = []
    const build = processContext({
      allowedProviders: () => ["opencodex"],
      engineRefusesProviderRequests: () => true,
      parentPermission: {
        current: () => {
          reachedSpawn.push(taskId)
          throw new Error("stop before spawning")
        },
        onChange: () => () => {},
      },
    })

    // when
    const error = await DEFAULT_RUNNER_FACTORIES.process(build)
      .start({
        taskId,
        cwd: root,
        stateDir: join(root, "children", taskId),
        prompt: "work",
        depth: 1,
        parentSessionId: "parent",
        rootSessionId: "parent",
      })
      .catch((caught: unknown) => caught)

    // then
    expect(refusalCause(error)).toBe("DagChildUngated")
    expect(reachedSpawn).toEqual([])
  })
})
