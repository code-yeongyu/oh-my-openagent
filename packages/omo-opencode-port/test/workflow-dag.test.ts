import { describe, expect, test } from "bun:test"
import { DagEngine, createWorkflowDagFeature, fingerprint, type WorkflowDagFeatureDeps } from "../src/features/workflow-dag.ts"
import type { HostClient } from "../src/kernel/host-types.ts"
import type { FeatureContext } from "../src/kernel/micro-feature.ts"

type Tool = { description: string; execute(args: Record<string, unknown>, ctx?: { sessionID: string }): Promise<unknown> }
function makeCtx(sharedData?: Map<string, unknown>): { ctx: FeatureContext; data: Map<string, unknown>; services: Map<string, unknown> } {
  const data = sharedData ?? new Map<string, unknown>()
  const services = new Map<string, unknown>()
  const client: HostClient = { session: { prompt: async () => null, promptAsync: async () => null, messages: async () => null, abort: async () => null } }
  const ctx: FeatureContext = {
    log: () => undefined,
    location: { directory: "/tmp/proj", worktree: "/tmp/proj" },
    options: {},
    config: {},
    client,
    storage: {
      get: async (key: string) => data.get(key),
      set: async (key: string, value: unknown) => { data.set(key, value) },
      delete: async (key: string) => { data.delete(key) },
    },
    paths: { agentDir: "/tmp/agent", dataDir: "/tmp/data", projectDir: "/tmp/proj" },
    injector: { inject: async () => ({ status: "dispatched" as const }), isActive: async () => false },
    services,
    deferStartupWork: () => undefined,
  }
  return { ctx, data, services }
}
async function toolOf(ctx: FeatureContext): Promise<Tool> {
  const reg = await createWorkflowDagFeature().init(ctx); return reg.tools?.["workflow"] as Tool }
function asRec(v: unknown): Record<string, unknown> { return v as Record<string, unknown> }
function nodesOf(out: Record<string, unknown>): Array<Record<string, unknown>> {
  return asRec(out["snapshot"])["nodes"] as Array<Record<string, unknown>> }
function countsOf(out: Record<string, unknown>): Record<string, unknown> { return asRec(asRec(out["snapshot"])["counts"]) }
function ids(nodes: Array<Record<string, unknown>>): string[] { return nodes.map((n) => String(n["id"])) }

describe("DagEngine", () => {
  describe("#given a chain a->b->c plus independent d", () => {
    const chain = (): DagEngine =>
      new DagEngine([{ id: "a" }, { id: "b", dependsOn: ["a"] }, { id: "c", dependsOn: ["b"] }, { id: "d" }])
    describe("#when readyNodes is read before and after completions", () => {
      test("#then only pending nodes whose deps completed are ready, in dep order", () => {
        const engine = chain()
        expect(engine.readyNodes().map((n) => n.id)).toEqual(["a", "d"])
        engine.complete("a")
        expect(engine.readyNodes().map((n) => n.id)).toEqual(["b", "d"])
        engine.complete("b")
        expect(engine.readyNodes().map((n) => n.id)).toEqual(["c", "d"])
        expect(engine.snapshot().counts).toEqual({ pending: 2, running: 0, completed: 2, failed: 0, cancelled: 0 })
      })
    })
  })

  describe("#given a chain a->b->c and a completed outsider x", () => {
    describe("#when cancel(a) runs", () => {
      test("#then the cascade cancels every dependent but preserves completed nodes", () => {
        const engine = new DagEngine([{ id: "a" }, { id: "b", dependsOn: ["a"] }, { id: "c", dependsOn: ["b"] }, { id: "x" }])
        engine.complete("x")
        engine.cancel("a")
        const byId = new Map(engine.snapshot().nodes.map((n) => [n.id, n.status]))
        expect(byId.get("a")).toBe("cancelled")
        expect(byId.get("b")).toBe("cancelled")
        expect(byId.get("c")).toBe("cancelled")
        expect(byId.get("x")).toBe("completed")
        expect(engine.snapshot().counts.cancelled).toBe(3)
        expect(engine.readyNodes()).toEqual([])
      })
    })
  })

  describe("#given failed and blocked nodes", () => {
    describe("#when retry is called", () => {
      test("#then attempts increment and a node returns to pending only once its deps completed", () => {
        const engine = new DagEngine([{ id: "a" }, { id: "b", dependsOn: ["a"] }])
        engine.fail("a")
        expect(engine.retry("a")?.attempts).toBe(1)
        expect(engine.getNode("a")?.status).toBe("pending")
        engine.fail("a")
        expect(engine.retry("a")?.attempts).toBe(2)
        engine.cancel("b")
        expect(engine.retry("b")?.attempts).toBe(1)
        expect(engine.getNode("b")?.status).toBe("cancelled")
        engine.complete("a")
        expect(engine.retry("b")?.status).toBe("pending")
        expect(engine.retry("b")?.attempts).toBe(2)
        engine.complete("b")
        expect(engine.retry("b")?.attempts).toBe(2)
        expect(engine.getNode("b")?.status).toBe("completed")
      })
    })
  })

  describe("#given the same definition written with different key order", () => {
    describe("#when fingerprint hashes it", () => {
      test("#then the sha256 is identical; a changed value differs", () => {
        const left: unknown = { nodes: [{ id: "b", dependsOn: ["a"], label: "B" }], policy: { wave: 1, cap: 2 } }
        const right: unknown = { policy: { cap: 2, wave: 1 }, nodes: [{ label: "B", dependsOn: ["a"], id: "b" }] }
        expect(fingerprint(left)).toBe(fingerprint(right))
        expect(fingerprint(left)).toMatch(/^[0-9a-f]{64}$/)
        expect(DagEngine.fingerprint(left)).toBe(fingerprint(left))
        expect(fingerprint({ a: 1 })).not.toBe(fingerprint({ a: 2 }))
      })
    })
  })

  describe("#given three independent nodes and a chain", () => {
    describe("#when runNext(maxConcurrent) admits work", () => {
      test("#then the single-admission cap promotes at most the free slots and never a blocked node", () => {
        const engine = new DagEngine([{ id: "a" }, { id: "b" }, { id: "c" }])
        expect(engine.runNext(1).map((n) => n.id)).toEqual(["a"])
        expect(engine.runNext(1)).toEqual([])
        expect(engine.snapshot().counts.running).toBe(1)
        engine.complete("a")
        expect(engine.runNext(1).map((n) => n.id)).toEqual(["b"])
        const wide = new DagEngine([{ id: "a" }, { id: "b" }, { id: "c" }])
        expect(wide.runNext(2).map((n) => n.id)).toEqual(["a", "b"])
        const blocked = new DagEngine([{ id: "a" }, { id: "b", dependsOn: ["a"] }])
        expect(blocked.runNext(2).map((n) => n.id)).toEqual(["a"])
        expect(blocked.getNode("b")?.status).toBe("pending")
      })
    })
  })

  describe("#given cyclic, self-dependent and missing-dependency graphs", () => {
    describe("#when validate runs", () => {
      test("#then each defect is reported and a sound graph reports nothing", () => {
        expect(new DagEngine([{ id: "a" }, { id: "b", dependsOn: ["a"] }]).validate()).toEqual([])
        expect(new DagEngine([{ id: "a", dependsOn: ["b"] }, { id: "b", dependsOn: ["a"] }]).validate()).toContain("dependency cycle: a -> b -> a")
        expect(new DagEngine([{ id: "a", dependsOn: ["a"] }]).validate()).toContain("node a depends on itself")
        expect(new DagEngine([{ id: "a", dependsOn: ["ghost"] }]).validate()).toContain("node a depends on missing node ghost")
      })
    })
  })

  describe("#given a snapshot with attempts and a prompt", () => {
    describe("#when fromSnapshot restores it", () => {
      test("#then status, attempts and prompt survive; malformed input yields undefined", () => {
        const engine = new DagEngine([{ id: "a", prompt: "do a", dependsOn: [] }, { id: "b", dependsOn: ["a"] }])
        engine.fail("a"); engine.retry("a")
        const restored = DagEngine.fromSnapshot(JSON.parse(JSON.stringify(engine.snapshot())) as unknown)
        expect(restored?.getNode("a")).toMatchObject({ status: "pending", attempts: 1, prompt: "do a" })
        expect(restored?.getNode("b")?.status).toBe("pending")
        expect(DagEngine.fromSnapshot("nope")).toBeUndefined()
        expect(DagEngine.fromSnapshot({ nodes: "nope" })).toBeUndefined()
      })
    })
  })
})

