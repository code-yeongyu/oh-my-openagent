// given / when / then
import { describe, expect, test } from "bun:test"
import { MicroFeatureRegistry } from "../src/kernel/composer.ts"
import { defineFeature, type MicroFeature } from "../src/kernel/micro-feature.ts"
import { createV2PluginDef, type V2Context } from "../src/kernel/v2-adapter.ts"
import { createKeywordModesFeature, createPlannerFeature } from "../src/features/keyword-modes.ts"
import { createFallbackFeature } from "../src/features/fallback-isolation.ts"

interface FakeEditorTool { name: string; description: string; execute: (i: unknown, c: never) => Promise<{ content: Array<{ type: string; text: string }> }> }
type HookCb = (input: Record<string, unknown>, ...rest: unknown[]) => Promise<void>

interface OpenBeforeSeen { tool: unknown; agent: unknown; inputArgs: unknown; outputArgs: unknown; sameArgs: boolean }
interface AfterSeen { input: Record<string, unknown>; output: Record<string, unknown> }

interface FakeV2 {
  ctx: V2Context
  tools: FakeEditorTool[]
  toolHooks: Map<string, HookCb>
  toolHookOrder: string[]
  sessionHooks: Map<string, HookCb>
  disposed: string[]
  announced: string[]
}

function fakeCtx(opts: { withToolHook?: boolean } = {}): FakeV2 {
  const tools: FakeEditorTool[] = []
  const toolHooks = new Map<string, HookCb>()
  const toolHookOrder: string[] = []
  const sessionHooks = new Map<string, HookCb>()
  const disposed: string[] = []
  const announced: string[] = []
  const ctx: V2Context = {
    location: { directory: "/tmp" },
    options: {},
    session: {
      prompt: async () => ({}),
      hook: async (name: string, cb: HookCb) => {
        sessionHooks.set(name, cb)
        return { dispose() { disposed.push(name) } }
      },
    },
    tool: {
      async transform(cb) {
        cb({
          namespace() {},
          add(t) { tools.push(t as unknown as FakeEditorTool) },
        })
        return { dispose() {} }
      },
      ...(opts.withToolHook === false ? {} : {
        hook: async (name: string, cb: HookCb) => {
          toolHookOrder.push(name)
          toolHooks.set(name, cb)
          return { dispose() { disposed.push(name) } }
        },
      }),
    },
  }
  return { ctx, tools, toolHooks, toolHookOrder, sessionHooks, disposed, announced }
}

function openBeforeFeature(seen: OpenBeforeSeen[]): MicroFeature {
  return defineFeature({
    name: "test-open-before",
    apiVersion: 1,
    init() {
      return {
        hooks: [{
          slot: "tool.before",
          mode: "open" as const,
          handler: async (...args: unknown[]) => {
            const input = args[0] as Record<string, unknown>
            const output = args[1] as Record<string, unknown>
            seen.push({
              tool: input["tool"],
              agent: input["agent"],
              inputArgs: input["args"],
              outputArgs: output["args"],
              sameArgs: input["args"] === output["args"],
            })
          },
        }],
      }
    },
  })
}

function toolSurfaceFeature(seen: { definitionToolIDs: string[]; after: AfterSeen[] }): MicroFeature {
  return defineFeature({
    name: "test-tool-surface",
    apiVersion: 1,
    init() {
      return {
        tools: {
          greeting: {
            description: "original greeting description",
            args: { text: { type: "string" } },
            execute: async (args: Record<string, unknown>) => `hello ${String(args["text"] ?? "")}`,
          },
        },
        hooks: [
          {
            slot: "tool.definition",
            mode: "open" as const,
            handler: async (...args: unknown[]) => {
              const input = args[0] as { toolID: string }
              const output = args[1] as { description: string }
              seen.definitionToolIDs.push(input.toolID)
              if (input.toolID === "greeting") output.description = "rewritten greeting description"
            },
          },
          {
            slot: "tool.after",
            mode: "open" as const,
            handler: async () => { throw new Error("boom from first after handler") },
          },
          {
            slot: "tool.after",
            mode: "open" as const,
            handler: async (...args: unknown[]) => {
              seen.after.push({
                input: args[0] as Record<string, unknown>,
                output: args[1] as Record<string, unknown>,
              })
            },
          },
        ],
      }
    },
  })
}

async function setupWith(fake: FakeV2, features: MicroFeature[]): Promise<() => Promise<void>> {
  const def = createV2PluginDef({
    id: "omo-opencode-port",
    registry: new MicroFeatureRegistry(features),
    announce: (m) => fake.announced.push(m),
  })
  return def.setup(fake.ctx)
}

