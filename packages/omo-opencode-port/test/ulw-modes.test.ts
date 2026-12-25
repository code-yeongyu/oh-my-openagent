import { describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TaskLedger } from "../src/features/orchestration.ts"
import { createUlwLoopFeature } from "../src/features/ulw-loop.ts"
import { createUlwExecuteFeature, createUlwResearchFeature } from "../src/features/ulw-modes.ts"
import type { HostClient } from "../src/kernel/host-types.ts"
import type { FeatureContext } from "../src/kernel/micro-feature.ts"

type Tool = { description: string; execute(args: Record<string, unknown>, ctx?: { sessionID: string }): Promise<unknown> }
function fakeCtx(projectDir: string): FeatureContext {
  const client: HostClient = {
    session: { prompt: async () => null, promptAsync: async () => null, messages: async () => null, abort: async () => null },
  }
  const data = new Map<string, unknown>()
  return {
    log: () => undefined,
    location: { directory: projectDir, worktree: projectDir },
    options: {},
    config: {},
    client,
    storage: {
      get: async (key: string) => data.get(key),
      set: async (key: string, value: unknown) => { data.set(key, value) },
      delete: async (key: string) => { data.delete(key) },
    },
    paths: { agentDir: join(projectDir, "agent"), dataDir: join(projectDir, "data"), projectDir },
    injector: { inject: async () => ({ status: "dispatched" as const }), isActive: async () => false },
    services: new Map<string, unknown>(),
    deferStartupWork: () => undefined,
  }
}
function asRec(v: unknown): Record<string, unknown> { return v as Record<string, unknown> }
function toolOf(reg: Record<string, unknown>, name: string): Tool {
  const tools = reg["tools"] as Record<string, Tool>
  return tools[name] as Tool
}

describe("createUlwExecuteFeature", () => {
  describe("#given ulw-loop and ulw-execute share one context", () => {
    describe("#when ulw_execute starts with an objective", () => {
      test("#then it really starts the loop ulw_loop then reads", async () => {
        const dir = await mkdtemp(join(tmpdir(), "ulw-modes-test-"))
        try {
          const ctx = fakeCtx(dir)
          const loopReg = await createUlwLoopFeature().init(ctx)
          const execReg = await createUlwExecuteFeature().init(ctx)
          const loopTool = toolOf(loopReg as unknown as Record<string, unknown>, "ulw_loop")
          const execTool = toolOf(execReg as unknown as Record<string, unknown>, "ulw_execute")
          const started = asRec(await execTool.execute({ objective: "ship the port" }, { sessionID: "ses-exec" }))
          expect(started["objective"]).toBe("ship the port")
          expect(started["status"]).toBe("in_progress")
          expect(started["started"]).toBe(true)
          expect(started["startedBy"]).toBe("ulw_execute")
          expect(started["via"]).toBe("service:ulw-loop")
          expect(started["checkpointPath"]).toBe(join(dir, ".omo", "ulw-loop", "ses-exec", "checkpoint.json"))
          const onDisk = asRec(JSON.parse(await readFile(join(dir, ".omo", "ulw-loop", "ses-exec", "checkpoint.json"), "utf8")) as unknown)
          expect(onDisk["objective"]).toBe("ship the port")
          expect(onDisk["status"]).toBe("in_progress")
          const mirrored = asRec(await ctx.storage.get("ulw-loop:ses-exec"))
          expect(mirrored["objective"]).toBe("ship the port")
          const status = asRec(await loopTool.execute({ action: "status" }, { sessionID: "ses-exec" }))
          expect(status["objective"]).toBe("ship the port")
          expect(status["status"]).toBe("in_progress")
          const checked = asRec(await loopTool.execute({ action: "checkpoint", note: "lane done", evidence: "bun test" }, { sessionID: "ses-exec" }))
          expect((checked["checkpoints"] as unknown[]).length).toBe(1)
        } finally {
          await rm(dir, { recursive: true, force: true })
        }
      })
    })
  })

  describe("#given ulw-execute without a registered ulw-loop service", () => {
    describe("#when ulw_execute starts", () => {
      test("#then the shared helpers still create the same checkpoint store", async () => {
        const dir = await mkdtemp(join(tmpdir(), "ulw-modes-test-"))
        try {
          const ctx = fakeCtx(dir)
          const execReg = await createUlwExecuteFeature().init(ctx)
          const execTool = toolOf(execReg as unknown as Record<string, unknown>, "ulw_execute")
          const started = asRec(await execTool.execute({ objective: "solo start" }, { sessionID: "ses-solo" }))
          expect(started["status"]).toBe("in_progress")
          expect(started["via"]).toBe("shared-checkpoint-helpers")
          const onDisk = asRec(JSON.parse(await readFile(join(dir, ".omo", "ulw-loop", "ses-solo", "checkpoint.json"), "utf8")) as unknown)
          expect(onDisk["objective"]).toBe("solo start")
          const loopReg = await createUlwLoopFeature().init(ctx)
          const loopTool = toolOf(loopReg as unknown as Record<string, unknown>, "ulw_loop")
          const status = asRec(await loopTool.execute({ action: "status" }, { sessionID: "ses-solo" }))
          expect(status["objective"]).toBe("solo start")
        } finally {
          await rm(dir, { recursive: true, force: true })
        }
      })
    })

    describe("#when ulw_execute is called without an objective", () => {
      test("#then it errors and creates no checkpoint file", async () => {
        const dir = await mkdtemp(join(tmpdir(), "ulw-modes-test-"))
        try {
          const ctx = fakeCtx(dir)
          const execReg = await createUlwExecuteFeature().init(ctx)
          const execTool = toolOf(execReg as unknown as Record<string, unknown>, "ulw_execute")
          const out = asRec(await execTool.execute({}, { sessionID: "ses-empty" }))
          expect(String(out["error"])).toContain("objective is required")
          let exists = true
          try {
            await readFile(join(dir, ".omo", "ulw-loop", "ses-empty", "checkpoint.json"), "utf8")
          } catch {
            exists = false
          }
          expect(exists).toBe(false)
        } finally {
          await rm(dir, { recursive: true, force: true })
        }
      })
    })
  })
})