describe("createWorkflowDagFeature", () => {
  test("#then it claims the workflow tool, /dag command and dag-engine service", () => {
    const feature = createWorkflowDagFeature()
    expect(feature.name).toBe("workflow-dag")
    expect(feature.provides).toEqual(["dag-engine"])
    expect(feature.claims).toEqual({ tools: ["workflow"], commands: ["/dag"] })
  })

  describe("#given a started workflow w1 (host without session.create, a ready, b pending on a)", () => {
    describe("#when user-only ops run without __userConfirmed", () => {
      test("#then each returns the refusal error and mutates nothing; confirmed ops then apply", async () => {
        const { ctx, data, services } = makeCtx()
        const tool = await toolOf(ctx)
        const call = async (args: Record<string, unknown>): Promise<Record<string, unknown>> =>
          asRec(await tool.execute(args, { sessionID: "s1" }))
        const started = await call({
          action: "start", workflowId: "w1",
          nodes: [{ id: "a" }, { id: "b", dependsOn: ["a"] }],
        })
        expect(started["promoted"]).toEqual(["a"])
        expect(started["execution"]).toBe("session-runner")
        expect(countsOf(started)).toMatchObject({ running: 0, pending: 1, failed: 1 })
        const startedExecuted = started["executed"] as Array<Record<string, unknown>>
        expect(startedExecuted[0]?.["nodeId"]).toBe("a")
        expect(startedExecuted[0]?.["status"]).toBe("failed")
        expect(String(startedExecuted[0]?.["error"])).toContain("cannot create child sessions")
        const refused = { error: "user-only operation refused" }
        expect(await call({ action: "send", workflowId: "w1", nodeId: "b", message: "hi" })).toEqual(refused)
        expect(await call({ action: "guide", workflowId: "w1", nodeId: "b", message: "hi" })).toEqual(refused)
        expect(await call({ action: "amend", workflowId: "w1", addNodes: [{ id: "c" }] })).toEqual(refused)
        expect(await call({ action: "cancel_node", workflowId: "w1", nodeId: "b" })).toEqual(refused)
        expect(await call({ action: "cancel", workflowId: "w1", nodeId: "b" })).toEqual(refused)
        const after = await call({ action: "snapshot", workflowId: "w1" })
        expect(ids(nodesOf(after))).toEqual(["a", "b"])
        expect(countsOf(after)).toMatchObject({ running: 0, pending: 1, failed: 1, cancelled: 0 })
        const sent = await call({ action: "send", workflowId: "w1", nodeId: "b", message: "hi", __userConfirmed: true })
        expect(sent["mode"]).toBe("guidance")
        const amended = await call({ action: "amend", workflowId: "w1", __userConfirmed: true, addNodes: [{ id: "c", dependsOn: ["b"] }] })
        expect(ids(nodesOf(amended))).toEqual(["a", "b", "c"])
        const cancelled = await call({ action: "cancel_node", workflowId: "w1", nodeId: "b", __userConfirmed: true })
        expect(countsOf(cancelled)).toMatchObject({ running: 0, pending: 0, failed: 1, cancelled: 2 })
        const persisted = data.get("workflow-dag/w1")
        expect(typeof persisted).toBe("string")
        const snap = asRec(JSON.parse(String(persisted)) as unknown)
        expect((snap["nodes"] as unknown[]).length).toBe(3)
        expect(services.get("workflow-dag:w1")).toBeInstanceOf(DagEngine)
        expect(services.get("dag-engine")).toBeInstanceOf(Map)
      })
    })
  })

  describe("#given a workflow driven through services and attach", () => {
    describe("#when nodes complete outside the tool and wait/attach/list run", () => {
      test("#then retry, admission, settled wait and list reflect the shared engine", async () => {
        const { ctx, services } = makeCtx()
        const tool = await toolOf(ctx)
        const call = async (args: Record<string, unknown>): Promise<Record<string, unknown>> =>
          asRec(await tool.execute(args, { sessionID: "s1" }))
        await call({ action: "start", workflowId: "w2", nodes: [{ id: "x" }, { id: "y", dependsOn: ["x"] }] })
        const engine = services.get("workflow-dag:w2") as DagEngine
        engine.fail("x")
        const retried = await call({ action: "retry", workflowId: "w2", nodeId: "x" })
        expect(asRec(retried["node"])["attempts"]).toBe(1)
        expect(asRec(retried["node"])["status"]).toBe("failed")
        const waiting = await call({ action: "wait", workflowId: "w2" })
        expect(waiting["settled"]).toBe(false)
        engine.complete("x")
        const attached = await call({ action: "attach", workflowId: "w2" })
        expect(attached["promoted"]).toEqual(["y"])
        expect(attached["execution"]).toBe("session-runner")
        expect(countsOf(attached)).toMatchObject({ completed: 1, failed: 1, pending: 0, running: 0 })
        engine.complete("y")
        const settled = await call({ action: "wait", workflowId: "w2" })
        expect(settled["settled"]).toBe(true)
        const listed = await call({ action: "list" })
        const workflows = listed["workflows"] as Array<Record<string, unknown>>
        expect(workflows.map((w) => w["workflowId"])).toEqual(["w2"])
        expect(await call({ action: "snapshot", workflowId: "nope" })).toMatchObject({ error: "workflow not found" })
      })
    })
  })

  describe("#given no externally registered session-runner and a host client without session.create", () => {
    describe("#when a workflow starts", () => {
      test("#then the default runner fails the ready node with an explicit reason instead of leaving it pending", async () => {
        const { ctx } = makeCtx()
        const tool = await toolOf(ctx)
        const started = asRec(await tool.execute({ action: "start", workflowId: "wp", nodes: [{ id: "a" }, { id: "b", dependsOn: ["a"] }] }, { sessionID: "s1" }))
        expect(started["promoted"]).toEqual(["a"])
        expect(started["execution"]).toBe("session-runner")
        const executed = started["executed"] as Array<Record<string, unknown>>
        expect(executed).toHaveLength(1)
        expect(executed[0]).toMatchObject({ nodeId: "a", status: "failed" })
        expect(String(executed[0]?.["error"])).toContain("cannot create child sessions")
        expect(countsOf(started)).toMatchObject({ pending: 1, failed: 1, running: 0 })
      })
    })
  })

  describe("#given a session-runner function service", () => {
    describe("#when a chain starts", () => {
      test("#then each admitted node executes in dependency order and completes", async () => {
        const { ctx, services } = makeCtx()
        const seen: Array<Record<string, unknown>> = []
        services.set("session-runner", async (req: Record<string, unknown>) => { seen.push(req); return { status: "completed", output: `ok-${String(req["nodeId"])}` } })
        const tool = await toolOf(ctx)
        const started = asRec(await tool.execute({
          action: "start", workflowId: "wr",
          nodes: [{ id: "a", label: "Alpha", prompt: "do alpha" }, { id: "b", label: "Beta", prompt: "do beta", dependsOn: ["a"] }],
        }, { sessionID: "s1" }))
        expect(started["execution"]).toBe("session-runner")
        expect(started["promoted"]).toEqual(["a", "b"])
        expect(seen.map((r) => r["prompt"])).toEqual(["do alpha", "do beta"])
        expect(seen.map((r) => r["nodeId"])).toEqual(["a", "b"])
        const executed = started["executed"] as Array<Record<string, unknown>>
        expect(executed.map((e) => [e["nodeId"], e["status"], e["output"]])).toEqual([["a", "completed", "ok-a"], ["b", "completed", "ok-b"]])
        expect(countsOf(started)).toMatchObject({ completed: 2, pending: 0, running: 0 })
      })
    })
  })

  describe("#given a session-runner object whose run fails one node", () => {
    describe("#when an independent node and a dependent are started", () => {
      test("#then the failed node fails, its dependent stays pending, the independent node completes", async () => {
        const { ctx, services } = makeCtx()
        services.set("session-runner", { run: async (req: { nodeId: string }) => req.nodeId === "a" ? { status: "failed", error: "boom" } : { status: "completed" } })
        const tool = await toolOf(ctx)
        const started = asRec(await tool.execute({
          action: "start", workflowId: "wf", maxConcurrent: 1,
          nodes: [{ id: "a" }, { id: "b", dependsOn: ["a"] }, { id: "c" }],
        }, { sessionID: "s1" }))
        const executed = started["executed"] as Array<Record<string, unknown>>
        expect(executed.map((e) => [e["nodeId"], e["status"]])).toEqual([["a", "failed"], ["c", "completed"]])
        expect(executed[0]?.["error"]).toBe("boom")
        expect(countsOf(started)).toMatchObject({ failed: 1, completed: 1, pending: 1 })
        expect(ids(nodesOf(started))).toEqual(["a", "b", "c"])
      })
    })
  })

  describe("#given a session-runner that throws and one that reports running", () => {
    describe("#when nodes execute", () => {
      test("#then a throw fails only that node and a running report leaves the node running", async () => {
        const first = makeCtx()
        first.services.set("session-runner", { executeNode: async () => { throw new Error("runner down") } })
        const toolA = await toolOf(first.ctx)
        const failedRun = asRec(await toolA.execute({ action: "start", workflowId: "wt", nodes: [{ id: "a" }] }, { sessionID: "s1" }))
        expect(countsOf(failedRun)).toMatchObject({ failed: 1 })
        expect((failedRun["executed"] as Array<Record<string, unknown>>)[0]).toMatchObject({ nodeId: "a", status: "failed", error: "runner down" })
        const second = makeCtx()
        let calls = 0
        second.services.set("session-runner", async () => { calls += 1; return { status: "running", sessionID: "sess-1" } })
        const toolB = await toolOf(second.ctx)
        const runningRun = asRec(await toolB.execute({ action: "start", workflowId: "wrun", nodes: [{ id: "a" }] }, { sessionID: "s1" }))
        expect(countsOf(runningRun)).toMatchObject({ running: 1 })
        const waited = asRec(await toolB.execute({ action: "wait", workflowId: "wrun" }, { sessionID: "s1" }))
        expect(waited["settled"]).toBe(false)
        expect(calls).toBe(1)
      })
    })
  })

  describe("#given a runner that fails first and succeeds on retry", () => {
    describe("#when retry runs after the flip", () => {
      test("#then the retried node executes through the runner and completes", async () => {
        const { ctx, services } = makeCtx()
        let failing = true
        services.set("session-runner", async () => failing ? { status: "failed", error: "no" } : { status: "completed" })
        const tool = await toolOf(ctx)
        const call = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => asRec(await tool.execute(args, { sessionID: "s1" }))
        const started = await call({ action: "start", workflowId: "wretry", nodes: [{ id: "a" }] })
        expect(countsOf(started)).toMatchObject({ failed: 1 })
        failing = false
        const retried = await call({ action: "retry", workflowId: "wretry", nodeId: "a" })
        expect(retried["execution"]).toBe("session-runner")
        expect(asRec(retried["node"])).toMatchObject({ attempts: 1, status: "completed" })
        expect(countsOf(retried)).toMatchObject({ completed: 1, failed: 0 })
      })
    })
  })

  describe("#given a cyclic definition and a persisted workflow", () => {
    describe("#when start refuses the cycle and a fresh feature instance loads storage", () => {
      test("#then the cycle is invalid_definition without persisting, and the persisted workflow rehydrates", async () => {
        const { ctx, data } = makeCtx()
        const tool = await toolOf(ctx)
        const call = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => asRec(await tool.execute(args, { sessionID: "s1" }))
        const cyclic = await call({ action: "start", workflowId: "wcyc", nodes: [{ id: "a", dependsOn: ["b"] }, { id: "b", dependsOn: ["a"] }] })
        expect(cyclic["error"]).toBe("invalid_definition")
        expect(cyclic["validation"]).toEqual(["dependency cycle: a -> b -> a"])
        expect(await call({ action: "snapshot", workflowId: "wcyc" })).toMatchObject({ error: "workflow not found" })
        await call({ action: "start", workflowId: "wkeep", nodes: [{ id: "a" }, { id: "b", dependsOn: ["a"] }] })
        await call({ action: "cancel_node", workflowId: "wkeep", nodeId: "b", __userConfirmed: true })
        const amendCycle = await call({ action: "amend", workflowId: "wkeep", __userConfirmed: true, addNodes: [{ id: "z", dependsOn: ["z"] }] })
        expect(amendCycle["error"]).toBe("invalid_definition")
        const fresh = makeCtx(data)
        const freshTool = await toolOf(fresh.ctx)
        const restored = asRec(await freshTool.execute({ action: "snapshot", workflowId: "wkeep" }, { sessionID: "s2" }))
        expect(ids(nodesOf(restored))).toEqual(["a", "b"])
        expect(countsOf(restored)).toMatchObject({ failed: 1, cancelled: 1 })
      })
    })
  })
})

