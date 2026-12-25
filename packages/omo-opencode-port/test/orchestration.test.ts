import { describe, expect, it } from "bun:test"
import type { HostClient, ToolContext, V1ToolDefinition } from "../src/kernel/host-types.ts"
import type { FeatureContext, StoragePort } from "../src/kernel/micro-feature.ts"
import { clampMaxConcurrent, createOrchestrationFeature, TaskLedger, type OrchestrationConfig, type SessionRunnerInput } from "../src/features/orchestration.ts"

class MemStorage implements StoragePort {
  readonly map = new Map<string, unknown>()
  async get(key: string): Promise<unknown> { return this.map.get(key) }
  async set(key: string, value: unknown): Promise<void> { this.map.set(key, value) }
  async delete(key: string): Promise<void> { this.map.delete(key) }
}
const client: HostClient = {
  session: { prompt: async () => ({}), promptAsync: async () => ({}), messages: async () => ({}), abort: async () => ({}) },
}
const toolCtx: ToolContext = { sessionID: "ses-1", ask: async () => undefined, abort: () => {} }
function makeCtx(storage: StoragePort, config: OrchestrationConfig, services = new Map<string, unknown>()): FeatureContext<OrchestrationConfig> {
  return {
    log: () => {}, location: { directory: "/tmp", worktree: "/tmp" }, options: {}, config, client, storage,
    paths: { agentDir: "/tmp", dataDir: "/tmp", projectDir: "/tmp" },
    injector: { inject: async () => ({ status: "dispatched" as const }), isActive: async () => false },
    services, deferStartupWork: () => {},
  }
}
async function call(tools: Record<string, V1ToolDefinition> | undefined, name: string, args: Record<string, unknown>): Promise<unknown> {
  const t = tools?.[name]
  if (!t) throw new Error(`missing tool ${name}`)
  return t.execute(args, toolCtx)
}
function rec(v: unknown): Record<string, unknown> {
  if (typeof v !== "object" || v === null) throw new Error(`expected object, got ${String(v)}`)
  return v as Record<string, unknown>
}
function getLedger(ctx: FeatureContext<OrchestrationConfig>): TaskLedger {
  const ledger = ctx.services.get("task-ledger") as TaskLedger | undefined
  if (!ledger) throw new Error("task-ledger service missing")
  return ledger
}
interface Deferred<T> { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void }
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
function must<T>(v: T | undefined, msg: string): T {
  if (v === undefined) throw new Error(msg)
  return v
}
async function flush(): Promise<void> { await new Promise((r) => setTimeout(r, 0)) }

