// given / when / then
import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ToolContext, V1ToolDefinition } from "../src/kernel/host-types.ts"
import type { FeatureContext, MicroFeature, PromptGatePort } from "../src/kernel/micro-feature.ts"
import { createBoulderFeature, createGoalFeature } from "../src/features/goal-boulder.ts"
import { createFakeHost } from "../src/testing/fake-host.ts"
import { MicroFeatureRegistry } from "../src/kernel/composer.ts"
import { createV2PluginDef, type V2Context } from "../src/kernel/v2-adapter.ts"

type Handler = (...args: unknown[]) => Promise<unknown>
type InjectCall = { sessionID: string; role?: "system" | "user"; text: string; marker?: string; source: string }

const tempDirs: string[] = []

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function tempProjectDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "omo-port-goal-boulder-"))
  tempDirs.push(dir)
  return dir
}

type InjectStatus = "dispatched" | "failed" | "skipped-active"

function fakeInjector(statuses: InjectStatus[] = []): PromptGatePort & { calls: InjectCall[] } {
  const calls: InjectCall[] = []
  const queued = [...statuses]
  return {
    calls,
    async inject(input) { calls.push(input); const status: InjectStatus = queued.shift() ?? "dispatched"; return { status } },
    async isActive() { return false },
  }
}

interface FakeCtx {
  ctx: FeatureContext
  store: Map<string, unknown>
  injector: PromptGatePort & { calls: InjectCall[] }
}

function fakeCtx(projectDir: string, injectorStatuses: InjectStatus[] = [], config: Record<string, unknown> = {}): FakeCtx {
  const store = new Map<string, unknown>()
  const injector = fakeInjector(injectorStatuses)
  const ctx: FeatureContext = {
    log: () => undefined,
    location: { directory: projectDir, worktree: projectDir },
    options: {},
    config,
    client: createFakeHost(),
    storage: {
      async get(key) { return store.get(key) },
      async set(key, value) { store.set(key, value) },
      async delete(key) { store.delete(key) },
    },
    paths: { agentDir: join(projectDir, "agent"), dataDir: join(projectDir, "data"), projectDir },
    injector,
    services: new Map(),
    deferStartupWork: () => undefined,
  }
  return { ctx, store, injector }
}

function toolCtx(sessionID: string): ToolContext {
  return { sessionID, async ask() { return {} }, abort: () => undefined }
}
function needTool(tools: Record<string, V1ToolDefinition>, name: string): V1ToolDefinition {
  const tool = tools[name]
  if (!tool) throw new Error(`${name} missing`)
  return tool
}

function toolsOf(registration: { tools?: Record<string, unknown> }): Record<string, V1ToolDefinition> {
  if (!registration.tools) throw new Error("registration has no tools")
  return registration.tools as Record<string, V1ToolDefinition>
}

function goalField(result: unknown, key: string): unknown {
  return typeof result === "object" && result !== null ? (result as Record<string, unknown>)[key] : undefined
}

function goalRecord(result: unknown): Record<string, unknown> {
  const goal = goalField(result, "goal")
  if (typeof goal !== "object" || goal === null) throw new Error("result has no goal record")
  return goal as Record<string, unknown>
}