type InjectInput = Parameters<FeatureContext["injector"]["inject"]>[0]
interface CreatedBody {
  title: string
  parentID?: string
  model?: { providerID?: string; id: string; variant?: string }
}
interface HostFakeOptions {
  create?: ((input: { body: CreatedBody }) => Promise<unknown>) | null
  get?: (input: { path: { id: string } }) => Promise<unknown>
  messages?: (input: { path: { id: string } }) => Promise<unknown>
  inject?: (input: InjectInput) => Promise<{ status: "dispatched" | "skipped-active" | "skipped-duplicate" | "failed"; restored?: boolean; error?: string }>
}
interface HostFake {
  ctx: FeatureContext
  services: Map<string, unknown>
  createdTitles: string[]
  createdBodies: CreatedBody[]
  getCalls: string[]
  logs: Array<{ msg: string; meta?: Record<string, unknown> }>
  injected: Array<{ sessionID: string; text: string; source: string }>
  messageCalls: string[]
  sleepCalls: number[]
  rawPrompts: string[]
  sleep: (ms: number) => Promise<void>
}
function finishedMessages(): unknown {
  return [{ info: { role: "assistant", finish: "stop", time: { completed: 42 } }, parts: [{ type: "text", text: "done" }] }]
}
function makeHostCtx(opts: HostFakeOptions = {}): HostFake {
  const services = new Map<string, unknown>()
  const data = new Map<string, unknown>()
  const createdTitles: string[] = []
  const createdBodies: CreatedBody[] = []
  const getCalls: string[] = []
  const logs: Array<{ msg: string; meta?: Record<string, unknown> }> = []
  const injected: Array<{ sessionID: string; text: string; source: string }> = []
  const messageCalls: string[] = []
  const sleepCalls: number[] = []
  const rawPrompts: string[] = []
  const sleep = async (ms: number): Promise<void> => { sleepCalls.push(ms) }
  let seq = 0
  const createImpl = opts.create ?? (async (): Promise<unknown> => { seq += 1; return { id: `child-${seq}` } })
  const messagesImpl = opts.messages ?? (async (): Promise<unknown> => finishedMessages())
  const injectImpl = opts.inject ?? (async (): Promise<{ status: "dispatched" }> => ({ status: "dispatched" as const }))
  const session: Record<string, unknown> = {
    prompt: async (): Promise<unknown> => { rawPrompts.push("prompt"); throw new Error("raw session.prompt must not be used by workflow-dag") },
    promptAsync: async (): Promise<unknown> => { rawPrompts.push("promptAsync"); throw new Error("raw session.promptAsync must not be used by workflow-dag") },
    messages: async (input: { path: { id: string } }): Promise<unknown> => { messageCalls.push(input.path.id); return messagesImpl(input) },
    abort: async (): Promise<unknown> => null,
  }
  if (opts.create !== null) {
    session["create"] = async (input: { body: CreatedBody }): Promise<unknown> => {
      createdTitles.push(input.body.title)
      createdBodies.push({ ...input.body })
      return createImpl(input)
    }
  }
  if (opts.get !== undefined) {
    const getImpl = opts.get
    session["get"] = async (input: { path: { id: string } }): Promise<unknown> => {
      getCalls.push(input.path.id)
      return getImpl(input)
    }
  }
  const client = { session } as unknown as HostClient
  const ctx: FeatureContext = {
    log: (msg: string, meta?: Record<string, unknown>) => { logs.push({ msg, ...(meta ? { meta } : {}) }) },
    location: { directory: "/tmp/proj", worktree: "/tmp/proj" },
    options: {},
    config: {},
    client,
    storage: {
      get: async (key: string) => data.get(key),
      set: async (key: string, value: unknown) => { data.set(key, value) },
      delete: async (key: string) => { data.delete(key) },
    },
    paths: { agentDir: "/tmp/agent", dataDir: "/tmp/data", projectDir: "/tmp/proj" },
    injector: {
      inject: async (input: InjectInput) => {
        injected.push({ sessionID: input.sessionID, text: input.text, source: input.source })
        return injectImpl(input)
      },
      isActive: async () => false,
    },
    services,
    deferStartupWork: () => undefined,
  }
  return { ctx, services, createdTitles, createdBodies, getCalls, logs, injected, messageCalls, sleepCalls, rawPrompts, sleep }
}
async function hostTool(fake: HostFake, deps: WorkflowDagFeatureDeps = {}): Promise<Tool> {
  const reg = await createWorkflowDagFeature({ sleep: fake.sleep, ...deps }).init(fake.ctx)
  return reg.tools?.["workflow"] as Tool
}