describe("orchestration TaskLedger", () => {
  it("given a dependency chain and a session runner, when the dependency completes, then the dependent really executes next", async () => {
    // given
    const calls: SessionRunnerInput[] = []
    const ledger = new TaskLedger({
      maxConcurrent: 5,
      runner: { run: async (input) => { calls.push(input); return `done:${input.prompt}` } },
    })
    // when
    const a = ledger.create({ title: "A", prompt: "do a" })
    const b = ledger.create({ title: "B", prompt: "do b", dependsOn: [a.id] })
    // then: A is really in flight, B is gated on A (not yet called)
    expect(a.status).toBe("running")
    expect(b.status).toBe("queued")
    expect(calls.map((c) => c.prompt)).toEqual(["do a"])
    // when execution drains
    await ledger.whenIdle()
    // then both ran in order and completed with the runner result
    expect(calls.map((c) => c.prompt)).toEqual(["do a", "do b"])
    expect(ledger.get(a.id)).toMatchObject({ status: "completed", result: "done:do a" })
    expect(ledger.get(b.id)).toMatchObject({ status: "completed", result: "done:do b" })
  })

  it("given no session runner, when tasks are created and promoted, then they honestly stay queued (no fake running)", () => {
    const ledger = new TaskLedger({ maxConcurrent: 5 })
    const a = ledger.create({ title: "A", prompt: "do a" })
    const b = ledger.create({ title: "B", prompt: "do b", dependsOn: [a.id] })
    expect(a.status).toBe("queued")
    expect(b.status).toBe("queued")
    expect(ledger.promote()).toEqual([])
    expect(ledger.get(a.id)?.status).toBe("queued")
    // manual completion still does not fabricate execution for the dependent
    ledger.update(a.id, { status: "completed", result: "done a" })
    expect(ledger.get(b.id)?.status).toBe("queued")
    expect(ledger.promote()).toEqual([])
  })

  it("given maxConcurrent=2 and a deferred runner, when three independent tasks are created, then the third starts only when a slot frees", async () => {
    // given
    const pending = new Map<string, Deferred<string>>()
    const ledger = new TaskLedger({
      maxConcurrent: 2,
      runner: async (input) => { const d = deferred<string>(); pending.set(input.prompt, d); return d.promise },
    })
    // when
    const t1 = ledger.create({ title: "one", prompt: "p1" })
    ledger.create({ title: "two", prompt: "p2" })
    const t3 = ledger.create({ title: "three", prompt: "p3" })
    // then
    expect(ledger.list().filter((t) => t.status === "running")).toHaveLength(2)
    expect(t3.status).toBe("queued")
    expect([...pending.keys()]).toEqual(["p1", "p2"])
    // when the first execution finishes
    must(pending.get("p1"), "p1 pending").resolve("r1")
    await flush()
    // then the third task really starts
    expect(ledger.get(t1.id)).toMatchObject({ status: "completed", result: "r1" })
    expect(ledger.get(t3.id)?.status).toBe("running")
    expect(pending.has("p3")).toBe(true)
    must(pending.get("p2"), "p2 pending").resolve("r2")
    must(pending.get("p3"), "p3 pending").resolve("r3")
    await ledger.whenIdle()
    expect(ledger.list().every((t) => t.status === "completed")).toBe(true)
  })

  it("given out-of-range maxConcurrent, when clamped, then it stays within 1..16 with default 5", () => {
    expect(new TaskLedger({ maxConcurrent: 99 }).maxConcurrent).toBe(16)
    expect(new TaskLedger({ maxConcurrent: 0 }).maxConcurrent).toBe(1)
    expect(new TaskLedger().maxConcurrent).toBe(5)
    expect(clampMaxConcurrent(undefined)).toBe(5)
    expect(clampMaxConcurrent(3)).toBe(3)
  })

  it("given a running task, when it is cancelled, then a queued task really starts and the cancelled task stays cancelled when its runner later resolves", async () => {
    // given
    const pending = new Map<string, Deferred<string>>()
    const ledger = new TaskLedger({
      maxConcurrent: 1,
      runner: async (input) => { const d = deferred<string>(); pending.set(input.prompt, d); return d.promise },
    })
    const a = ledger.create({ title: "A", prompt: "a" })
    const b = ledger.create({ title: "B", prompt: "b" })
    expect(b.status).toBe("queued")
    // when
    const cancelled = ledger.cancel(a.id)
    // then B was promoted and its prompt really sent to the runner
    expect(cancelled.status).toBe("cancelled")
    expect(ledger.get(b.id)?.status).toBe("running")
    expect(pending.has("b")).toBe(true)
    // when the cancelled task's runner eventually resolves
    must(pending.get("a"), "a pending").resolve("late")
    await flush()
    // then cancellation is not overwritten by the late result
    expect(ledger.get(a.id)?.status).toBe("cancelled")
    must(pending.get("b"), "b pending").resolve("done b")
    await ledger.whenIdle()
    expect(ledger.get(b.id)).toMatchObject({ status: "completed", result: "done b" })
    expect(ledger.cancel(a.id).status).toBe("cancelled")
  })

  it("given a queued task, when it is cancelled, then it never executes after a slot frees", async () => {
    const pending = new Map<string, Deferred<string>>()
    const ledger = new TaskLedger({
      maxConcurrent: 1,
      runner: async (input) => { const d = deferred<string>(); pending.set(input.prompt, d); return d.promise },
    })
    const a = ledger.create({ title: "A", prompt: "a" })
    const b = ledger.create({ title: "B", prompt: "b" })
    ledger.cancel(b.id)
    must(pending.get("a"), "a pending").resolve("done a")
    await ledger.whenIdle()
    expect(ledger.get(b.id)?.status).toBe("cancelled")
    expect(pending.has("b")).toBe(false)
  })

  it("given running and queued tasks, when messages are sent, then only the running one gets steerDegraded", async () => {
    const pending = new Map<string, Deferred<string>>()
    const ledger = new TaskLedger({
      maxConcurrent: 1,
      runner: async (input) => { const d = deferred<string>(); pending.set(input.prompt, d); return d.promise },
    })
    const a = ledger.create({ title: "A", prompt: "a" })
    const b = ledger.create({ title: "B", prompt: "b" })
    const sentA = ledger.send(a.id, "steer please")
    const sentB = ledger.send(b.id, "wait for it")
    expect(sentA.steerDegraded).toBe(true)
    expect(sentA.messages).toEqual(["steer please"])
    expect(sentB.steerDegraded).toBe(false)
    expect(sentB.messages).toEqual(["wait for it"])
    expect(ledger.output(a.id)).toMatchObject({ id: a.id, status: "running", result: null, steerDegraded: true })
    must(pending.get("a"), "a pending").resolve("done a")
    await flush()
    must(pending.get("b"), "b pending").resolve("done b")
    await ledger.whenIdle()
  })

  it("given a rejecting runner, when a task executes, then it fails with the error and its dependent never runs", async () => {
    const calls: string[] = []
    const ledger = new TaskLedger({
      maxConcurrent: 5,
      runner: async (input) => { calls.push(input.prompt); if (input.prompt === "bad") throw new Error("boom"); return "ok" },
    })
    const a = ledger.create({ title: "A", prompt: "bad" })
    const b = ledger.create({ title: "B", prompt: "after", dependsOn: [a.id] })
    await ledger.whenIdle()
    expect(ledger.get(a.id)).toMatchObject({ status: "failed", result: "boom" })
    expect(ledger.get(b.id)?.status).toBe("queued")
    expect(calls).toEqual(["bad"])
  })

  it("given bare-function and execute-alias runners, when tasks execute, then result and sessionID are captured", async () => {
    const fnLedger = new TaskLedger({ runner: async () => ({ result: "fn done", sessionID: "ses-fn" }) })
    const t1 = fnLedger.create({ title: "F", prompt: "pf" })
    await fnLedger.whenIdle()
    expect(fnLedger.get(t1.id)).toMatchObject({ status: "completed", result: "fn done", sessionID: "ses-fn" })

    const objLedger = new TaskLedger({ runner: { execute: async () => ({ error: "alias failed" }) } })
    const t2 = objLedger.create({ title: "E", prompt: "pe" })
    await objLedger.whenIdle()
    expect(objLedger.get(t2.id)).toMatchObject({ status: "failed", result: "alias failed" })
  })

  it("given persisted running/completed records, when restored into a runnerless ledger, then running re-enters as queued and the id sequence continues", () => {
    const ledger = new TaskLedger()
    ledger.restore([
      { id: "task-7", title: "was running", prompt: "p7", status: "running", createdAt: 1, updatedAt: 2, dependsOn: [], messages: [], steerDegraded: false },
      { id: "task-8", title: "was done", prompt: "p8", status: "completed", result: "finished", createdAt: 1, updatedAt: 2, dependsOn: [], messages: [], steerDegraded: false },
      { id: 42, title: "malformed" },
      "junk",
    ])
    expect(ledger.get("task-7")?.status).toBe("queued")
    expect(ledger.get("task-8")).toMatchObject({ status: "completed", result: "finished" })
    expect(ledger.create({ title: "next", prompt: "pn" }).id).toBe("task-9")
  })

  it("given an unknown id, when updated, then it throws a not-found error", () => {
    const ledger = new TaskLedger()
    expect(() => ledger.update("nope", { status: "completed" })).toThrow("task not found: nope")
    expect(ledger.get("nope")).toBeUndefined()
  })
})