describe("goal tools", () => {
  describe("#given storage keyed by session #when create, update and get run #then the goal round-trips through storage", () => {
    test("#then create_goal stores under goal:<sessionID> and get_goal reads it back", async () => {
      const { ctx, store } = fakeCtx(await tempProjectDir())
      const tools = toolsOf(await createGoalFeature().init(ctx))
      const createGoal = needTool(tools, "create_goal")
      const getGoal = needTool(tools, "get_goal")
      const created = await createGoal.execute({ objective: "Ship the port", id: "g1" }, toolCtx("s1"))
      const fetched = await getGoal.execute({}, toolCtx("s1"))
      expect(goalRecord(created)["objective"]).toBe("Ship the port")
      expect(goalRecord(created)["status"]).toBe("active")
      expect(store.has("goal:s1")).toBe(true)
      expect(goalRecord(fetched)["objective"]).toBe("Ship the port")
      expect(goalRecord(fetched)["id"]).toBe("g1")
    })

    test("#then update_goal changes objective and status and get_goal reflects the update", async () => {
      const { ctx } = fakeCtx(await tempProjectDir())
      const tools = toolsOf(await createGoalFeature().init(ctx))
      const createGoal = needTool(tools, "create_goal")
      const updateGoal = needTool(tools, "update_goal")
      const getGoal = needTool(tools, "get_goal")
      await createGoal.execute({ objective: "Ship the port", id: "g1" }, toolCtx("s1"))
      const updated = await updateGoal.execute({ objective: "Ship the port and verify it", status: "paused" }, toolCtx("s1"))
      const fetched = await getGoal.execute({}, toolCtx("s1"))
      expect(goalRecord(updated)["objective"]).toBe("Ship the port and verify it")
      expect(goalRecord(updated)["status"]).toBe("paused")
      expect(goalRecord(fetched)["objective"]).toBe("Ship the port and verify it")
      expect(goalRecord(fetched)["status"]).toBe("paused")
      expect(goalField(fetched, "ok")).toBe(true)
    })

    test("#then get_goal for a session without a goal returns a typed miss, and update_goal does the same", async () => {
      const { ctx } = fakeCtx(await tempProjectDir())
      const tools = toolsOf(await createGoalFeature().init(ctx))
      const getGoal = needTool(tools, "get_goal")
      const updateGoal = needTool(tools, "update_goal")
      const fetched = await getGoal.execute({}, toolCtx("nope"))
      const updated = await updateGoal.execute({ status: "active" }, toolCtx("nope"))
      expect(goalField(fetched, "ok")).toBe(false)
      expect(goalField(fetched, "goal")).toBeNull()
      expect(goalField(updated, "ok")).toBe(false)
    })
  })

  describe("#given an active goal in storage #when session.idle events arrive #then the goal resume marker is injected exactly once", () => {
    async function goalWithIdleHandler(sessionID: string, injectorStatuses: InjectStatus[] = []): Promise<{ handler: Handler; injector: FakeCtx["injector"]; tools: Record<string, V1ToolDefinition> }> {
      const fake = fakeCtx(await tempProjectDir(), injectorStatuses)
      const registration = await createGoalFeature().init(fake.ctx)
      const tools = toolsOf(registration)
      const createGoal = needTool(tools, "create_goal")
      await createGoal.execute({ objective: "Finish the migration", id: "g9" }, toolCtx(sessionID))
      const hook = registration.hooks?.find((h) => h.slot === "event")
      if (!hook) throw new Error("no event hook registered")
      return { handler: hook.handler as Handler, injector: fake.injector, tools }
    }
    const idleEvent = (sessionID: string) => ({ event: { type: "session.idle", sessionID } })

    test("#then two idle events inject goal-resume-<id> once with the objective in the text", async () => {
      const { handler, injector } = await goalWithIdleHandler("s-idle")
      await handler({ event: { type: "session.idle", sessionID: "s-idle" } })
      await handler({ event: { type: "session.idle", sessionID: "s-idle" } })
      expect(injector.calls).toHaveLength(1)
      expect(injector.calls[0]?.sessionID).toBe("s-idle")
      expect(injector.calls[0]?.marker).toBe("goal-resume-g9")
      expect(injector.calls[0]?.text).toContain("Finish the migration")
    })

    test("#then a non-idle event and an idle event for a session without a goal inject nothing", async () => {
      const { handler, injector } = await goalWithIdleHandler("s-idle")
      await handler({ event: { type: "session.updated", sessionID: "s-idle" } })
      await handler({ event: { type: "session.idle", sessionID: "s-other" } })
      expect(injector.calls).toHaveLength(0)
    })

    test("#then concurrent idle events collapse to a single gate injection", async () => {
      const { handler, injector } = await goalWithIdleHandler("s-idle")
      await Promise.all([handler(idleEvent("s-idle")), handler(idleEvent("s-idle")), handler(idleEvent("s-idle"))])
      expect(injector.calls).toHaveLength(1)
    })

    test("#then updating the goal re-arms idle resume for the new goal state", async () => {
      const { handler, injector, tools } = await goalWithIdleHandler("s-idle")
      await handler(idleEvent("s-idle"))
      await handler(idleEvent("s-idle"))
      expect(injector.calls).toHaveLength(1)
      await needTool(tools, "update_goal").execute({ objective: "Finish the migration and verify", status: "active" }, toolCtx("s-idle"))
      await handler(idleEvent("s-idle"))
      await handler(idleEvent("s-idle"))
      expect(injector.calls).toHaveLength(2)
      expect(injector.calls[1]?.text).toContain("Finish the migration and verify")
    })

    test("#then completing and recreating the goal re-arms idle resume instead of staying suppressed", async () => {
      const { handler, injector, tools } = await goalWithIdleHandler("s-idle")
      await handler(idleEvent("s-idle"))
      expect(injector.calls).toHaveLength(1)
      await needTool(tools, "update_goal").execute({ status: "complete" }, toolCtx("s-idle"))
      await handler(idleEvent("s-idle"))
      expect(injector.calls).toHaveLength(1)
      const recreated = await needTool(tools, "create_goal").execute({ objective: "Finish the migration", id: "g9" }, toolCtx("s-idle"))
      expect(goalRecord(recreated)["status"]).toBe("active")
      await handler(idleEvent("s-idle"))
      await handler(idleEvent("s-idle"))
      expect(injector.calls).toHaveLength(2)
    })

    test("#then a paused goal injects nothing on idle and unpausing re-arms resume for the new state", async () => {
      const { handler, injector, tools } = await goalWithIdleHandler("s-idle")
      await needTool(tools, "update_goal").execute({ status: "paused" }, toolCtx("s-idle"))
      await handler(idleEvent("s-idle"))
      await handler(idleEvent("s-idle"))
      expect(injector.calls).toHaveLength(0)
      await needTool(tools, "update_goal").execute({ status: "active" }, toolCtx("s-idle"))
      await handler(idleEvent("s-idle"))
      await handler(idleEvent("s-idle"))
      expect(injector.calls).toHaveLength(1)
      expect(injector.calls[0]?.sessionID).toBe("s-idle")
    })

    test("#then a V2-shaped idle event (data.sessionID, envelope id is not the session) injects once for that session", async () => {
      const { handler, injector } = await goalWithIdleHandler("s-idle")
      await handler({ event: { id: "evt-1", created: 1, type: "session.idle", data: { sessionID: "s-idle" } } })
      await handler({ event: { id: "evt-2", created: 2, type: "session.idle", data: { sessionID: "s-idle" } } })
      expect(injector.calls).toHaveLength(1)
      expect(injector.calls[0]?.sessionID).toBe("s-idle")
      expect(injector.calls[0]?.marker).toBe("goal-resume-g9")
    })

    test("#then a skipped-active gate result releases the claim so the next idle retries once", async () => {
      const { handler, injector } = await goalWithIdleHandler("s-idle", ["skipped-active", "dispatched"])
      await handler(idleEvent("s-idle"))
      await handler(idleEvent("s-idle"))
      await handler(idleEvent("s-idle"))
      expect(injector.calls).toHaveLength(2)
    })

    test("#then a failed gate result releases the claim so the next idle retries once", async () => {
      const { handler, injector } = await goalWithIdleHandler("s-idle", ["failed", "dispatched"])
      await handler(idleEvent("s-idle"))
      await handler(idleEvent("s-idle"))
      await handler(idleEvent("s-idle"))
      expect(injector.calls).toHaveLength(2)
    })
  })
})

