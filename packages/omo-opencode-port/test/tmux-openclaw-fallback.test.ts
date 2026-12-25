import { describe, expect, test } from "bun:test"
import { createServer } from "node:http"
import { createFallbackFeature, createHostModelSwitcher, createIsolationFeature, createV2ModelSwitcher, nextModel, type FallbackConfig, type SwitchModelInput } from "../src/features/fallback-isolation.ts"
import { createOpenclawFeature, createTmuxFeature } from "../src/features/tmux-openclaw.ts"
import { clientFromV2 } from "../src/kernel/v2-adapter.ts"
import type { FeatureContext, Registration } from "../src/kernel/micro-feature.ts"
import { createFakeHost } from "../src/testing/fake-host.ts"

interface ToolDef { description: string; args: Record<string, unknown>; execute(args: Record<string, unknown>, ctx: { sessionID: string }): Promise<unknown> }
type EventHandler = (input: unknown) => Promise<unknown>
const toolCtx = { sessionID: "ses-test" }

function makeCtx<C>(config: C, services: Map<string, unknown> = new Map(), options: Record<string, unknown> = {}, logs: string[] = []): FeatureContext<C> {
  return {
    log: (msg: string) => { logs.push(msg) }, location: { directory: "/tmp/project", worktree: "/tmp/project" }, options, config,
    client: createFakeHost(),
    storage: { async get() { return undefined }, async set() {}, async delete() {} },
    paths: { agentDir: "/tmp/agent", dataDir: "/tmp/data", projectDir: "/tmp/project" },
    injector: { async inject() { return { status: "dispatched" as const } }, async isActive() { return false } },
    services, deferStartupWork: () => {},
  }
}
function toolOf(reg: Registration, name: string): ToolDef {
  const raw: unknown = reg.tools?.[name]
  if (raw === null || typeof raw !== "object" || !("execute" in raw)) throw new Error(`missing tool ${name}`)
  return raw as ToolDef
}
function eventHandlerOf(reg: Registration): EventHandler {
  const handler = reg.hooks?.find((h) => h.slot === "event")?.handler
  if (!handler) throw new Error("missing event hook")
  return handler as unknown as EventHandler
}
type ParamsHandler = (input: unknown, output: unknown) => Promise<unknown>
function paramsHandlerOf(reg: Registration): ParamsHandler | undefined {
  return reg.hooks?.find((h) => h.slot === "request.context.params")?.handler as ParamsHandler | undefined
}

describe("#given tmux with injected probe reporting unavailable", () => {
  test("#when status/capture/send run #then unavailable and the runner is never called", async () => {
    // given
    const feature = createTmuxFeature({ probe: () => false, run: () => { throw new Error("runner must not be called") } })
    const reg = await feature.init(makeCtx({}))
    // when
    const status = await toolOf(reg, "tmux_status").execute({}, toolCtx)
    const captured = await toolOf(reg, "tmux_capture").execute({ pane: "%1" }, toolCtx)
    const sent = await toolOf(reg, "tmux_send").execute({ pane: "%1", text: "ls" }, toolCtx)
    // then
    expect(status).toEqual({ available: false })
    expect(captured).toEqual({ error: "tmux unavailable" })
    expect(sent).toEqual({ error: "tmux unavailable" })
  })
})

