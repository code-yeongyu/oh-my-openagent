// given / when / then
import { describe, expect, test } from "bun:test"
import { MicroFeatureRegistry } from "../src/kernel/composer.ts"
import { defineFeature, type MicroFeature, type Registration } from "../src/kernel/micro-feature.ts"
import { createV2PluginDef, type V2Context } from "../src/kernel/v2-adapter.ts"
import { createFallbackFeature, type SwitchModelInput } from "../src/features/fallback-isolation.ts"

interface FakeCommandDef { name: string; description?: string; execute: (input: unknown) => Promise<void> }
interface FakeTool { name: string }
type HookCb = (input: Record<string, unknown>, ...rest: unknown[]) => Promise<void>

interface FakeV2 {
  ctx: V2Context
  tools: FakeTool[]
  commands: FakeCommandDef[]
  hooks: Map<string, HookCb>
  disposed: string[]
  promptCalls: Array<Record<string, unknown>>
  commandCalls: Array<Record<string, unknown>>
  providerAdds: Array<{ info: Record<string, unknown>; models: readonly unknown[] }>
  signalRef: { current: AbortSignal | undefined }
  announced: string[]
}

function fakeCtx(): FakeV2 {
  const tools: FakeTool[] = []
  const commands: FakeCommandDef[] = []
  const hooks = new Map<string, HookCb>()
  const disposed: string[] = []
  const promptCalls: Array<Record<string, unknown>> = []
  const commandCalls: Array<Record<string, unknown>> = []
  const providerAdds: Array<{ info: Record<string, unknown>; models: readonly unknown[] }> = []
  const signalRef: { current: AbortSignal | undefined } = { current: undefined }
  const announced: string[] = []
  const ctx: V2Context = {
    location: { directory: "/tmp" },
    options: {},
    session: {
      prompt: async (input: Record<string, unknown>) => { promptCalls.push(input); return {} },
      command: async (input: Record<string, unknown>) => { commandCalls.push(input); return {} },
      hook: async (name: string, cb: HookCb) => {
        hooks.set(name, cb)
        return { dispose() { disposed.push(name) } }
      },
    },
    tool: {
      async transform(cb) {
        cb({
          namespace() {},
          add(t) { tools.push(t as unknown as FakeTool) },
        })
        return { dispose() {} }
      },
    },
    command: {
      async transform(cb) {
        cb({
          add(d) { commands.push(d as unknown as FakeCommandDef) },
        })
        return { dispose() {} }
      },
    },
    event: {
      subscribe: ({ signal }: { signal?: AbortSignal }) => {
        signalRef.current = signal
        return (async function* () {
          yield { type: "session.error", properties: { providerID: "prov", modelID: "a", sessionID: "ses-err-1" } }
          await new Promise<void>((resolve) => {
            if (!signal || signal.aborted) resolve()
            else signal.addEventListener("abort", () => resolve(), { once: true })
          })
        })()
      },
    },
    provider: {
      async transform(cb) {
        cb({
          add(input) { providerAdds.push(input) },
        })
        return { dispose() {} }
      },
    },
  }
  return { ctx, tools, commands, hooks, disposed, promptCalls, commandCalls, providerAdds, signalRef, announced }
}

async function setupWith(
  fake: FakeV2,
  features: unknown[],
  extra: { durableConfig?: Record<string, unknown> } = {},
): Promise<() => Promise<void>> {
  const def = createV2PluginDef({
    id: "omo-opencode-port",
    registry: new MicroFeatureRegistry(features as MicroFeature[]),
    announce: (m) => fake.announced.push(m),
    options: {},
    durableConfig: extra.durableConfig ?? {},
  })
  return def.setup(fake.ctx)
}