describe("boulder tools", () => {
  describe("#given a project directory #when boulder_status and boulder_set_todos run #then .omo/boulder.json round-trips on disk", () => {
    test("#then boulder_status creates the file with an empty todo list when missing", async () => {
      const projectDir = await tempProjectDir()
      const { ctx } = fakeCtx(projectDir)
      const tools = toolsOf(await createBoulderFeature().init(ctx))
      const status = needTool(tools, "boulder_status")
      const result = await status.execute({}, toolCtx("s1"))
      const onDisk: unknown = JSON.parse(await readFile(join(projectDir, ".omo", "boulder.json"), "utf8"))
      expect(goalField(result, "todos")).toEqual([])
      expect(goalField(result, "count")).toBe(0)
      expect(onDisk).toEqual({ todos: [] })
    })

    test("#then boulder_set_todos persists todos that boulder_status reads back from disk", async () => {
      const projectDir = await tempProjectDir()
      const { ctx } = fakeCtx(projectDir)
      const tools = toolsOf(await createBoulderFeature().init(ctx))
      const status = needTool(tools, "boulder_status")
      const setTodos = needTool(tools, "boulder_set_todos")
      const todos = [{ title: "first", done: true }, { title: "second", done: false }]
      const written = await setTodos.execute({ todos }, toolCtx("s1"))
      const result = await status.execute({}, toolCtx("s1"))
      const onDisk: unknown = JSON.parse(await readFile(join(projectDir, ".omo", "boulder.json"), "utf8"))
      expect(goalField(written, "todos")).toEqual(todos)
      expect(goalField(result, "todos")).toEqual(todos)
      expect(onDisk).toEqual({ todos })
    })

    test("#then concurrent boulder writes are atomic: readers never see partial JSON and no temp files remain", async () => {
      const projectDir = await tempProjectDir()
      const { ctx } = fakeCtx(projectDir)
      const tools = toolsOf(await createBoulderFeature().init(ctx))
      const setTodos = needTool(tools, "boulder_set_todos")
      const status = needTool(tools, "boulder_status")
      const boulderPath = join(projectDir, ".omo", "boulder.json")
      let writesSettled = false
      let tornReads = 0
      const poll = (async () => {
        while (!writesSettled) {
          try {
            JSON.parse(await readFile(boulderPath, "utf8"))
          } catch (err) {
            if (err instanceof SyntaxError) tornReads++
          }
        }
      })()
      await Promise.all(Array.from({ length: 8 }, (_, index) =>
        setTodos.execute({ todos: [{ title: `todo-${index}`, body: "x".repeat(50_000) }] }, toolCtx("s1"))))
      writesSettled = true
      await poll
      expect(tornReads).toBe(0)
      expect(await readdir(join(projectDir, ".omo"))).toEqual(["boulder.json"])
      const result = await status.execute({}, toolCtx("s1"))
      expect(goalField(result, "count")).toBe(1)
    })

    test("#then boulder_set_todos rejects a non-array todos argument without writing", async () => {
      const { ctx } = fakeCtx(await tempProjectDir())
      const tools = toolsOf(await createBoulderFeature().init(ctx))
      const setTodos = needTool(tools, "boulder_set_todos")
      const result = await setTodos.execute({ todos: "not-an-array" }, toolCtx("s1"))
      expect(goalField(result, "ok")).toBe(false)
    })
  })
})