describe("orchestration feature tools", () => {
  it("given a fresh ledger without a session runner, when task_create runs, then the task stays queued and manual completion flows to task_output", async () => {
    // given
    const storage = new MemStorage()
    const reg = await createOrchestrationFeature().init(makeCtx(storage, { maxConcurrent: 2 }))
    const tools = reg.tools as Record<string, V1ToolDefinition> | undefined
    // when
    const created = rec(await call(tools, "task_create", { title: "ship", prompt: "do it" }))
    const id = String(created["id"])
    // then: no runner injected, so no fake running
    expect(created["status"]).toBe("queued")
    await call(tools, "task_update", { id, status: "completed", result: "shipped" })
    expect(rec(await call(tools, "task_output", { id }))["result"]).toBe("shipped")
    expect(rec(await call(tools, "task_list", {}))["tasks"]).toHaveLength(1)
    expect(rec(await call(tools, "task_get", { id: "missing" }))["error"]).toContain("not found")
  })

  it("given a session-runner service, when task_create runs, then the prompt really executes through the runner and completes persisted", async () => {
    // given
    const storage = new MemStorage()
    const calls: SessionRunnerInput[] = []
    const services = new Map<string, unknown>([["session-runner", {
      run: async (input: SessionRunnerInput) => { calls.push(input); return { result: `ran:${input.prompt}`, sessionID: "ses-runner" } },
    }]])
    const ctx = makeCtx(storage, { maxConcurrent: 2 }, services)
    const reg = await createOrchestrationFeature().init(ctx)
    const tools = reg.tools as Record<string, V1ToolDefinition> | undefined
    // when
    const created = rec(await call(tools, "task_create", { title: "ship", prompt: "do it" }))
    const id = String(created["id"])
    // then the runner really received the prompt
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ taskId: id, title: "ship", prompt: "do it" })
    expect(calls[0]?.signal).toBeInstanceOf(AbortSignal)
    // when execution settles and persistence flushes
    await getLedger(ctx).whenIdle()
    // then
    expect(rec(await call(tools, "task_output", { id }))).toMatchObject({ status: "completed", result: "ran:do it" })
    expect(rec(await call(tools, "task_get", { id }))["sessionID"]).toBe("ses-runner")
    const persisted = storage.map.get("orchestration:tasks") as Array<Record<string, unknown>>
    expect(persisted).toHaveLength(1)
    expect(persisted[0]).toMatchObject({ id, status: "completed", result: "ran:do it", sessionID: "ses-runner" })
  })

  it("given persisted storage without a runner, when a second feature instance inits, then tasks are restored as queued from ctx.storage", async () => {
    // given
    const storage = new MemStorage()
    const first = await createOrchestrationFeature().init(makeCtx(storage, { maxConcurrent: 1 }))
    const firstTools = first.tools as Record<string, V1ToolDefinition> | undefined
    await call(firstTools, "task_create", { title: "kept", prompt: "persist me" })
    expect((storage.map.get("orchestration:tasks") as Array<Record<string, unknown>>)[0]?.["status"]).toBe("queued")
    // when a new instance reads the same storage
    const second = await createOrchestrationFeature().init(makeCtx(storage, { maxConcurrent: 1 }))
    const secondTools = second.tools as Record<string, V1ToolDefinition> | undefined
    // then
    const list = rec(await call(secondTools, "task_list", {}))
    expect(list["tasks"]).toHaveLength(1)
    expect((list["tasks"] as Array<Record<string, unknown>>)[0]).toMatchObject({ title: "kept", prompt: "persist me", status: "queued" })
  })

  it("given a completed task persisted by a runner, when a second instance inits with a runner, then the task is restored completed and not re-executed", async () => {
    // given
    const storage = new MemStorage()
    const firstServices = new Map<string, unknown>([["session-runner", { run: async (input: SessionRunnerInput) => `ran:${input.prompt}` }]])
    const firstCtx = makeCtx(storage, { maxConcurrent: 1 }, firstServices)
    const first = await createOrchestrationFeature().init(firstCtx)
    await call(first.tools as Record<string, V1ToolDefinition> | undefined, "task_create", { title: "done once", prompt: "once" })
    await getLedger(firstCtx).whenIdle()
    // when a second instance reads the same storage with a fresh runner spy
    let secondCalls = 0
    const secondServices = new Map<string, unknown>([["session-runner", { run: async () => { secondCalls++; return "again" } }]])
    const secondCtx = makeCtx(storage, { maxConcurrent: 1 }, secondServices)
    const second = await createOrchestrationFeature().init(secondCtx)
    await getLedger(secondCtx).whenIdle()
    // then
    const list = rec(await call(second.tools as Record<string, V1ToolDefinition> | undefined, "task_list", {}))
    expect((list["tasks"] as Array<Record<string, unknown>>)[0]).toMatchObject({ title: "done once", status: "completed", result: "ran:once" })
    expect(secondCalls).toBe(0)
  })

  it("given a persisted running task, when a runnerless instance inits, then it is restored as queued rather than fake-running", async () => {
    // given
    const storage = new MemStorage()
    storage.map.set("orchestration:tasks", [
      { id: "task-3", title: "interrupted", prompt: "resume me", status: "running", createdAt: 1, updatedAt: 1, dependsOn: [], messages: [], steerDegraded: false },
    ])
    // when
    const reg = await createOrchestrationFeature().init(makeCtx(storage, { maxConcurrent: 1 }))
    const tools = reg.tools as Record<string, V1ToolDefinition> | undefined
    // then
    const list = rec(await call(tools, "task_list", {}))
    expect((list["tasks"] as Array<Record<string, unknown>>)[0]).toMatchObject({ title: "interrupted", status: "queued" })
  })

  it("given a persisted queued task, when an instance with a session runner inits, then the restored prompt really executes", async () => {
    // given
    const storage = new MemStorage()
    storage.map.set("orchestration:tasks", [
      { id: "task-4", title: "waiting", prompt: "run me", status: "queued", createdAt: 1, updatedAt: 1, dependsOn: [], messages: [], steerDegraded: false },
    ])
    const calls: SessionRunnerInput[] = []
    const services = new Map<string, unknown>([["session-runner", {
      run: async (input: SessionRunnerInput) => { calls.push(input); return `resumed:${input.prompt}` },
    }]])
    const ctx = makeCtx(storage, { maxConcurrent: 1 }, services)
    // when
    const reg = await createOrchestrationFeature().init(ctx)
    await getLedger(ctx).whenIdle()
    // then
    const tools = reg.tools as Record<string, V1ToolDefinition> | undefined
    expect(calls.map((c) => c.prompt)).toEqual(["run me"])
    expect(rec(await call(tools, "task_output", { id: "task-4" }))).toMatchObject({ status: "completed", result: "resumed:run me" })
  })

  it("given the session-runner service registered after init, when a new task is created, then previously queued tasks execute through it", async () => {
    // given
    const services = new Map<string, unknown>()
    const ctx = makeCtx(new MemStorage(), { maxConcurrent: 5 }, services)
    const reg = await createOrchestrationFeature().init(ctx)
    const tools = reg.tools as Record<string, V1ToolDefinition> | undefined
    const first = rec(await call(tools, "task_create", { title: "early", prompt: "first please" }))
    expect(first["status"]).toBe("queued")
    // when the runner appears in services and another task is created
    const calls: string[] = []
    services.set("session-runner", { run: async (input: SessionRunnerInput) => { calls.push(input.prompt); return `done:${input.prompt}` } })
    await call(tools, "task_create", { title: "late", prompt: "second please" })
    await getLedger(ctx).whenIdle()
    // then both queued-then-running tasks really executed, in creation order
    expect(calls).toEqual(["first please", "second please"])
    expect(rec(await call(tools, "task_output", { id: String(first["id"]) }))).toMatchObject({ status: "completed", result: "done:first please" })
  })

  it("given a deferred runner via tools, when task_send hits a truly running task, then steerDegraded is set", async () => {
    const d = deferred<string>()
    const services = new Map<string, unknown>([["session-runner", { run: async () => d.promise }]])
    const ctx = makeCtx(new MemStorage(), { maxConcurrent: 5 }, services)
    const reg = await createOrchestrationFeature().init(ctx)
    const tools = reg.tools as Record<string, V1ToolDefinition> | undefined
    const created = rec(await call(tools, "task_create", { title: "live", prompt: "running work" }))
    expect(created["status"]).toBe("running")
    const sent = rec(await call(tools, "task_send", { id: String(created["id"]), message: "adjust course" }))
    expect(sent["steerDegraded"]).toBe(true)
    expect(sent["messages"]).toEqual(["adjust course"])
    d.resolve("finished")
    await getLedger(ctx).whenIdle()
    expect(rec(await call(tools, "task_output", { id: String(created["id"]) }))).toMatchObject({ status: "completed", result: "finished" })
  })
})
