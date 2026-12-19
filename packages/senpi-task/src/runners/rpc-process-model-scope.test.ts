import type { ChildProcess } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"

import type { ChildScopedModel } from "../child-model-scope"
import { RunnerError } from "./in-process/runner-error"
import { spawnFakeChild } from "./rpc/__fixtures__/spawn-fake"
import { terminateRpcChild } from "./rpc/terminate"
import { RpcProcessRunner } from "./rpc-process"
import type { RpcRunnerSpec } from "./types"

// A per-child process under task.allowedProviders takes its model scope over its own RPC pipe before its first prompt,
// and only the scope its engine reports back counts (senpi's own client drops a refused set_scoped_models).

const children: ChildProcess[] = []
const runners: RpcProcessRunner[] = []
const tmpDirs: string[] = []

afterEach(async () => {
  await Promise.all(runners.splice(0).map((runner) => runner.settleTeardowns()))
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) await terminateRpcChild(child, { sigkillDelayMs: 200 })
  }
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "senpi-task-rpc-scope-"))
  tmpDirs.push(dir)
  return dir
}

const SCOPE = [
  { model: { provider: "opencodex", id: "gpt-6" } },
  { model: { provider: "opencodex", id: "mini" } },
] as unknown as readonly ChildScopedModel[]

function spec(overrides: Partial<RpcRunnerSpec> = {}): RpcRunnerSpec {
  return { task_id: "st_scope", cwd: process.cwd(), state_dir: tempDir(), prompt: "hello", ...overrides }
}

function engine(scopedModels?: "refuse" | "drop"): {
  readonly runner: RpcProcessRunner
  commands(): Array<{ readonly type: string; readonly models?: readonly ChildScopedModel[] }>
} {
  const log = join(tempDir(), "commands.jsonl")
  const runner = new RpcProcessRunner({
    modelAdmission: async () => {},
    spawnChild: (descriptor) => {
      const child = spawnFakeChild({
        ...descriptor.env,
        FAKE_COMMAND_LOG: log,
        ...(scopedModels === undefined ? {} : { FAKE_SCOPED_MODELS: scopedModels }),
      })
      children.push(child)
      return child
    },
  })
  runners.push(runner)
  return {
    runner,
    commands: () =>
      readFileSync(log, "utf8")
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line)),
  }
}

const SCOPE_STEPS = new Set(["set_scoped_models", "get_state", "prompt"])

describe("a process child's model scope under task.allowedProviders", () => {
  test("#given a scope #when the child starts #then the engine holds it before the first prompt", async () => {
    // given
    const child = engine()

    // when
    await child.runner.start(spec({ scopedModels: SCOPE }))

    // then
    const steps = child.commands().filter((command) => SCOPE_STEPS.has(command.type))
    expect(steps.map((command) => command.type)).toEqual(["set_scoped_models", "get_state", "prompt"])
    expect(steps[0]?.models).toEqual([...SCOPE])
  })

  test("#given no scope #when the child starts #then no scope is sent", async () => {
    // given
    const child = engine()

    // when
    await child.runner.start(spec())

    // then
    expect(child.commands().map((command) => command.type)).not.toContain("set_scoped_models")
  })

  test.each(["refuse", "drop"] as const)(
    "#given an engine that would %s the scope #when the child starts #then it fails closed and the prompt is never sent",
    async (mode) => {
      // given
      const child = engine(mode)

      // when
      const error = await child.runner.start(spec({ scopedModels: SCOPE })).catch((caught: unknown) => caught)

      // then
      const cause = RunnerError.is(error) ? error.failure.cause : undefined
      expect(cause instanceof Error ? cause.name : undefined).toBe("ChildModelScopeNotAppliedError")
      expect(child.commands().map((command) => command.type)).not.toContain("prompt")
    },
  )
})