describe("createWorkflowDagFeature default session-runner", () => {
  describe("#given no external runner and a host that can create, inject and report a finished assistant message", () => {
    describe("#when a single-node workflow starts with a workflow-level prompt context", () => {
      test("#then the node completes through a created child session and the gate, never a raw prompt", async () => {
        const fake = makeHostCtx({
          create: async () => ({ data: { id: "child-a" } }),
          messages: async () => ({ data: [{ info: { role: "assistant", finish: "stop" }, parts: [{ type: "text", text: "alpha done" }] }] }),
        })
        const tool = await hostTool(fake)
        const started = asRec(await tool.execute(
          { action: "start", workflowId: "wa", prompt: "workspace context", nodes: [{ id: "a", label: "Alpha", prompt: "do alpha" }] },
          { sessionID: "parent-1" },
        ))
        expect(started["execution"]).toBe("session-runner")
        expect(started["promoted"]).toEqual(["a"])
        expect(countsOf(started)).toMatchObject({ completed: 1, pending: 0, running: 0, failed: 0 })
        const executed = started["executed"] as Array<Record<string, unknown>>
        expect(executed[0]).toMatchObject({ nodeId: "a", status: "completed", sessionID: "child-a", output: "alpha done" })
        expect(fake.createdTitles).toEqual(["workflow-dag: Alpha"])
        expect(fake.injected).toEqual([{ sessionID: "child-a", text: "workspace context\n\ndo alpha", source: "workflow-dag" }])
        expect(fake.messageCalls).toEqual(["child-a"])
        expect(fake.rawPrompts).toEqual([])
      })
    })
  })

  describe("#given a chain a->b and an independent node c on a host with doubly wrapped results", () => {
    describe("#when start runs with high maxConcurrent", () => {
      test("#then a and c run first, then the promoted b, all completing in dependency order", async () => {
        const fake = makeHostCtx({
          messages: async () => ({ data: { data: finishedMessages() } }),
        })
        const tool = await hostTool(fake)
        const started = asRec(await tool.execute({
          action: "start", workflowId: "wb", maxConcurrent: 10,
          nodes: [
            { id: "a", label: "Alpha", prompt: "do a" },
            { id: "b", label: "Beta", prompt: "do b", dependsOn: ["a"] },
            { id: "c", label: "Gamma", prompt: "do c" },
          ],
        }, { sessionID: "parent-1" }))
        expect(started["execution"]).toBe("session-runner")
        expect(started["promoted"]).toEqual(["a", "c", "b"])
        const executed = started["executed"] as Array<Record<string, unknown>>
        expect(executed.map((e) => e["nodeId"])).toEqual(["a", "c", "b"])
        expect(executed.map((e) => e["status"])).toEqual(["completed", "completed", "completed"])
        expect(countsOf(started)).toMatchObject({ completed: 3, pending: 0, failed: 0 })
        expect(fake.injected.map((i) => i.text)).toEqual(["do a", "do c", "do b"])
        expect(fake.createdTitles).toEqual(["workflow-dag: Alpha", "workflow-dag: Gamma", "workflow-dag: Beta"])
        expect(fake.rawPrompts).toEqual([])
      })
    })
  })

  describe("#given a host client without session.create", () => {
    describe("#when a workflow starts", () => {
      test("#then the ready node fails with an explicit cannot-create reason and is never left pending or faked complete", async () => {
        const fake = makeHostCtx({ create: null })
        const tool = await hostTool(fake)
        const started = asRec(await tool.execute({
          action: "start", workflowId: "wc",
          nodes: [{ id: "a", label: "Alpha", prompt: "do a" }, { id: "b", label: "Beta", prompt: "do b", dependsOn: ["a"] }],
        }, { sessionID: "parent-1" }))
        expect(started["execution"]).toBe("session-runner")
        expect(started["promoted"]).toEqual(["a"])
        const executed = started["executed"] as Array<Record<string, unknown>>
        expect(executed).toHaveLength(1)
        expect(executed[0]).toMatchObject({ nodeId: "a", status: "failed" })
        expect(String(executed[0]?.["error"])).toContain("cannot create child sessions")
        expect(String(executed[0]?.["error"])).toContain("task-ledger service absent or unusable")
        expect(countsOf(started)).toMatchObject({ failed: 1, pending: 1, completed: 0, running: 0 })
        expect(nodesOf(started).find((n) => n["id"] === "a")?.["status"]).toBe("failed")
        expect(fake.injected).toEqual([])
        expect(fake.messageCalls).toEqual([])
      })
    })
  })

  describe("#given a prompt gate that reports skipped-active with restored state", () => {
    describe("#when a workflow starts", () => {
      test("#then the node fails naming the gate status and restored flag, and the child is never polled", async () => {
        const fake = makeHostCtx({
          inject: async () => ({ status: "skipped-active" as const, restored: true }),
        })
        const tool = await hostTool(fake)
        const started = asRec(await tool.execute({
          action: "start", workflowId: "wd",
          nodes: [{ id: "a", label: "Alpha", prompt: "do a" }],
        }, { sessionID: "parent-1" }))
        expect(countsOf(started)).toMatchObject({ failed: 1, completed: 0, pending: 0 })
        const executed = started["executed"] as Array<Record<string, unknown>>
        expect(executed[0]).toMatchObject({ nodeId: "a", status: "failed", sessionID: "child-1" })
        expect(String(executed[0]?.["error"])).toContain("skipped-active")
        expect(String(executed[0]?.["error"])).toContain("restored=true")
        expect(fake.messageCalls).toEqual([])
      })
    })
  })

  describe("#given a child session whose assistant message never finishes", () => {
    describe("#when the poll budget is exhausted through the injected sleep", () => {
      test("#then drive returns with the node failed as outcome_unknown instead of hanging", async () => {
        const fake = makeHostCtx({
          messages: async () => [{ info: { role: "assistant" }, parts: [{ type: "text", text: "still working" }] }],
        })
        const tool = await hostTool(fake, { maxPolls: 3, pollIntervalMs: 10 })
        const started = asRec(await tool.execute({
          action: "start", workflowId: "we",
          nodes: [{ id: "a", label: "Alpha", prompt: "do a" }],
        }, { sessionID: "parent-1" }))
        expect(countsOf(started)).toMatchObject({ failed: 1, completed: 0 })
        const executed = started["executed"] as Array<Record<string, unknown>>
        expect(executed[0]).toMatchObject({ nodeId: "a", status: "failed" })
        expect(String(executed[0]?.["error"])).toContain("outcome_unknown")
        expect(String(executed[0]?.["error"])).toContain("did not finish within poll budget")
        expect(fake.messageCalls).toEqual(["child-1", "child-1", "child-1"])
        expect(fake.sleepCalls).toEqual([10, 10])
      })
    })
  })

  describe("#given a child session whose first assistant step finishes with tool-calls and time.completed, then stops", () => {
    describe("#when the default runner polls the child session", () => {
      test("#then the preamble step is not terminal and the node completes with the final stop output after one sleep", async () => {
        let polls = 0
        const fake = makeHostCtx({
          messages: async () => {
            polls += 1
            if (polls === 1) return [{ info: { role: "assistant", finish: "tool-calls", time: { completed: 42 } }, parts: [{ type: "text", text: "I'll call doctor first" }] }]
            return [{ info: { role: "assistant", finish: "stop", time: { completed: 43 } }, parts: [{ type: "text", text: "MULTI-STEP-OK" }] }]
          },
        })
        const tool = await hostTool(fake)
        const started = asRec(await tool.execute({
          action: "start", workflowId: "wtoolcalls",
          nodes: [{ id: "a", label: "Alpha", prompt: "do a" }],
        }, { sessionID: "parent-1" }))
        expect(countsOf(started)).toMatchObject({ completed: 1, failed: 0 })
        const executed = started["executed"] as Array<Record<string, unknown>>
        expect(executed[0]).toMatchObject({ nodeId: "a", status: "completed", output: "MULTI-STEP-OK" })
        expect(fake.messageCalls).toEqual(["child-1", "child-1"])
        expect(fake.sleepCalls).toHaveLength(1)
      })
    })
  })

  describe("#given a child session whose assistant steps only ever finish with a tool-call variant and time.completed", () => {
    describe("#when the poll budget is exhausted", () => {
      test("#then the node fails as outcome_unknown with no output after 3 polls and 2 sleeps", async () => {
        const fake = makeHostCtx({
          messages: async () => [{ info: { role: "assistant", finish: "Tool_Calls", time: { completed: 42 } }, parts: [{ type: "text", text: "still calling tools" }] }],
        })
        const tool = await hostTool(fake, { maxPolls: 3, pollIntervalMs: 10 })
        const started = asRec(await tool.execute({
          action: "start", workflowId: "wtoolcallsonly",
          nodes: [{ id: "a", label: "Alpha", prompt: "do a" }],
        }, { sessionID: "parent-1" }))
        expect(countsOf(started)).toMatchObject({ failed: 1, completed: 0 })
        const executed = started["executed"] as Array<Record<string, unknown>>
        expect(executed[0]).toMatchObject({ nodeId: "a", status: "failed" })
        expect(executed[0]).not.toHaveProperty("output")
        expect(String(executed[0]?.["error"])).toContain("outcome_unknown")
        expect(fake.messageCalls).toEqual(["child-1", "child-1", "child-1"])
        expect(fake.sleepCalls).toEqual([10, 10])
      })
    })
  })

  describe("#given a child session whose last assistant message carries an error", () => {
    describe("#when the workflow starts", () => {
      test("#then the node fails with the assistant error message", async () => {
        const fake = makeHostCtx({
          messages: async () => [{ info: { role: "assistant", error: { message: "model exploded" } }, parts: [] }],
        })
        const tool = await hostTool(fake)
        const started = asRec(await tool.execute({
          action: "start", workflowId: "wh",
          nodes: [{ id: "a", label: "Alpha", prompt: "do a" }],
        }, { sessionID: "parent-1" }))
        expect(countsOf(started)).toMatchObject({ failed: 1, completed: 0 })
        const executed = started["executed"] as Array<Record<string, unknown>>
        expect(String(executed[0]?.["error"])).toContain("model exploded")
      })
    })
  })

  describe("#given an externally registered session-runner and a runSession dep", () => {
    describe("#when a workflow starts", () => {
      test("#then the externally registered runner wins and neither the dep nor the default create is ever called", async () => {
        const fake = makeHostCtx()
        const customCalls: string[] = []
        const customRunner = async (req: { nodeId: string }): Promise<unknown> => {
          customCalls.push(req.nodeId)
          return { status: "completed", output: "custom done" }
        }
        fake.services.set("session-runner", customRunner)
        let depCalls = 0
        const tool = await hostTool(fake, {
          runSession: async () => { depCalls += 1; return { status: "completed" } },
        })
        const started = asRec(await tool.execute({
          action: "start", workflowId: "wf2",
          nodes: [{ id: "a", label: "Alpha", prompt: "do a" }],
        }, { sessionID: "parent-1" }))
        expect(countsOf(started)).toMatchObject({ completed: 1, failed: 0 })
        expect(customCalls).toEqual(["a"])
        expect(depCalls).toBe(0)
        expect(fake.createdTitles).toEqual([])
        expect(fake.injected).toEqual([])
        expect(fake.services.get("session-runner")).toBe(customRunner)
      })
    })
  })

  describe("#given a runSession dep and no externally registered runner", () => {
    describe("#when a workflow starts", () => {
      test("#then the dep runner executes the node and the default create is never called", async () => {
        const fake = makeHostCtx()
        const seen: string[] = []
        const tool = await hostTool(fake, {
          runSession: async (req) => { seen.push(req.nodeId); return { status: "completed", output: `dep-${req.nodeId}` } },
        })
        const started = asRec(await tool.execute({
          action: "start", workflowId: "wi",
          nodes: [{ id: "a", label: "Alpha", prompt: "do a" }],
        }, { sessionID: "parent-1" }))
        expect(countsOf(started)).toMatchObject({ completed: 1 })
        expect(seen).toEqual(["a"])
        expect(fake.createdTitles).toEqual([])
        expect(fake.services.get("session-runner")).toBeInstanceOf(Function)
      })
    })
  })

  describe("#given a chain a->b with maxConcurrent 1 on a host with doubly wrapped create results", () => {
    describe("#when a workflow starts", () => {
      test("#then completing a promotes b within the same drive", async () => {
        let n = 0
        const fake = makeHostCtx({
          create: async () => { n += 1; return { data: { data: { id: `child-${n}` } } } },
        })
        const tool = await hostTool(fake)
        const started = asRec(await tool.execute({
          action: "start", workflowId: "wg", maxConcurrent: 1,
          nodes: [
            { id: "a", label: "Alpha", prompt: "do a" },
            { id: "b", label: "Beta", prompt: "do b", dependsOn: ["a"] },
          ],
        }, { sessionID: "parent-1" }))
        expect(started["promoted"]).toEqual(["a", "b"])
        const executed = started["executed"] as Array<Record<string, unknown>>
        expect(executed.map((e) => [e["nodeId"], e["status"], e["sessionID"]])).toEqual([
          ["a", "completed", "child-1"],
          ["b", "completed", "child-2"],
        ])
        expect(countsOf(started)).toMatchObject({ completed: 2, pending: 0, failed: 0 })
        expect(fake.injected.map((i) => i.text)).toEqual(["do a", "do b"])
      })
    })
  })
})

