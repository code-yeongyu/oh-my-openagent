import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { RunnerError } from "./in-process/runner-error"
import { RpcProcessRunner } from "./rpc-process"
import type { RpcRunnerSpec } from "./types"

// LEAD read of omo#16403 (F2): the per-child process runner drops the omo extension for a DAG-owned child, so that
// child has no before_provider_request gate. With task.allowedProviders set, such a launch is refused before it spawns.

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function childSpec(owner: "dag" | "session"): RpcRunnerSpec {
  const stateDir = mkdtempSync(join(tmpdir(), "rpc-allowed-"))
  roots.push(stateDir)
  const taskId = "st_dagchild"
  mkdirSync(join(stateDir, "tasks"), { recursive: true })
  mkdirSync(join(stateDir, "children", taskId), { recursive: true })
  const record = owner === "dag" ? { owner: { kind: "dag", runId: "run-1" } } : {}
  writeFileSync(join(stateDir, "tasks", `${taskId}.json`), JSON.stringify(record))
  return {
    task_id: taskId,
    cwd: stateDir,
    state_dir: join(stateDir, "children", taskId),
    prompt: "work",
    depth: 1,
    root_session_id: "parent",
    model: "opencodex/gpt-6",
    extensions: ["/omo/omo.js", "/provider/ext.js"],
  }
}

function runner(allowed: readonly string[] | undefined, spawned: string[]): RpcProcessRunner {
  return new RpcProcessRunner({
    modelAdmission: async () => {},
    allowedProviders: () => allowed,
    spawnChild: (descriptor) => {
      spawned.push(descriptor.command)
      throw new Error("stop at spawn")
    },
  })
}

describe("per-child process runner under task.allowedProviders", () => {
  test("#given the list set #when a DAG-owned child starts #then it is refused before anything spawns", async () => {
    const spawned: string[] = []
    const error = await runner(["opencodex"], spawned)
      .start(childSpec("dag"))
      .catch((caught: unknown) => caught)
    expect(RunnerError.is(error) && error.failure.kind).toBe("model_unavailable")
    expect(spawned).toEqual([])
  })

  test.each([
    ["the list set and an ordinary child", ["opencodex"], "session"],
    ["no list and a DAG-owned child", undefined, "dag"],
  ] as const)("#given %s #when it starts #then it reaches the spawn", async (_label, allowed, owner) => {
    const spawned: string[] = []
    await expect(runner(allowed, spawned).start(childSpec(owner))).rejects.toThrow("stop at spawn")
    expect(spawned).toHaveLength(1)
  })
})