async function flushUntil(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

function greetCommandsFeature(): MicroFeature {
  return defineFeature({
    name: "test-greet-commands",
    apiVersion: 1,
    init() {
      return {
        commands: {
          greet: { template: "Greet the user warmly." },
          "template-only": { template: "Template only body." },
        },
      }
    },
  })
}

function systemParamsFeature(): MicroFeature {
  return defineFeature({
    name: "test-system-params",
    apiVersion: 1,
    init() {
      return {
        hooks: [
          {
            slot: "request.context.system",
            mode: "open" as const,
            handler: async (...args: unknown[]) => {
              const output = args[1] as { system: string[] }
              output.system.push("zzz-rule.md")
            },
          },
          {
            slot: "request.context.params",
            mode: "open" as const,
            handler: async (...args: unknown[]) => {
              const output = args[1] as { options: Record<string, unknown> }
              output.options["temperature"] = 0.25
              output.options["marker"] = "from-params"
              delete output.options["stale"]
            },
          },
        ],
      }
    },
  })
}

describe("V2 command bodies and remaining slot bridges", () => {
  test("#given a registered template command #when its execute runs #then template+user text dispatches via session.prompt and session.command stays unused", async () => {
    // given
    const fake = fakeCtx()
    const cleanup = await setupWith(fake, [greetCommandsFeature()])
    const greet = fake.commands.find((c) => c.name === "greet")!
    expect(greet).toBeTruthy()
    // when the command executes with a bare-string user prompt
    await greet.execute({ sessionID: "ses-cmd-1", prompt: "Ada", delivery: "prompt" })
    // then
    expect(fake.promptCalls).toHaveLength(1)
    const call = fake.promptCalls[0]!
    expect(call["sessionID"]).toBe("ses-cmd-1")
    expect((call["prompt"] as Record<string, unknown>)["text"]).toBe("Greet the user warmly.\n\nAda")
    expect(call["text"]).toBe("Greet the user warmly.\n\nAda")
    expect(fake.commandCalls).toHaveLength(0)
    // when the user prompt arrives in the {text} record shape
    await greet.execute({ sessionID: "ses-cmd-1", prompt: { text: "Bob" } })
    // then
    expect(fake.promptCalls).toHaveLength(2)
    expect((fake.promptCalls[1]!["prompt"] as Record<string, unknown>)["text"]).toBe("Greet the user warmly.\n\nBob")
    // when there is no user prompt text
    const only = fake.commands.find((c) => c.name === "template-only")!
    await only.execute({ sessionID: "ses-cmd-2", prompt: "" })
    // then the template alone still dispatches
    expect(fake.promptCalls).toHaveLength(3)
    expect((fake.promptCalls[2]!["prompt"] as Record<string, unknown>)["text"]).toBe("Template only body.")
    await cleanup()
  })

  test("#given system+params handlers with no messages handler #when the context hook runs #then appended system strings fold back as text parts and param mutations merge into input.options", async () => {
    // given
    const fake = fakeCtx()
    const cleanup = await setupWith(fake, [systemParamsFeature()])
    // then (one context registration triggered by system/params alone)
    expect([...fake.hooks.keys()]).toEqual(["context"])
    expect(fake.announced.join(" ")).toContain("1 bridged hooks (context)")
    const system: unknown[] = [{ type: "text", text: "BASE" }]
    const options: Record<string, unknown> = { temperature: 1, stale: true, keep: "yes" }
    // when
    await fake.hooks.get("context")!({ sessionID: "ses-ctx-1", system, messages: [], options })
    // then
    expect(system.map((p) => (p as Record<string, unknown>)["text"])).toEqual(["BASE", "zzz-rule.md"])
    expect(options).toEqual({ temperature: 0.25, keep: "yes", marker: "from-params" })
    await cleanup()
  })

  test("#given a throwing headers handler before a mutating one #when the http.request hook runs #then it never throws and mutated headers merge back for both plain-record and Request carriers", async () => {
    // given
    const seededSeen: Array<Record<string, string>> = []
    const headersFeature: MicroFeature = defineFeature({
      name: "test-headers",
      apiVersion: 1,
      init() {
        return {
          hooks: [
            {
              slot: "request.headers",
              mode: "open" as const,
              handler: async () => { throw new Error("boom from first headers handler") },
            },
            {
              slot: "request.headers",
              mode: "open" as const,
              handler: async (...args: unknown[]) => {
                const output = args[1] as { headers: Record<string, string> }
                seededSeen.push({ ...output.headers })
                output.headers["x-omo"] = "1"
              },
            },
          ],
        }
      },
    })
    const fake = fakeCtx()
    const cleanup = await setupWith(fake, [headersFeature])
    expect([...fake.hooks.keys()]).toEqual(["http.request"])
    const cb = fake.hooks.get("http.request")!
    // when the carrier is a plain headers record
    const plainHeaders: Record<string, string> = { "x-base": "a" }
    await cb({ sessionID: "ses-h-1", headers: plainHeaders })
    // then
    expect(plainHeaders["x-omo"]).toBe("1")
    expect(seededSeen[0]?.["x-base"]).toBe("a")
    // when the carrier is a fetch Request
    const request = new Request("https://example.test/v2", { headers: { "x-base": "a" } })
    await cb({ sessionID: "ses-h-2", request })
    // then
    expect(request.headers.get("x-omo")).toBe("1")
    expect(seededSeen[1]?.["x-base"]).toBe("a")
    await cleanup()
  })

  test("#given the fallback feature and a host event subscription #when a session.error event is yielded #then it forwards to the fallback handler shape and cleanup aborts the subscription", async () => {
    // given
    const switches: SwitchModelInput[] = []
    const fake = fakeCtx()
    const cleanup = await setupWith(
      fake,
      [createFallbackFeature({ switchModel: async (input) => { switches.push(input) } })],
      { durableConfig: { fallback: { chains: { "*": ["prov/a", "prov/b"] } } } },
    )
    expect(fake.announced.join(" ")).toContain("1 bridged hooks (event)")
    // when the fake subscription yields its session.error event
    await flushUntil(() => switches.length > 0)
    // then the fallback handler recorded the model switch
    expect(switches).toHaveLength(1)
    expect(switches[0]).toMatchObject({
      providerID: "prov",
      fromModelID: "a",
      toModelID: "prov/b",
      sessionID: "ses-err-1",
    })
    expect(fake.signalRef.current).toBeTruthy()
    expect(fake.signalRef.current?.aborted).toBe(false)
    // when cleanup runs
    await cleanup()
    // then the subscription signal is aborted
    expect(fake.signalRef.current?.aborted).toBe(true)
  })

  test("#given provider defs on a registration and a host provider editor #when setup runs #then the defs register through the editor guarded", async () => {
    // given
    const providerFeature: MicroFeature = defineFeature({
      name: "test-provider-defs",
      apiVersion: 1,
      init() {
        return {
          providers: { testprov: { id: "testprov", name: "Test Provider" } },
        } as unknown as Registration
      },
    })
    const fake = fakeCtx()
    // when
    const cleanup = await setupWith(fake, [providerFeature])
    // then
    expect(fake.providerAdds).toHaveLength(1)
    expect(fake.providerAdds[0]?.info["id"]).toBe("testprov")
    expect(fake.providerAdds[0]?.info["name"]).toBe("Test Provider")
    expect(fake.providerAdds[0]?.models).toEqual([])
    await cleanup()
  })
})