interface FakeLedgerCreate { title: string; prompt: string; id?: string; parentSessionID?: string }
interface FakeTaskLedger {
  creates: FakeLedgerCreate[]
  polls: string[]
  service: Record<string, unknown>
}
function makeFakeTaskLedger(sequences: Array<Array<Record<string, unknown>>>): FakeTaskLedger {
  const creates: FakeLedgerCreate[] = []
  const polls: string[] = []
  const counters = new Map<string, number>()
  const taskIndex = new Map<string, number>()
  let seq = 0
  const stepFor = (id: string, advance: boolean): Record<string, unknown> => {
    const idx = taskIndex.get(id) ?? 0
    const sequence = sequences[Math.min(idx, sequences.length - 1)] ?? [{ status: "completed" }]
    const n = counters.get(id) ?? 0
    if (advance) counters.set(id, n + 1)
    return sequence[Math.min(n, sequence.length - 1)] ?? { status: "completed" }
  }
  const service: Record<string, unknown> = {
    create: (input: FakeLedgerCreate): Record<string, unknown> => {
      creates.push(input)
      seq += 1
      const id = input.id ?? `task-${seq}`
      taskIndex.set(id, seq - 1)
      return { id, status: "queued", title: input.title, prompt: input.prompt }
    },
    get: (id: string): Record<string, unknown> => {
      polls.push(id)
      const step = stepFor(id, true)
      return { title: creates[taskIndex.get(id) ?? 0]?.title ?? "", messages: [], steerDegraded: false, ...step, id }
    },
    output: (id: string): Record<string, unknown> => {
      const step = stepFor(id, false)
      return { id, status: step["status"] ?? "queued", result: step["result"] ?? null, messages: [], steerDegraded: false }
    },
  }
  return { creates, polls, service }
}