describe("V2 tool guard bridge", () => {
  test("#given planner guard + open-before observer + definition/after surface + keyword session hook #when setup runs #then one execute.before and one execute.after registration bridge, definition is baked, planner blocks .ts but allows .md, after is best-effort, and disposes run in reverse", async () => {
    // given
    const openSeen: OpenBeforeSeen[] = []
    const surfaceSeen: { definitionToolIDs: string[]; after: AfterSeen[] } = { definitionToolIDs: [], after: [] }
    const fake = fakeCtx()
    const cleanup = await setupWith(fake, [
      createPlannerFeature(),
      openBeforeFeature(openSeen),
      toolSurfaceFeature(surfaceSeen),
      createKeywordModesFeature(),
    ])
    // then (registration: ONE host hook per slot, counted in bridged hooks)
    expect(fake.toolHookOrder).toEqual(["execute.before", "execute.after"])
    expect([...fake.toolHooks.keys()].sort()).toEqual(["execute.after", "execute.before"])
    expect(fake.announced.join(" ")).toContain("3 bridged hooks (prompt,tool.before,tool.after)")
    // then (tool.definition baked at registration, not a runtime hook)
    expect(surfaceSeen.definitionToolIDs).toEqual(["greeting"])
    expect(fake.tools.find((t) => t.name === "greeting")?.description).toBe("rewritten greeting description")

    const before = fake.toolHooks.get("execute.before")!
    // when the planner tries to write a .ts file
    let thrown: unknown
    try {
      await before({
        tool: "write",
        sessionID: "ses-1",
        agent: "planner",
        messageID: "msg-1",
        id: "call-1",
        input: { filePath: "/tmp/evil.ts", content: "x" },
      })
    } catch (err) {
      thrown = err
    }
    // then (throw propagates and blocks; the later open handler never runs)
    expect(thrown).toBeInstanceOf(Error)
    expect((thrown as Error).message).toContain("planner is md-only")
    expect(openSeen).toHaveLength(0)

    // when the planner writes a .md file
    await before({
      tool: "write",
      sessionID: "ses-1",
      agent: "planner",
      messageID: "msg-2",
      id: "call-2",
      input: { filePath: "/tmp/plan.md", content: "# plan" },
    })
    // then (allowed; open handler ran after the guard with args aliased on both sides)
    expect(openSeen).toHaveLength(1)
    expect(openSeen[0]?.tool).toBe("write")
    expect(openSeen[0]?.agent).toBe("planner")
    expect((openSeen[0]?.inputArgs as Record<string, unknown>)["filePath"]).toBe("/tmp/plan.md")
    expect(openSeen[0]?.sameArgs).toBe(true)

    // when a non-planner agent writes a .ts file
    await before({
      tool: "write",
      sessionID: "ses-1",
      agent: "sisyphus",
      input: { filePath: "/tmp/code.ts", content: "x" },
    })
    // then (planner guard passes it through; open handler still runs)
    expect(openSeen).toHaveLength(2)

    // when execute.after fires (throwing handler registered before the recorder)
    const after = fake.toolHooks.get("execute.after")!
    await after({
      tool: "greeting",
      sessionID: "ses-1",
      agent: "sisyphus",
      messageID: "msg-3",
      id: "call-3",
      input: { text: "hi" },
      status: "completed",
      output: { content: [{ type: "text", text: "hello hi" }] },
    })
    // then (best-effort: throw contained, recorder still ran with adapted shapes)
    expect(surfaceSeen.after).toHaveLength(1)
    expect(surfaceSeen.after[0]?.input["tool"]).toBe("greeting")
    expect(surfaceSeen.after[0]?.input["callID"]).toBe("call-3")
    expect((surfaceSeen.after[0]?.input["args"] as Record<string, unknown>)["text"]).toBe("hi")
    expect(surfaceSeen.after[0]?.output["output"]).toEqual({ content: [{ type: "text", text: "hello hi" }] })
    expect(surfaceSeen.after[0]?.output["status"]).toBe("completed")

    // when cleanup runs
    await cleanup()
    // then (disposers chained in reverse registration order: tool hooks before session prompt)
    expect(fake.disposed).toEqual(["execute.after", "execute.before", "prompt"])
  })

  test("#given a host without ctx.tool.hook #when setup runs #then tool hooks are skipped silently, definition baking still applies, and cleanup works", async () => {
    // given
    const surfaceSeen: { definitionToolIDs: string[]; after: AfterSeen[] } = { definitionToolIDs: [], after: [] }
    const fake = fakeCtx({ withToolHook: false })
    // when
    const cleanup = await setupWith(fake, [createPlannerFeature(), toolSurfaceFeature(surfaceSeen)])
    // then
    expect(fake.toolHooks.size).toBe(0)
    expect(fake.announced.join(" ")).toContain("0 bridged hooks (none)")
    expect(fake.tools.find((t) => t.name === "greeting")?.description).toBe("rewritten greeting description")
    await cleanup()
  })

  test("#given fallback params in durable config #when the bridged context hook runs with a SessionContext input #then configured fields merge into input.options given to the host", async () => {
    // given
    const fake = fakeCtx()
    const def = createV2PluginDef({
      id: "omo-opencode-port",
      registry: new MicroFeatureRegistry([createFallbackFeature()] as unknown as MicroFeature[]),
      durableConfig: { fallback: { params: { temperature: 0.25, maxTokens: 8192, effort: "high" } } },
      announce: (m) => fake.announced.push(m),
    })
    const cleanup = await def.setup(fake.ctx)
    try {
      // then (params slot bridges through the one context registration)
      expect(fake.announced.join(" ")).toContain("bridged hooks (context)")
      const context = fake.sessionHooks.get("context")
      if (!context) throw new Error("context hook not bridged")
      // when
      const input: Record<string, unknown> = {
        sessionID: "ses-params-1",
        agent: "sisyphus",
        model: { providerID: "anthropic", id: "claude-sonnet-4-5" },
        system: [],
        messages: [],
        options: { temperature: 1, stale: "keep" },
      }
      await context(input)
      // then (mutations merged back into the original options record)
      expect(input["options"]).toEqual({ temperature: 0.25, stale: "keep", maxTokens: 8192, effort: "high" })
    } finally {
      await cleanup()
    }
  })
})
