import { afterEach, describe, expect, test } from "bun:test"

import { RunnerError } from "@oh-my-opencode/senpi-task"

import { buildRespawnRunner } from "./engine-runners"
import { buildContext, captureProcessStarts, rpcSpec } from "./engine-runners.test-support"

// omo#10378: a process child runs on the same engine, whose before_provider_request gate cannot stop every request
// without code-yeongyu/senpi#8465, so with task.allowedProviders set no process child is spawned or respawned on it.
// Skipped once the loaded engine can refuse a request itself.
const engineRefuses = typeof Reflect.get(await import("@code-yeongyu/senpi"), "isProviderRequestRefusal") === "function"

const restores: (() => void)[] = []

afterEach(() => {
  for (const restore of restores.splice(0)) restore()
})

function refusalCause(error: unknown): string | undefined {
  if (!RunnerError.is(error) || error.failure.kind !== "model_unavailable") return undefined
  return error.failure.cause instanceof Error ? error.failure.cause.name : undefined
}

describe.skipIf(engineRefuses)("process runner on an engine that cannot refuse a provider request", () => {
  test("#given task.allowedProviders #when a process child is respawned #then it is refused before anything spawns", async () => {
    // given
    const seen = captureProcessStarts(restores)
    const runner = buildRespawnRunner(
      buildContext({
        settings: { process_runner: "child-process" },
        allowedProviders: () => ["opencodex"],
        resolveInheritedExtensions: () => Promise.resolve([]),
      }),
    )

    // when
    const error = await runner.start(rpcSpec()).catch((caught: unknown) => caught)

    // then
    expect(refusalCause(error)).toBe("DelegationRefusedEngineCannotEnforce")
    expect(seen).toEqual([])
  })

  test("#given no task.allowedProviders #when a process child is respawned #then it reaches the spawn", async () => {
    // given
    const seen = captureProcessStarts(restores)
    const runner = buildRespawnRunner(
      buildContext({
        settings: { process_runner: "child-process" },
        resolveInheritedExtensions: () => Promise.resolve([]),
      }),
    )

    // when
    await expect(runner.start(rpcSpec())).rejects.toThrow("stop before spawning")

    // then
    expect(seen).toHaveLength(1)
  })
})