describe("createWorkflowDagFeature default session-runner task-ledger transport", () => {
  describe("#given a task-ledger service and a host that could also create child sessions directly", () => {
    describe("#when a chain a->b starts with a workflow-level prompt context", () => {
      test("#then both nodes complete through ledger tasks, the prompt rides the create call, and neither the prompt gate nor direct creation is used", async () => {
        const fake = makeHostCtx()
        const ledger = makeFakeTaskLedger([
          [{ status: "running" }, { status: "completed", result: "alpha task done", sessionID: "task-session-a" }],
          [{ status: "running" }, { status: "completed", result: "beta task done" }],
        ])
        fake.services.set("task-ledger", ledger.service)
        const tool = await hostTool(fake, { pollIntervalMs: 10 })
        const started = asRec(await tool.execute({
          action: "start", workflowId: "wta", prompt: "workspace context",
          nodes: [{ id: "a", label: "Alpha", prompt: "do alpha" }, { id: "b", label: "Beta", prompt: "work on beta", dependsOn: ["a"] }],
        }, { sessionID: "parent-1" }))
        expect(started["promoted"]).toEqual(["a", "b"])
        expect(countsOf(started)).toMatchObject({ completed: 2, pending: 0, running: 0, failed: 0 })
        const executed = started["executed"] as Array<Record<string, unknown>>
        expect(executed.map((e) => [e["nodeId"], e["status"], e["output"], e["sessionID"]])).toEqual([
          ["a", "completed", "alpha task done", "task-session-a"],
          ["b", "completed", "beta task done", undefined],
        ])
        expect(ledger.creates.map((c) => [c.title, c.prompt, c.id])).toEqual([
          ["Alpha", "workspace context\n\ndo alpha", "workflow-dag:wta:a:0:1"],
          ["Beta", "workspace context\n\nwork on beta", "workflow-dag:wta:b:0:2"],
        ])
        expect(ledger.polls).toEqual([
          "workflow-dag:wta:a:0:1", "workflow-dag:wta:a:0:1",
          "workflow-dag:wta:b:0:2", "workflow-dag:wta:b:0:2",
        ])
        expect(fake.sleepCalls).toEqual([10, 10])
        expect(fake.injected).toEqual([])
        expect(fake.createdTitles).toEqual([])
        expect(fake.rawPrompts).toEqual([])
      })
    })
  })

  describe("#given a task-ledger service whose task fails", () => {
    describe("#when a chain a->b starts on a host without session.create", () => {
      test("#then node a fails with the task error and its dependent stays pending", async () => {
        const fake = makeHostCtx({ create: null })
        const ledger = makeFakeTaskLedger([
          [{ status: "running" }, { status: "failed", result: "task exploded" }],
        ])
        fake.services.set("task-ledger", ledger.service)
        const tool = await hostTool(fake, { pollIntervalMs: 10 })
        const started = asRec(await tool.execute({
          action: "start", workflowId: "wtf",
          nodes: [{ id: "a", label: "Alpha", prompt: "do a" }, { id: "b", label: "Beta", prompt: "do b", dependsOn: ["a"] }],
        }, { sessionID: "parent-1" }))
        const executed = started["executed"] as Array<Record<string, unknown>>
        expect(executed).toHaveLength(1)
        expect(executed[0]).toMatchObject({ nodeId: "a", status: "failed" })
        expect(String(executed[0]?.["error"])).toContain("task exploded")
        expect(countsOf(started)).toMatchObject({ failed: 1, pending: 1, completed: 0, running: 0 })
        expect(ledger.creates).toHaveLength(1)
        expect(fake.injected).toEqual([])
      })
    })
  })

  describe("#given a task-ledger service whose task never reaches a terminal status", () => {
    describe("#when the poll budget is exhausted through the injected sleep", () => {
      test("#then the node fails as outcome_unknown instead of hanging or staying pending", async () => {
        const fake = makeHostCtx({ create: null })
        const ledger = makeFakeTaskLedger([[{ status: "running" }]])
        fake.services.set("task-ledger", ledger.service)
        const tool = await hostTool(fake, { maxPolls: 3, pollIntervalMs: 10 })
        const started = asRec(await tool.execute({
          action: "start", workflowId: "wtd",
          nodes: [{ id: "a", label: "Alpha", prompt: "do a" }],
        }, { sessionID: "parent-1" }))
        expect(countsOf(started)).toMatchObject({ failed: 1, pending: 0, running: 0, completed: 0 })
        const executed = started["executed"] as Array<Record<string, unknown>>
        expect(executed[0]).toMatchObject({ nodeId: "a", status: "failed" })
        expect(String(executed[0]?.["error"])).toContain("outcome_unknown")
        expect(String(executed[0]?.["error"])).toContain("did not reach a terminal status")
        expect(ledger.polls).toEqual(["workflow-dag:wtd:a:0:1", "workflow-dag:wtd:a:0:1", "workflow-dag:wtd:a:0:1"])
        expect(fake.sleepCalls).toEqual([10, 10])
      })
    })
  })

  describe("#given a runSession dep, a task-ledger service and a host that can create sessions directly", () => {
    describe("#when a workflow starts", () => {
      test("#then the dep runner executes the node and the ledger is never called", async () => {
        const fake = makeHostCtx()
        const ledger = makeFakeTaskLedger([[{ status: "completed", result: "ledger done" }]])
        fake.services.set("task-ledger", ledger.service)
        const seen: string[] = []
        const tool = await hostTool(fake, {
          runSession: async (req) => { seen.push(req.nodeId); return { status: "completed", output: `dep-${req.nodeId}` } },
        })
        const started = asRec(await tool.execute({
          action: "start", workflowId: "wtp1",
          nodes: [{ id: "a", label: "Alpha", prompt: "do a" }],
        }, { sessionID: "parent-1" }))
        expect(countsOf(started)).toMatchObject({ completed: 1, failed: 0 })
        expect(seen).toEqual(["a"])
        expect(ledger.creates).toEqual([])
        expect(fake.createdTitles).toEqual([])
        expect(fake.injected).toEqual([])
      })
    })
  })

  describe("#given an externally registered session-runner, a runSession dep and a task-ledger service", () => {
    describe("#when a workflow starts", () => {
      test("#then the external runner wins over both the dep and the ledger", async () => {
        const fake = makeHostCtx()
        const ledger = makeFakeTaskLedger([[{ status: "completed", result: "ledger done" }]])
        fake.services.set("task-ledger", ledger.service)
        const externalCalls: string[] = []
        fake.services.set("session-runner", async (req: { nodeId: string }): Promise<unknown> => {
          externalCalls.push(req.nodeId)
          return { status: "completed", output: "external done" }
        })
        let depCalls = 0
        const tool = await hostTool(fake, {
          runSession: async () => { depCalls += 1; return { status: "completed" } },
        })
        const started = asRec(await tool.execute({
          action: "start", workflowId: "wtp2",
          nodes: [{ id: "a", label: "Alpha", prompt: "do a" }],
        }, { sessionID: "parent-1" }))
        expect(countsOf(started)).toMatchObject({ completed: 1, failed: 0 })
        expect(externalCalls).toEqual(["a"])
        expect(depCalls).toBe(0)
        expect(ledger.creates).toEqual([])
        expect(fake.createdTitles).toEqual([])
        expect(fake.injected).toEqual([])
      })
    })
  })

  describe("#given a task-ledger that executes created tasks through the session-runner service", () => {
    describe("#when a workflow starts on a host that can create, inject and report a finished child", () => {
      test("#then the ledger execution arriving back at the default runner falls through to direct creation instead of creating another task", async () => {
        const fake = makeHostCtx()
        const creates: FakeLedgerCreate[] = []
        const service: Record<string, unknown> = {
          create: async (input: FakeLedgerCreate): Promise<Record<string, unknown>> => {
            creates.push(input)
            const runner = fake.services.get("session-runner") as ((req: Record<string, unknown>) => Promise<unknown>) | undefined
            if (runner) {
              // Mirror the real ledger startExecution: forward the stored
              // parentSessionID to the runner invocation.
              await runner({ taskId: input.id, id: input.id, title: input.title, prompt: input.prompt, text: input.prompt, dependsOn: [], ...(input.parentSessionID ? { parentSessionID: input.parentSessionID } : {}) })
            }
            return { id: input.id ?? "task-x", status: "queued", title: input.title, prompt: input.prompt }
          },
          get: (id: string): Record<string, unknown> => ({ id, status: "completed", result: "inner direct done" }),
          output: (id: string): Record<string, unknown> => ({ id, status: "completed", result: "inner direct done", messages: [], steerDegraded: false }),
        }
        fake.services.set("task-ledger", service)
        const tool = await hostTool(fake)
        const started = asRec(await tool.execute({
          action: "start", workflowId: "wtr",
          nodes: [{ id: "a", label: "Alpha", prompt: "do a" }],
        }, { sessionID: "parent-1" }))
        expect(countsOf(started)).toMatchObject({ completed: 1, failed: 0 })
        expect(creates).toHaveLength(1)
        expect(fake.createdTitles).toEqual(["workflow-dag: Alpha"])
        expect(fake.injected).toEqual([{ sessionID: "child-1", text: "do a", source: "workflow-dag" }])
        const executed = started["executed"] as Array<Record<string, unknown>>
        expect(executed[0]).toMatchObject({ nodeId: "a", status: "completed", output: "inner direct done" })
      })
    })
  })
})