describe("#given tmux with injected probe and runner reporting available", () => {
  test("#when capture/send run #then they return runner stdout via capture-pane/send-keys", async () => {
    // given
    const calls: Array<[string, string[], { timeoutMs: number }]> = []
    const feature = createTmuxFeature({ probe: () => true, run: (file, args, options) => { calls.push([file, args, options]); return { stdout: "pane\n", status: 0 } } })
    const reg = await feature.init(makeCtx({}))
    // when
    const captured = await toolOf(reg, "tmux_capture").execute({ pane: "%2" }, toolCtx)
    const sent = await toolOf(reg, "tmux_send").execute({ pane: "%2", text: "make test" }, toolCtx)
    // then
    expect(captured).toEqual({ stdout: "pane\n" })
    expect(sent).toEqual({ stdout: "pane\n", sent: true })
    expect(calls).toEqual([
      ["tmux", ["capture-pane", "-p", "-t", "%2"], { timeoutMs: 5000 }],
      ["tmux", ["send-keys", "-l", "-t", "%2", "--", "make test"], { timeoutMs: 5000 }],
      ["tmux", ["send-keys", "-t", "%2", "Enter"], { timeoutMs: 5000 }],
    ])
  })

  test("#when pane/text are missing or the pane is invalid #then the runner is never called", async () => {
    // given
    const calls: string[][] = []
    const feature = createTmuxFeature({ probe: () => true, run: (_file, args) => { calls.push(args); return { stdout: "", status: 0 } } })
    const reg = await feature.init(makeCtx({}))
    // when
    const missingPane = await toolOf(reg, "tmux_capture").execute({}, toolCtx)
    const flagPane = await toolOf(reg, "tmux_capture").execute({ pane: "-p" }, toolCtx)
    const spacedPane = await toolOf(reg, "tmux_capture").execute({ pane: "%1 %2" }, toolCtx)
    const missingText = await toolOf(reg, "tmux_send").execute({ pane: "%1" }, toolCtx)
    // then
    expect(missingPane).toEqual({ error: "pane required" })
    expect(flagPane).toEqual({ error: "invalid pane: -p" })
    expect(spacedPane).toEqual({ error: "invalid pane: %1 %2" })
    expect(missingText).toEqual({ error: "text required" })
    expect(calls).toEqual([])
  })

  test("#when the runner exits nonzero, is signalled, or throws #then the failure is reported with stderr", async () => {
    // given
    const exited = await createTmuxFeature({ probe: () => true, run: () => ({ stdout: "", stderr: "can't find pane %9\n", status: 1 }) })
      .init(makeCtx({}))
    const signalled = await createTmuxFeature({ probe: () => true, run: () => ({ stdout: "", status: null }) }).init(makeCtx({}))
    const throwing = await createTmuxFeature({
      probe: () => true,
      run: () => { throw new Error("spawn tmux ETIMEDOUT") },
    }).init(makeCtx({}))
    // when
    const exitedResult = await toolOf(exited, "tmux_capture").execute({ pane: "%9" }, toolCtx)
    const signalledResult = await toolOf(signalled, "tmux_capture").execute({ pane: "%9" }, toolCtx)
    const thrownResult = await toolOf(throwing, "tmux_capture").execute({ pane: "%9" }, toolCtx)
    // then
    expect(exitedResult).toEqual({ error: "tmux exited 1: can't find pane %9", stdout: "" })
    expect(signalledResult).toEqual({ error: "tmux terminated without an exit status", stdout: "" })
    expect(thrownResult).toEqual({ error: "spawn tmux ETIMEDOUT", stdout: "" })
  })

  test("#when a custom timeoutMs is configured #then the runner receives it", async () => {
    // given
    const seen: Array<{ timeoutMs: number }> = []
    const feature = createTmuxFeature({
      probe: () => true,
      timeoutMs: 1234,
      run: (_file, _args, options) => { seen.push(options); return { stdout: "", status: 0 } },
    })
    const reg = await feature.init(makeCtx({}))
    // when
    await toolOf(reg, "tmux_capture").execute({ pane: "%1" }, toolCtx)
    // then
    expect(seen).toEqual([{ timeoutMs: 1234 }])
  })
})

