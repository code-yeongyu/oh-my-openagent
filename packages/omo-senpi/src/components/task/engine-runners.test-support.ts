import { spyOn } from "bun:test"

import { OmoTaskSettingsSchema } from "@oh-my-opencode/omo-config-core"
import { RpcProcessRunner, type RpcRunnerSpec } from "@oh-my-opencode/senpi-task"

import type { RunnerBuildContext } from "./engine-runners"
import { TaskRuntimeContext } from "./runtime-context"

export function buildContext(
  overrides: Partial<Omit<RunnerBuildContext, "settings">> & { readonly settings?: Record<string, unknown> } = {},
): RunnerBuildContext {
  const { settings, ...rest } = overrides
  return {
    runtime: new TaskRuntimeContext("/project"),
    sharedParentTools: () => [],
    settings: OmoTaskSettingsSchema.parse(settings ?? {}),
    agentDir: "/agent",
    env: {},
    ...rest,
  }
}

export function rpcSpec(overrides: Partial<RpcRunnerSpec> = {}): RpcRunnerSpec {
  return {
    task_id: "st_characterize",
    cwd: "/project",
    state_dir: "/state/children/st_characterize",
    prompt: "characterize",
    depth: 1,
    root_session_id: "parent",
    ...overrides,
  }
}

/** Stubs the per-child process runner's start, which records each spec and rejects before anything spawns. */
export function captureProcessStarts(restores: (() => void)[]): RpcRunnerSpec[] {
  const seen: RpcRunnerSpec[] = []
  const stopped = new Error("stop before spawning")
  const start = spyOn(RpcProcessRunner.prototype, "start").mockImplementation((spec: RpcRunnerSpec) => {
    seen.push(spec)
    return Promise.reject(stopped)
  })
  restores.push(() => start.mockRestore())
  return seen
}