describe("createWorkflowDagFeature default session-runner parent model inheritance", () => {
  const parentModel = { providerID: "openrouter", id: "meta/muse-ember-1.1:free" }
  const startDirect = async (fake: HostFake, workflowId: string): Promise<Record<string, unknown>> => {
    const tool = await hostTool(fake)
    return asRec(await tool.execute({
      action: "start", workflowId,
      nodes: [{ id: "a", label: "Alpha", prompt: "do a" }],
    }, { sessionID: "parent-1" }))
  }

  describe("#given a host whose session.get returns the parent with a nested model", () => {
    describe("#when a workflow starts from parent-1 on the direct-create path", () => {
      test("#then get is called with the parent id and create carries the parent model", async () => {
        const fake = makeHostCtx({
          get: async () => ({ id: "parent-1", model: { providerID: "openrouter", id: "meta/muse-ember-1.1:free" } }),
        })
        const started = await startDirect(fake, "wmi-a")
        expect(countsOf(started)).toMatchObject({ completed: 1, failed: 0, pending: 0 })
        expect(fake.getCalls).toEqual(["parent-1"])
        expect(fake.createdBodies).toEqual([{ title: "workflow-dag: Alpha", parentID: "parent-1", model: parentModel }])
        expect(fake.logs).toEqual([])
        expect(fake.injected).toEqual([{ sessionID: "child-1", text: "do a", source: "workflow-dag" }])
      })
    })
  })

  describe("#given parent model shapes in nested, flat, wrapped and string forms", () => {
    describe("#when each shape is returned by session.get", () => {
      const cases: Array<{ name: string; raw: unknown; expected: { providerID?: string; id: string; variant?: string } }> = [
        { name: "nested model {providerID,id}", raw: { id: "parent-1", model: { providerID: "openrouter", id: "meta/muse-ember-1.1:free" } }, expected: parentModel },
        { name: "nested model {providerID,modelID}", raw: { id: "parent-1", model: { providerID: "openrouter", modelID: "meta/muse-ember-1.1:free" } }, expected: parentModel },
        { name: "flat {providerID,modelID}", raw: { id: "parent-1", providerID: "openrouter", modelID: "meta/muse-ember-1.1:free" }, expected: parentModel },
        { name: "wrapped under data", raw: { data: { id: "parent-1", model: { providerID: "openrouter", id: "meta/muse-ember-1.1:free" } } }, expected: parentModel },
        { name: "wrapped under session with flat fields", raw: { session: { id: "parent-1", providerID: "openrouter", modelID: "meta/muse-ember-1.1:free" } }, expected: parentModel },
        { name: "string model provider/id", raw: { id: "parent-1", model: "openrouter/meta/muse-ember-1.1:free" }, expected: parentModel },
        { name: "nested model with variant", raw: { id: "parent-1", model: { providerID: "openrouter", id: "meta/muse-ember-1.1:free", variant: "high" } }, expected: { providerID: "openrouter", id: "meta/muse-ember-1.1:free", variant: "high" } },
      ]
      for (const [index, c] of cases.entries()) {
        test(`#then ${c.name} normalizes to the {providerID,id} create body model`, async () => {
          const fake = makeHostCtx({ get: async () => c.raw })
          const started = await startDirect(fake, `wmi-shape-${index}`)
          expect(countsOf(started)).toMatchObject({ completed: 1, failed: 0 })
          expect(fake.getCalls).toEqual(["parent-1"])
          expect(fake.createdBodies).toHaveLength(1)
          expect(fake.createdBodies[0]?.["model"]).toEqual(c.expected)
          expect(fake.createdBodies[0]?.["parentID"]).toBe("parent-1")
        })
      }
    })
  })

  describe("#given a parent lookup that throws, is absent, or yields no usable model", () => {
    describe("#when a workflow starts from parent-1", () => {
      test("#then get throwing still creates without a model, completes via poll, and logs modelInherited:false", async () => {
        const fake = makeHostCtx({
          get: async () => { throw new Error("parent lookup exploded") },
        })
        const started = await startDirect(fake, "wmi-throw")
        expect(countsOf(started)).toMatchObject({ completed: 1, failed: 0 })
        expect(fake.getCalls).toEqual(["parent-1"])
        expect(fake.createdBodies).toHaveLength(1)
        expect(fake.createdBodies[0]?.["parentID"]).toBe("parent-1")
        expect("model" in (fake.createdBodies[0] ?? {})).toBe(false)
        expect(fake.logs).toHaveLength(1)
        expect(fake.logs[0]?.meta).toMatchObject({ parentSessionID: "parent-1", modelInherited: false })
        expect(String(fake.logs[0]?.meta?.["reason"])).toContain("parent session lookup failed")
        expect(String(fake.logs[0]?.meta?.["reason"])).toContain("parent lookup exploded")
        const executed = started["executed"] as Array<Record<string, unknown>>
        expect(executed[0]).not.toHaveProperty("modelInherited")
      })

      test("#then an absent session.get still creates without a model and logs the degrade", async () => {
        const fake = makeHostCtx()
        const started = await startDirect(fake, "wmi-noget")
        expect(countsOf(started)).toMatchObject({ completed: 1, failed: 0 })
        expect(fake.getCalls).toEqual([])
        expect(fake.createdBodies).toHaveLength(1)
        expect("model" in (fake.createdBodies[0] ?? {})).toBe(false)
        expect(fake.logs).toHaveLength(1)
        expect(fake.logs[0]?.meta).toMatchObject({ parentSessionID: "parent-1", modelInherited: false })
        expect(String(fake.logs[0]?.meta?.["reason"])).toContain("client.session.get is not a function")
      })

      test("#then a parent record without a usable model still creates without a model and logs the degrade", async () => {
        const fake = makeHostCtx({ get: async () => ({ id: "parent-1", title: "Parent" }) })
        const started = await startDirect(fake, "wmi-nomodel")
        expect(countsOf(started)).toMatchObject({ completed: 1, failed: 0 })
        expect(fake.createdBodies).toHaveLength(1)
        expect("model" in (fake.createdBodies[0] ?? {})).toBe(false)
        expect(fake.logs).toHaveLength(1)
        expect(fake.logs[0]?.meta).toMatchObject({ parentSessionID: "parent-1", modelInherited: false })
        expect(String(fake.logs[0]?.meta?.["reason"])).toContain("no usable model")
      })
    })
  })

  describe("#given no parent session on the request and a host that could report a model", () => {
    describe("#when a workflow starts without a sessionID", () => {
      test("#then session.get is never called and create carries neither model nor parentID", async () => {
        const fake = makeHostCtx({
          get: async () => ({ id: "parent-1", model: { providerID: "openrouter", id: "meta/muse-ember-1.1:free" } }),
        })
        const tool = await hostTool(fake)
        const started = asRec(await tool.execute({
          action: "start", workflowId: "wmi-noparent",
          nodes: [{ id: "a", label: "Alpha", prompt: "do a" }],
        }))
        expect(countsOf(started)).toMatchObject({ completed: 1, failed: 0 })
        expect(fake.getCalls).toEqual([])
        expect(fake.createdBodies).toEqual([{ title: "workflow-dag: Alpha" }])
        expect(fake.logs).toEqual([])
      })
    })
  })

  describe("#given a task-ledger that forwards parentSessionID to the inner runner invocation", () => {
    describe("#when a workflow starts from parent-1 through the ledger transport", () => {
      test("#then the inner direct create inherits the parent model exactly once", async () => {
        const fake = makeHostCtx({
          get: async () => ({ id: "parent-1", model: { providerID: "openrouter", id: "meta/muse-ember-1.1:free" } }),
        })
        const creates: FakeLedgerCreate[] = []
        const service: Record<string, unknown> = {
          create: async (input: FakeLedgerCreate): Promise<Record<string, unknown>> => {
            creates.push(input)
            const runner = fake.services.get("session-runner") as ((req: Record<string, unknown>) => Promise<unknown>) | undefined
            if (runner) {
              await runner({ taskId: input.id, id: input.id, title: input.title, prompt: input.prompt, text: input.prompt, dependsOn: [], ...(input.parentSessionID ? { parentSessionID: input.parentSessionID } : {}) })
            }
            return { id: input.id ?? "task-x", status: "queued", title: input.title, prompt: input.prompt }
          },
          get: (id: string): Record<string, unknown> => ({ id, status: "completed", result: "ledger inner done" }),
          output: (id: string): Record<string, unknown> => ({ id, status: "completed", result: "ledger inner done", messages: [], steerDegraded: false }),
        }
        fake.services.set("task-ledger", service)
        const started = await startDirect(fake, "wmi-ledger")
        expect(countsOf(started)).toMatchObject({ completed: 1, failed: 0 })
        expect(creates).toHaveLength(1)
        expect(creates[0]?.["parentSessionID"]).toBe("parent-1")
        expect(fake.getCalls).toEqual(["parent-1"])
        expect(fake.createdBodies).toEqual([{ title: "workflow-dag: Alpha", parentID: "parent-1", model: parentModel }])
        expect(fake.logs).toEqual([])
        expect(fake.injected).toEqual([{ sessionID: "child-1", text: "do a", source: "workflow-dag" }])
        const executed = started["executed"] as Array<Record<string, unknown>>
        expect(executed[0]).toMatchObject({ nodeId: "a", status: "completed", output: "ledger inner done" })
      })
    })
  })
})