describe("#given openclaw gated by config", () => {
  test("#when enabled is not true #then dispatch is disabled and the port is never called", async () => {
    // given
    const calls: unknown[] = []
    const reg = await createOpenclawFeature({ dispatch: async (request) => { calls.push(request) } }).init(makeCtx({}))
    // when
    const result = await toolOf(reg, "openclaw_dispatch").execute({ event: { type: "session.idle" } }, toolCtx)
    // then
    expect(result).toMatchObject({ disabled: true, dispatched: false })
    expect(String((result as { notice: string }).notice)).toContain("disabled")
    expect(String((result as { reason: string }).reason)).toContain("openclaw.enabled=true")
    expect(calls).toEqual([])
  })

  test("#when enabled is true without an endpoint or port #then dispatch reports disabled instead of fake-queueing", async () => {
    // given
    const reg = await createOpenclawFeature().init(makeCtx({ enabled: true }))
    // when
    const result = await toolOf(reg, "openclaw_dispatch").execute({ event: { type: "session.idle" } }, toolCtx)
    // then
    expect(result).toMatchObject({ disabled: true, dispatched: false })
    expect(String((result as { reason: string }).reason)).toContain("no endpoint configured")
    expect(result).not.toHaveProperty("queued")
  })

  test("#when an injected port is configured #then it receives endpoint/event/headers/timeout and its status wins", async () => {
    // given
    const requests: unknown[] = []
    const feature = createOpenclawFeature({
      dispatch: async (request) => { requests.push(request); return { status: 202 } },
    })
    const reg = await feature.init(makeCtx({ enabled: true, endpoint: "http://127.0.0.1:9/hook", headers: { authorization: "Bearer test" }, timeoutMs: 2500 }))
    const event = { type: "session.error", properties: { providerID: "anthropic" } }
    // when
    const result = await toolOf(reg, "openclaw_dispatch").execute({ event }, toolCtx)
    // then
    expect(result).toEqual({ dispatched: true, status: 202 })
    expect(requests).toEqual([
      { endpoint: "http://127.0.0.1:9/hook", event, headers: { authorization: "Bearer test" }, timeoutMs: 2500 },
    ])
  })

  test("#when an injected port runs without an endpoint #then it still dispatches with an empty endpoint", async () => {
    // given
    const requests: Array<{ endpoint: string }> = []
    const reg = await createOpenclawFeature({ dispatch: async (request) => { requests.push(request); return { ok: true } } })
      .init(makeCtx({ enabled: true }))
    // when
    const result = await toolOf(reg, "openclaw_dispatch").execute({ event: { type: "session.idle" } }, toolCtx)
    // then
    expect(result).toEqual({ dispatched: true })
    expect(requests.map((r) => r.endpoint)).toEqual([""])
  })

  test("#when the injected port fails or throws #then dispatch reports the failure, not success", async () => {
    // given
    const failing = await createOpenclawFeature({ dispatch: async () => ({ status: 503 }) }).init(makeCtx({ enabled: true, endpoint: "http://127.0.0.1:9/hook" }))
    const throwing = await createOpenclawFeature({
      dispatch: async () => { throw new Error("connection refused") },
    }).init(makeCtx({ enabled: true, endpoint: "http://127.0.0.1:9/hook" }))
    // when
    const failedResult = await toolOf(failing, "openclaw_dispatch").execute({ event: { type: "session.idle" } }, toolCtx)
    const thrownResult = await toolOf(throwing, "openclaw_dispatch").execute({ event: { type: "session.idle" } }, toolCtx)
    // then
    expect(failedResult).toEqual({ error: "openclaw dispatch failed with status 503", dispatched: false, status: 503 })
    expect(thrownResult).toEqual({ error: "openclaw dispatch failed: connection refused", dispatched: false })
  })

  test("#when the configured endpoint is not an http(s) URL #then dispatch refuses before any network call", async () => {
    // given
    const reg = await createOpenclawFeature().init(makeCtx({ enabled: true, endpoint: "ftp://example.invalid/hook" }))
    // when
    const result = await toolOf(reg, "openclaw_dispatch").execute({ event: { type: "session.idle" } }, toolCtx)
    // then
    expect(result).toEqual({ error: "invalid openclaw endpoint: ftp://example.invalid/hook", dispatched: false })
  })

  test("#when no port is injected #then the default port really POSTs the event JSON to the configured endpoint", async () => {
    // given
    const seen: Array<{ method: string; contentType: string; body: string }> = []
    let status = 201
    const server = createServer((req, res) => {
      let body = ""
      req.on("data", (chunk: Buffer) => { body += chunk.toString("utf8") })
      req.on("end", () => {
        seen.push({ method: req.method ?? "", contentType: String(req.headers["content-type"] ?? ""), body })
        res.statusCode = status
        res.end("ok")
      })
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    try {
      const address = server.address()
      if (address === null || typeof address === "string") throw new Error("test server has no TCP address")
      const endpoint = `http://127.0.0.1:${address.port}/hook`
      const reg = await createOpenclawFeature().init(makeCtx({ enabled: true, endpoint }))
      const event = { type: "session.error", properties: { providerID: "anthropic" } }
      // when
      const okResult = await toolOf(reg, "openclaw_dispatch").execute({ event }, toolCtx)
      status = 500
      const failedResult = await toolOf(reg, "openclaw_dispatch").execute({ event }, toolCtx)
      // then
      expect(okResult).toEqual({ dispatched: true, status: 201 })
      expect(failedResult).toEqual({ error: "openclaw dispatch failed with status 500", dispatched: false, status: 500 })
      expect(seen).toEqual([
        { method: "POST", contentType: "application/json", body: JSON.stringify(event) },
        { method: "POST", contentType: "application/json", body: JSON.stringify(event) },
      ])
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})

describe("#given nextModel pure chain lookup", () => {
  test("#when current is mid-chain, last, unknown, or chain empty #then next follows chain rules", () => {
    // given / when / then
    expect(nextModel(["model-a", "model-b", "model-c"], "model-a")).toBe("model-b")
    expect(nextModel(["model-a", "model-b", "model-c"], "model-b")).toBe("model-c")
    expect(nextModel(["model-a", "model-b"], "model-b")).toBeUndefined()
    expect(nextModel([], "model-a")).toBeUndefined()
    expect(nextModel(["model-a", "model-b"], "model-unknown")).toBe("model-a")
  })
})

describe("#given fallback event hook on session.error", () => {
  test("#when session.error arrives mid-chain #then a switch to the next model is recorded", async () => {
    // given
    const services = new Map<string, unknown>()
    const reg = await createFallbackFeature().init(makeCtx({ chains: { anthropic: ["model-a", "model-b", "model-c"] } }, services))
    // when
    await eventHandlerOf(reg)({ event: { type: "session.error", sessionID: "ses-1", properties: { providerID: "anthropic", modelID: "model-a" } } })
    // then
    expect(services.get("fallback.switches")).toEqual([
      { providerID: "anthropic", fromModelID: "model-a", toModelID: "model-b", sessionID: "ses-1" },
    ])
  })

  test("#when a model-switcher service is registered #then it is called with the switch", async () => {
    // given
    const calls: SwitchModelInput[] = []
    const services = new Map<string, unknown>([["model-switcher", { switchModel: async (input: SwitchModelInput) => { calls.push(input) } }]])
    const reg = await createFallbackFeature().init(makeCtx({ chains: { anthropic: ["model-a", "model-b"] } }, services))
    // when
    await eventHandlerOf(reg)({ event: { type: "session.error", properties: { providerID: "anthropic", modelID: "model-a" } } })
    // then
    expect(calls).toEqual([{ providerID: "anthropic", fromModelID: "model-a", toModelID: "model-b" }])
    expect(services.get("fallback.switches")).toHaveLength(1)
  })

  test("#when not session.error or chain exhausted #then no switch is recorded", async () => {
    // given
    const services = new Map<string, unknown>()
    const reg = await createFallbackFeature().init(makeCtx({ chains: { anthropic: ["model-a", "model-b"] } }, services))
    const handler = eventHandlerOf(reg)
    // when
    await handler({ event: { type: "session.idle", properties: { providerID: "anthropic", modelID: "model-a" } } })
    await handler({ event: { type: "session.error", properties: { providerID: "anthropic", modelID: "model-b" } } })
    // then
    expect(services.get("fallback.switches")).toEqual([])
  })
})

describe("#given fallback event hook on live V2 failure shapes", () => {
  // Fixtures mirror the shapes observed on the V2.5.1 event stream during a
  // provider.auth failure: step.started carries the model, step.failed and
  // execution.failed carry only {sessionID, assistantMessageID?, error}, and
  // no "session.error" / "properties" shape exists on V2.
  const liveSessionID = "ses-live-1"
  const stepStarted = {
    event: {
      id: "evt-step-started", created: 1, type: "session.step.started",
      data: {
        sessionID: liveSessionID, agent: "build",
        model: { id: "deepseek-v4.1-flash-free", providerID: "opencode", variant: "default" },
        assistantMessageID: "msg-step-1", started: 1,
      },
    },
  }
  const stepFailed = {
    event: {
      id: "evt-step-failed", created: 2, type: "session.step.failed",
      data: {
        sessionID: liveSessionID, assistantMessageID: "msg-step-1",
        error: { type: "provider.auth", message: "This API key has expired.", status: 401 },
      },
    },
  }
  const executionFailed = {
    event: {
      id: "evt-execution-failed", created: 3, type: "session.execution.failed",
      data: {
        sessionID: liveSessionID,
        error: { type: "provider.auth", message: "This API key has expired.", status: 401 },
      },
    },
  }

  test("#when V2 step.failed then execution.failed arrive #then exactly one switch to the next chain model is delivered and logged", async () => {
    // given
    const calls: SwitchModelInput[] = []
    const logs: string[] = []
    const services = new Map<string, unknown>([["model-switcher", { switchModel: async (input: SwitchModelInput) => { calls.push(input) } }]])
    const reg = await createFallbackFeature().init(
      makeCtx({ chains: { "*": ["opencode/deepseek-v4.1-flash-free", "openrouter/meta/muse-ember-1.1:free"] } }, services, {}, logs),
    )
    const handler = eventHandlerOf(reg)
    // when
    await handler(stepStarted)
    await handler(stepFailed)
    await handler(executionFailed)
    // then
    expect(calls).toEqual([{
      providerID: "opencode", fromModelID: "deepseek-v4.1-flash-free",
      toModelID: "openrouter/meta/muse-ember-1.1:free", sessionID: liveSessionID, agent: "build",
    }])
    expect(services.get("fallback.switches")).toHaveLength(1)
    expect(logs.join("\n")).toContain("[fallback] model switched")
    expect(logs.join("\n")).toContain("to=openrouter/meta/muse-ember-1.1:free")
    expect(logs.join("\n")).toContain("reason=already-switched")
  })

  test("#when only execution.failed arrives #then the tracked step model drives one switch", async () => {
    // given
    const calls: SwitchModelInput[] = []
    const services = new Map<string, unknown>([["model-switcher", { switchModel: async (input: SwitchModelInput) => { calls.push(input) } }]])
    const reg = await createFallbackFeature().init(
      makeCtx({ chains: { "*": ["openrouter/meta/muse-ember-1.1:free"] } }, services),
    )
    const handler = eventHandlerOf(reg)
    // when
    await handler(stepStarted)
    await handler(executionFailed)
    // then
    expect(calls).toEqual([{
      providerID: "opencode", fromModelID: "deepseek-v4.1-flash-free",
      toModelID: "openrouter/meta/muse-ember-1.1:free", sessionID: liveSessionID, agent: "build",
    }])
  })

  test("#when execution.failed arrives with no tracked model #then the star chain first entry is the switch target", async () => {
    // given
    const calls: SwitchModelInput[] = []
    const services = new Map<string, unknown>([["model-switcher", { switchModel: async (input: SwitchModelInput) => { calls.push(input) } }]])
    const reg = await createFallbackFeature().init(
      makeCtx({ chains: { "*": ["openrouter/meta/muse-ember-1.1:free"] } }, services),
    )
    // when
    await eventHandlerOf(reg)(executionFailed)
    // then
    expect(calls).toHaveLength(1)
    expect(calls[0]?.toModelID).toBe("openrouter/meta/muse-ember-1.1:free")
    expect(calls[0]?.sessionID).toBe(liveSessionID)
  })

  test("#when a V1 session.error carries data.error.data.providerID #then the tracked model drives the switch", async () => {
    // given
    const calls: SwitchModelInput[] = []
    const services = new Map<string, unknown>([["model-switcher", { switchModel: async (input: SwitchModelInput) => { calls.push(input) } }]])
    const reg = await createFallbackFeature().init(
      makeCtx({ chains: { opencode: ["opencode/deepseek-v4.1-flash-free", "openrouter/meta/muse-ember-1.1:free"] } }, services),
    )
    const handler = eventHandlerOf(reg)
    // when
    await handler(stepStarted)
    await handler({
      event: {
        type: "session.error",
        data: { sessionID: liveSessionID, error: { name: "ProviderAuthError", data: { providerID: "opencode", message: "expired" } } },
      },
    })
    // then
    expect(calls).toEqual([{
      providerID: "opencode", fromModelID: "deepseek-v4.1-flash-free",
      toModelID: "openrouter/meta/muse-ember-1.1:free", sessionID: liveSessionID, agent: "build",
    }])
  })

  test("#when no chain is configured #then no switch is recorded and the skip is logged with the config placement hint", async () => {
    // given
    const logs: string[] = []
    const services = new Map<string, unknown>()
    const reg = await createFallbackFeature().init(makeCtx({}, services, {}, logs))
    const handler = eventHandlerOf(reg)
    // when
    await handler(stepStarted)
    await handler(stepFailed)
    // then
    expect(services.get("fallback.switches")).toEqual([])
    expect(logs.join("\n")).toContain("reason=no-chain")
    expect(logs.join("\n")).toContain("[opencode]")
    expect(logs.join("\n")).toContain("no chains configured")
  })

  test("#when the tracked model is the last chain entry #then a live-shaped failure records no switch and logs chain-exhausted", async () => {
    // given
    const logs: string[] = []
    const services = new Map<string, unknown>()
    const reg = await createFallbackFeature().init(
      makeCtx({ chains: { "*": ["opencode/deepseek-v4.1-flash-free"] } }, services, {}, logs),
    )
    const handler = eventHandlerOf(reg)
    // when
    await handler(stepStarted)
    await handler(stepFailed)
    // then
    expect(services.get("fallback.switches")).toEqual([])
    expect(logs.join("\n")).toContain("reason=chain-exhausted")
  })

  test("#given the V2 switcher #when the chain entry contains slashes in the model id #then switchModel receives the typed model ref split on the first slash", async () => {
    // given
    const calls: unknown[] = []
    const switcher = createV2ModelSwitcher({
      switchModel: async (input: unknown) => { calls.push(input); return {} },
    })
    // when
    await switcher.switchModel({
      sessionID: "ses-v2-1", providerID: "opencode",
      fromModelID: "deepseek-v4.1-flash-free", toModelID: "openrouter/meta/muse-ember-1.1:free",
    })
    // then
    expect(calls).toEqual([{ sessionID: "ses-v2-1", model: { providerID: "openrouter", id: "meta/muse-ember-1.1:free" } }])
  })

  test("#given the V1 host switcher over the V2 adapter client #when a live-shaped failure fires #then the adapter forwards the typed model to switchModel", async () => {
    // given
    const forwarded: unknown[] = []
    const client = clientFromV2({
      session: { switchModel: async (input: unknown) => { forwarded.push(input); return {} } },
    } as never)
    const services = new Map<string, unknown>([["model-switcher", createHostModelSwitcher(client)]])
    const reg = await createFallbackFeature().init(
      makeCtx({ chains: { "*": ["opencode/deepseek-v4.1-flash-free", "openrouter/meta/muse-ember-1.1:free"] } }, services),
    )
    const handler = eventHandlerOf(reg)
    // when
    await handler(stepStarted)
    await handler(stepFailed)
    // then
    expect(forwarded).toEqual([{ sessionID: liveSessionID, model: { providerID: "openrouter", id: "meta/muse-ember-1.1:free" } }])
  })

  test("#given the V2 adapter client #when session.update carries a provider/model string #then switchModel receives the typed model split on the first slash", async () => {
    // given
    const forwarded: unknown[] = []
    const client = clientFromV2({
      session: { switchModel: async (input: unknown) => { forwarded.push(input); return {} } },
    } as never)
    // when
    const update = client.session.update
    if (!update) throw new Error("client.session.update missing")
    await update({ path: { id: "ses-1" }, body: { model: "openrouter/meta/muse-ember-1.1:free" } })
    // then
    expect(forwarded).toEqual([{ sessionID: "ses-1", model: { providerID: "openrouter", id: "meta/muse-ember-1.1:free" } }])
  })
})

describe("#given fallback params config on the request.context.params slot", () => {
  test("#when params are configured and an anthropic request arrives in V2 shape #then typed generation fields and anthropic effort/thinking land in output.options", async () => {
    // given
    const reg = await createFallbackFeature().init(makeCtx<FallbackConfig>({
      params: {
        temperature: 0.2, topP: 0.9, topK: 40, maxTokens: 4096, frequencyPenalty: 0.1, seed: 7,
        stop: ["END"], effort: "high", thinking: { type: "enabled", budgetTokens: 1024 },
      },
    }))
    const handler = paramsHandlerOf(reg)
    if (!handler) throw new Error("missing params hook")
    const output: Record<string, unknown> = { options: { temperature: 1, keep: "yes" } }
    // when
    await handler(
      { sessionID: "ses-1", agent: "sisyphus", model: { providerID: "anthropic", id: "claude-sonnet-4-5" } },
      output,
    )
    // then
    expect(output["options"]).toEqual({
      temperature: 0.2, topP: 0.9, topK: 40, maxTokens: 4096, frequencyPenalty: 0.1, seed: 7,
      stop: ["END"], effort: "high", thinking: { type: "enabled", budgetTokens: 1024 }, keep: "yes",
    })
  })

  test("#when no params are configured #then no params hook registers at all", async () => {
    // given / when
    const reg = await createFallbackFeature().init(makeCtx({ chains: { anthropic: ["model-a", "model-b"] } }))
    // then
    expect(paramsHandlerOf(reg)).toBeUndefined()
    expect(reg.hooks?.map((h) => h.slot)).toEqual(["event"])
  })

  test("#when the configured providers scope excludes the request model #then output is deep-equal untouched", async () => {
    // given
    const reg = await createFallbackFeature().init(makeCtx({
      params: { temperature: 0.2, effort: "high", providers: ["anthropic"] },
    }))
    const handler = paramsHandlerOf(reg)
    if (!handler) throw new Error("missing params hook")
    const output: Record<string, unknown> = { options: { temperature: 1 } }
    const before: Record<string, unknown> = JSON.parse(JSON.stringify(output)) as Record<string, unknown>
    // when
    await handler(
      { sessionID: "ses-1", agent: "sisyphus", model: { providerID: "openai", id: "gpt-5" } },
      output,
    )
    // then
    expect(output).toEqual(before)
  })

  test("#when effort is configured for an openai request #then only the typed reasoningEffort native key lands, never anthropic effort/thinking", async () => {
    // given
    const reg = await createFallbackFeature().init(makeCtx<FallbackConfig>({
      params: { effort: "high", thinking: { type: "enabled", budgetTokens: 512 } },
    }))
    const handler = paramsHandlerOf(reg)
    if (!handler) throw new Error("missing params hook")
    const output: Record<string, unknown> = { options: {} }
    // when
    await handler(
      { sessionID: "ses-1", agent: "sisyphus", model: { providerID: "openai", id: "gpt-5.5" } },
      output,
    )
    // then
    expect(output["options"]).toEqual({ reasoningEffort: "high" })
  })

  test("#when effort is configured for a provider with no typed native home #then output is deep-equal untouched", async () => {
    // given
    const reg = await createFallbackFeature().init(makeCtx({ params: { effort: "high" } }))
    const handler = paramsHandlerOf(reg)
    if (!handler) throw new Error("missing params hook")
    const output: Record<string, unknown> = { options: { keep: 1 } }
    // when
    await handler(
      { sessionID: "ses-1", agent: "sisyphus", model: { providerID: "acme", id: "acme-1" } },
      output,
    )
    // then
    expect(output).toEqual({ options: { keep: 1 } })
  })

  test("#when a V1 chat.params request arrives #then portable fields land top-level (maxTokens as maxOutputTokens) and effort lands in the options bag", async () => {
    // given
    const reg = await createFallbackFeature().init(makeCtx({
      params: { temperature: 0.3, topP: 0.8, maxTokens: 2048, effort: "low" },
    }))
    const handler = paramsHandlerOf(reg)
    if (!handler) throw new Error("missing params hook")
    const output: Record<string, unknown> = {
      temperature: 1, topP: 1, topK: 10, maxOutputTokens: undefined, options: {},
    }
    // when
    await handler(
      {
        sessionID: "ses-1", agent: "sisyphus",
        model: { providerID: "anthropic", id: "claude-opus-4-7" },
        provider: { info: { id: "anthropic" }, options: {} },
      },
      output,
    )
    // then
    expect(output["temperature"]).toBe(0.3)
    expect(output["topP"]).toBe(0.8)
    expect(output["topK"]).toBe(10)
    expect(output["maxOutputTokens"]).toBe(2048)
    expect(output["options"]).toEqual({ effort: "low" })
  })

  test("#when params come only from the plugin options fallback section #then they still apply", async () => {
    // given
    const reg = await createFallbackFeature().init(
      makeCtx({}, new Map(), { fallback: { params: { temperature: 0.4 } } }),
    )
    const handler = paramsHandlerOf(reg)
    if (!handler) throw new Error("missing params hook")
    const output: Record<string, unknown> = { options: { temperature: 1 } }
    // when
    await handler(
      { sessionID: "ses-1", agent: "sisyphus", model: { providerID: "anthropic", id: "claude-sonnet-4-5" } },
      output,
    )
    // then
    expect(output["options"]).toEqual({ temperature: 0.4 })
  })
})

describe("#given real isolated spawn", () => {
  test("#when isolated_spawn runs a command #then it executes inside the workspace, honestly reported", async () => {
    // given
    const reg = await createIsolationFeature().init(makeCtx({}))
    // when
    const withPrompt = await toolOf(reg, "isolated_spawn").execute({ prompt: "echo hello" }, toolCtx) as Record<string, unknown>
    const withoutPrompt = await toolOf(reg, "isolated_spawn").execute({}, toolCtx) as Record<string, unknown>
    // then
    expect(withPrompt["ok"]).toBe(true)
    expect(String(withPrompt["stdout"] ?? "")).toContain("hello")
    expect(withPrompt["isolationLevel"]).toBe("workspace+env")
    expect(typeof withPrompt["workspace"]).toBe("string")
    expect(String(withoutPrompt["error"] ?? "")).toContain("missing")
  })
})