describe("createUlwResearchFeature", () => {
  describe("#given a real task-ledger service in the services map", () => {
    describe("#when ulw_research fans out over 2 lanes", () => {
      test("#then one real ledger task is created per lane", async () => {
        const dir = await mkdtemp(join(tmpdir(), "ulw-modes-test-"))
        try {
          const ctx = fakeCtx(dir)
          const ledger = new TaskLedger()
          ctx.services.set("task-ledger", ledger)
          const reg = await createUlwResearchFeature().init(ctx)
          const tool = toolOf(reg as unknown as Record<string, unknown>, "ulw_research")
          const out = asRec(await tool.execute({ question: "which store wins?", lanes: 2 }, { sessionID: "ses-res" }))
          expect(out["mode"]).toBe("created")
          expect(out["created"]).toBe(true)
          expect(out["planOnly"]).toBe(false)
          const tasks = out["tasks"] as Array<Record<string, unknown>>
          expect(tasks).toHaveLength(2)
          expect(tasks.map((t) => t["id"])).toEqual(["task-1", "task-2"])
          expect(ledger.size).toBe(2)
          const listed = ledger.list()
          expect(listed.map((t) => t.title)).toEqual(["research-lane-1", "research-lane-2"])
          expect(listed[0]?.prompt).toContain("which store wins?")
          expect(listed[0]?.sessionID).toBe("ses-res")
          expect(["queued", "running"]).toContain(listed[0]?.status)
        } finally {
          await rm(dir, { recursive: true, force: true })
        }
      })
    })
  })

  describe("#given no task-ledger service", () => {
    describe("#when ulw_research is called", () => {
      test("#then it returns honestly labelled plan-only specs and creates nothing", async () => {
        const dir = await mkdtemp(join(tmpdir(), "ulw-modes-test-"))
        try {
          const ctx = fakeCtx(dir)
          const reg = await createUlwResearchFeature().init(ctx)
          const tool = toolOf(reg as unknown as Record<string, unknown>, "ulw_research")
          const out = asRec(await tool.execute({ question: "what exists?" }, { sessionID: "ses-res" }))
          expect(out["mode"]).toBe("plan-only")
          expect(out["planOnly"]).toBe(true)
          expect(out["created"]).toBe(false)
          expect(out["tasks"]).toEqual([])
          expect((out["lanes"] as unknown[]).length).toBe(3)
          expect(String(out["reason"])).toContain("task-ledger")
          expect(String(out["reason"])).toContain("no research tasks were created")
          expect(ctx.services.has("task-ledger")).toBe(false)
        } finally {
          await rm(dir, { recursive: true, force: true })
        }
      })
    })
  })

  describe("#given a task-ledger whose create throws", () => {
    describe("#when ulw_research fans out", () => {
      test("#then it reports failure per lane instead of faking created tasks", async () => {
        const dir = await mkdtemp(join(tmpdir(), "ulw-modes-test-"))
        try {
          const ctx = fakeCtx(dir)
          ctx.services.set("task-ledger", {
            create: () => { throw new Error("ledger boom") },
          })
          const reg = await createUlwResearchFeature().init(ctx)
          const tool = toolOf(reg as unknown as Record<string, unknown>, "ulw_research")
          const out = asRec(await tool.execute({ question: "q?", lanes: 2 }, { sessionID: "ses-res" }))
          expect(out["mode"]).toBe("failed")
          expect(out["created"]).toBe(false)
          expect(out["tasks"]).toEqual([])
          expect(String(out["error"])).toContain("ledger boom")
          expect((out["errors"] as unknown[]).length).toBe(2)
        } finally {
          await rm(dir, { recursive: true, force: true })
        }
      })
    })
  })
})