describe("boulder tool.definition overrides", () => {
  describe("#given toolDescriptionOverrides config #when the tool.definition handler runs #then only configured boulder tool descriptions change", () => {
    test("#then the configured boulder_set_todos description is replaced while parameters, unconfigured boulder tools, and foreign tools stay untouched", async () => {
      // given
      const { ctx } = fakeCtx(await tempProjectDir(), [], {
        toolDescriptionOverrides: {
          boulder_set_todos: "OVERRIDE-MARKER replaced set-todos description",
          create_goal: "foreign marker must not apply here",
        },
      })
      const registration = await createBoulderFeature().init(ctx)
      const hook = registration.hooks?.find((h) => h.slot === "tool.definition")
      if (!hook) throw new Error("no tool.definition hook registered")
      const handler = hook.handler as Handler
      // when
      const setTodosOut: Record<string, unknown> = { description: "original set-todos", parameters: { type: "object" } }
      await handler({ toolID: "boulder_set_todos" }, setTodosOut)
      const statusOut: Record<string, unknown> = { description: "original status", parameters: { type: "object" } }
      await handler({ toolID: "boulder_status" }, statusOut)
      const foreignOut: Record<string, unknown> = { description: "original goal", parameters: { type: "object" } }
      await handler({ toolID: "create_goal" }, foreignOut)
      // then
      expect(setTodosOut).toEqual({ description: "OVERRIDE-MARKER replaced set-todos description", parameters: { type: "object" } })
      expect(statusOut).toEqual({ description: "original status", parameters: { type: "object" } })
      expect(foreignOut).toEqual({ description: "original goal", parameters: { type: "object" } })
    })

    test("#then overrides from the plugin options section apply when durable config has none", async () => {
      // given
      const { ctx } = fakeCtx(await tempProjectDir())
      ctx.options = { boulder: { toolDescriptionOverrides: { boulder_set_todos: "OPTS-MARKER description" } } }
      const registration = await createBoulderFeature().init(ctx)
      const hook = registration.hooks?.find((h) => h.slot === "tool.definition")
      if (!hook) throw new Error("no tool.definition hook registered")
      const out: Record<string, unknown> = { description: "original", parameters: {} }
      // when
      await (hook.handler as Handler)({ toolID: "boulder_set_todos" }, out)
      // then
      expect(out["description"]).toBe("OPTS-MARKER description")
    })

    test("#then with no override map no tool.definition hook registers and built-in descriptions stay original", async () => {
      // given / when
      const { ctx } = fakeCtx(await tempProjectDir())
      const registration = await createBoulderFeature().init(ctx)
      const tools = toolsOf(registration)
      // then
      expect(registration.hooks?.find((h) => h.slot === "tool.definition")).toBeUndefined()
      expect(needTool(tools, "boulder_set_todos").description).toBe("Replace the todo list in <project>/.omo/boulder.json.")
    })

    test("#then the V2 baking path registers the overridden description with the host editor", async () => {
      // given
      const projectDir = await tempProjectDir()
      const added: Array<{ name: string; description: string }> = []
      const ctx: V2Context = {
        location: { directory: projectDir },
        options: {},
        tool: {
          async transform(cb) {
            cb({
              namespace() {},
              add(t) { added.push({ name: t.name, description: t.description }) },
            })
            return { dispose() {} }
          },
        },
      }
      const def = createV2PluginDef({
        id: "omo-opencode-port",
        registry: new MicroFeatureRegistry([createBoulderFeature()] as unknown as MicroFeature[]),
        directory: projectDir,
        durableConfig: { boulder: { toolDescriptionOverrides: { boulder_set_todos: "BAKED-MARKER set-todos description" } } },
        announce: () => undefined,
      })
      // when
      const cleanup = await def.setup(ctx)
      try {
        // then (baked at registration: configured tool overridden, other boulder tool original)
        expect(added.find((t) => t.name === "boulder_set_todos")?.description).toBe("BAKED-MARKER set-todos description")
        expect(added.find((t) => t.name === "boulder_status")?.description).toBe(
          "Read boulder state from <project>/.omo/boulder.json (created with an empty todo list when missing).",
        )
      } finally {
        await cleanup()
      }
    })
  })
})
