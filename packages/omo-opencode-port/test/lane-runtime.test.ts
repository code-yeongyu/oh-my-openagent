// given / when / then
// K4 (DORI-COMPAT-PLAN section 5): with hc absent, the local lane backend
// still answers lane_probe. Probe-word mapping is pinned per backend below.
//
// Soft service keys under test:
//   - "remote-sessions" is the key remote-sessions.ts actually registers
//     (services.set("remote-sessions", port)); lane-runtime probes it at
//     call time, so registering the port after init still works.
//   - "tmux.port" is the documented soft key lane-runtime probes for a tmux
//     lane port. tmux-openclaw.ts registers no service today, so production
//     tmux probing reports unavailable until a port is registered there.

import { describe, expect, test } from "bun:test"
import type { HostClient, ToolContext, V1ToolDefinition } from "../src/kernel/host-types.ts"
import type { FeatureContext, PromptGatePort } from "../src/kernel/micro-feature.ts"
import {
  createLaneRuntimeFeature,
  mapProbeWord,
  HC_INSTALL_HINT,
  LANE_TOOLS,
  REMOTE_SESSIONS_SERVICE_KEY,
  SESSION_RUNTIME_SERVICE_KEY,
  TMUX_PORT_SERVICE_KEY,
  type LaneRuntimeDeps,
  type LaneTmuxPort,
  type ProbeWord,
  type SessionRuntimePort,
} from "../src/features/lane-runtime.ts"
import type { RemoteSessionsConfig, RemoteSessionsPort } from "../src/features/remote-sessions.ts"

const toolCtx: ToolContext = { sessionID: "ses-parent", ask: async () => undefined, abort: () => {} }

interface LocalFakeOptions {
  sessions?: Array<Record<string, unknown>>
  messagesByID?: Record<string, unknown[]>
  getError?: string
  withListGetMessages?: boolean
}

function makeLocalClient(opts: LocalFakeOptions = {}): { client: HostClient; promptCalls: string[]; listCalls: unknown[] } {
  const promptCalls: string[] = []
  const listCalls: unknown[] = []
  const sessions = opts.sessions ?? []
  const messagesByID = opts.messagesByID ?? {}
  const withSurface = opts.withListGetMessages !== false
  const session: Record<string, unknown> = {
    prompt: async () => {
      promptCalls.push("prompt")
      return null
    },
    promptAsync: async () => {
      promptCalls.push("promptAsync")
      return null
    },
    abort: async () => null,
  }
  if (withSurface) {
    session["list"] = async (input: unknown) => {
      listCalls.push(input)
      return sessions
    }
    session["get"] = async (input: { path: { id: string } }) => {
      if (opts.getError !== undefined) throw new Error(opts.getError)
      const found = sessions.find((entry) => entry["id"] === input.path.id)
      if (found === undefined) throw new Error(`404 session not found: ${input.path.id}`)
      return found
    }
    session["messages"] = async (input: { path: { id: string } }) => {
      const found = messagesByID[input.path.id]
      if (found === undefined) throw new Error(`404 session not found: ${input.path.id}`)
      return found
    }
  }
  return { client: { session } as unknown as HostClient, promptCalls, listCalls }
}

function makeInjector(activeIDs: ReadonlySet<string> = new Set()): { injector: PromptGatePort; injectCalls: string[]; isActiveCalls: string[] } {
  const injectCalls: string[] = []
  const isActiveCalls: string[] = []
  const injector: PromptGatePort = {
    inject: async (input) => {
      injectCalls.push(input.sessionID)
      return { status: "dispatched" as const }
    },
    isActive: async (sessionID: string) => {
      isActiveCalls.push(sessionID)
      return activeIDs.has(sessionID)
    },
  }
  return { injector, injectCalls, isActiveCalls }
}

function makeCtx(input: {
  client: HostClient
  injector: PromptGatePort
  services?: Map<string, unknown>
  config?: RemoteSessionsConfig
}): FeatureContext<RemoteSessionsConfig> {
  return {
    log: () => {},
    location: { directory: "/tmp", worktree: "/tmp" },
    options: {},
    config: input.config ?? {},
    client: input.client,
    storage: { get: async () => undefined, set: async () => {}, delete: async () => {} },
    paths: { agentDir: "/tmp/agent", dataDir: "/tmp/data", projectDir: "/tmp" },
    injector: input.injector,
    services: input.services ?? new Map<string, unknown>(),
    deferStartupWork: () => {},
  }
}

async function initLaneRuntime(input: {
  client: HostClient
  injector: PromptGatePort
  services?: Map<string, unknown>
  config?: RemoteSessionsConfig
  deps?: LaneRuntimeDeps
}): Promise<{ tools: Record<string, V1ToolDefinition>; ctx: FeatureContext<RemoteSessionsConfig>; feature: ReturnType<typeof createLaneRuntimeFeature> }> {
  const ctx = makeCtx(input)
  const feature = createLaneRuntimeFeature({ whichFn: () => null, ...(input.deps ?? {}) })
  const registration = await feature.init(ctx)
  return { tools: registration.tools as Record<string, V1ToolDefinition>, ctx, feature }
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("expected a record result")
  return value as Record<string, unknown>
}

async function runTool(tools: Record<string, V1ToolDefinition>, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const tool = tools[name]
  if (tool === undefined) throw new Error(`missing tool ${name}`)
  return asRecord(await tool.execute(args, toolCtx))
}

const noBinary = (): string | null => null

describe("lane-runtime registration", () => {
  test("#given the factory #when inspected #then it provides session-runtime and claims the three lane tools", () => {
    // given
    const feature = createLaneRuntimeFeature()
    // when / then
    expect(feature.name).toBe("lane-runtime")
    expect(feature.apiVersion).toBe(1)
    expect(feature.provides).toEqual(["session-runtime"])
    expect(feature.claims?.tools).toEqual(["lane_sessions", "lane_probe", "lane_read"])
    expect(LANE_TOOLS).toEqual(["lane_sessions", "lane_probe", "lane_read"])
    expect(REMOTE_SESSIONS_SERVICE_KEY).toBe("remote-sessions")
    expect(TMUX_PORT_SERVICE_KEY).toBe("tmux.port")
  })

  test("#given a feature context #when init runs #then the session-runtime service port is registered and mirrors the tools", async () => {
    // given
    const { client } = makeLocalClient({
      sessions: [{ id: "ses-1", title: "One" }],
      messagesByID: { "ses-1": [{ info: { role: "assistant", finish: "stop" }, parts: [{ type: "text", text: "done text" }] }] },
    })
    const { injector } = makeInjector()
    const { ctx } = await initLaneRuntime({ client, injector })
    // when
    const port = ctx.services.get(SESSION_RUNTIME_SERVICE_KEY) as SessionRuntimePort | undefined
    // then
    expect(port).toBeDefined()
    expect(typeof port?.listSessions).toBe("function")
    expect(typeof port?.probe).toBe("function")
    expect(typeof port?.read).toBe("function")
    const probed = port !== undefined ? asRecord(await port.probe({ sessionID: "ses-1" })) : {}
    expect(probed["ok"]).toBe(true)
    expect(probed["backend"]).toBe("local")
    expect(probed["probe"]).toBe("idle")
    const usage = port !== undefined ? asRecord(await port.probe({})) : {}
    expect(usage["ok"]).toBe(false)
    expect(usage["kind"]).toBe("usage")
  })
})

describe("mapProbeWord string and boolean table", () => {
  const cases: Array<[unknown, string | undefined, ProbeWord]> = [
    ["idle", undefined, "idle"],
    ["  Working ", undefined, "working"],
    ["busy", "local", "working"],
    ["running", "remote", "working"],
    ["in progress", "local", "working"],
    ["needs-input", "remote", "waiting"],
    ["waiting_for_input", "hc", "waiting"],
    ["stuck", "tmux", "blocked"],
    ["deadlocked", undefined, "blocked"],
    ["completed", "remote", "done"],
    ["done", "hc", "done"],
    ["crashed", "local", "error"],
    ["failed", "remote", "error"],
    ["bash", "tmux", "shell"],
    ["fish", "tmux", "shell"],
    ["zsh", undefined, "shell"],
    ["dead", "tmux", "gone"],
    ["not found", "local", "gone"],
    ["whatever", "local", "unknown"],
    ["", "local", "unknown"],
    [true, "local", "working"],
    [true, "remote", "working"],
    [false, "local", "idle"],
    [false, "tmux", "idle"],
    [null, "local", "unknown"],
    [undefined, "remote", "unknown"],
    [42, "hc", "unknown"],
  ]
  for (const [input, backend, expected] of cases) {
    test(`#given probe input ${JSON.stringify(input)} on backend ${backend ?? "none"} #when mapped #then the word is ${expected}`, () => {
      // given / when / then
      expect(mapProbeWord(input, backend)).toBe(expected)
    })
  }
})

describe("mapProbeWord record table per backend", () => {
  test("#given state/status records #when mapped #then explicit state words win on every backend", () => {
    // given / when / then
    expect(mapProbeWord({ state: "waiting" }, "local")).toBe("waiting")
    expect(mapProbeWord({ status: "blocked" }, "remote")).toBe("blocked")
    expect(mapProbeWord({ status: "QUEUED" }, "hc")).toBe("unknown")
    expect(mapProbeWord({ phase: "running" }, "tmux")).toBe("working")
    expect(mapProbeWord({ state: "unknown" }, "local")).toBe("unknown")
  })

  test("#given boolean flag records #when mapped #then flags drive idle and working", () => {
    // given / when / then
    expect(mapProbeWord({ idle: true }, "remote")).toBe("idle")
    expect(mapProbeWord({ idle: false }, "remote")).toBe("working")
    expect(mapProbeWord({ active: true }, "local")).toBe("working")
    expect(mapProbeWord({ busy: true }, "hc")).toBe("working")
    expect(mapProbeWord({ needsInput: true }, "local")).toBe("waiting")
    expect(mapProbeWord({ blocked: true }, "tmux")).toBe("blocked")
    expect(mapProbeWord({ error: "boom" }, "local")).toBe("error")
    expect(mapProbeWord({}, "local")).toBe("unknown")
  })

  test("#given finish markers #when mapped #then local and remote finish as idle while terminal backends finish as done", () => {
    // given / when / then
    expect(mapProbeWord({ finish: "stop" }, "local")).toBe("idle")
    expect(mapProbeWord({ finish: "stop" }, "remote")).toBe("idle")
    expect(mapProbeWord({ finish: "stop" }, "hc")).toBe("done")
    expect(mapProbeWord({ finish: "stop" }, "tmux")).toBe("done")
    expect(mapProbeWord({ finish: "stop" }, undefined)).toBe("done")
    expect(mapProbeWord({ finish: "error" }, "local")).toBe("error")
    expect(mapProbeWord({ time: { completed: 123 } }, "remote")).toBe("idle")
  })

  test("#given tmux pane records #when mapped #then shell commands read shell, agent commands read working, dead panes read gone", () => {
    // given / when / then
    expect(mapProbeWord({ pane_current_command: "zsh", pane_dead: "0" }, "tmux")).toBe("shell")
    expect(mapProbeWord({ pane_current_command: "-bash" }, "tmux")).toBe("shell")
    expect(mapProbeWord({ pane_current_command: "opencode" }, "tmux")).toBe("working")
    expect(mapProbeWord({ pane_current_command: "/usr/bin/claude" }, "tmux")).toBe("working")
    expect(mapProbeWord({ pane_dead: "1", pane_current_command: "zsh" }, "tmux")).toBe("gone")
    expect(mapProbeWord({ dead: true }, "tmux")).toBe("gone")
    expect(mapProbeWord("opencode", "tmux")).toBe("working")
    expect(mapProbeWord("bash", "local")).toBe("shell")
  })

  test("#given message arrays #when mapped #then the last assistant outcome drives the word", () => {
    // given
    const finished = [
      { info: { role: "user" }, parts: [{ type: "text", text: "hi" }] },
      { info: { role: "assistant", finish: "stop" }, parts: [{ type: "text", text: "hello" }] },
    ]
    const errored = [{ info: { role: "assistant", error: "boom" }, parts: [] }]
    const unfinished = [{ info: { role: "assistant" }, parts: [{ type: "text", text: "partial" }] }]
    // when / then
    expect(mapProbeWord(finished, "local")).toBe("idle")
    expect(mapProbeWord(finished, "hc")).toBe("done")
    expect(mapProbeWord(errored, "remote")).toBe("error")
    expect(mapProbeWord(unfinished, "local")).toBe("working")
    expect(mapProbeWord([], "local")).toBe("unknown")
  })
})

describe("lane-runtime local backend and K4", () => {
  test("#given hc absent via the which probe #when lane_probe targets a live local session #then local answers idle (K4)", async () => {
    // given
    const { client, promptCalls } = makeLocalClient({
      sessions: [{ id: "ses-1", title: "One" }],
      messagesByID: {
        "ses-1": [
          { info: { role: "user" }, parts: [{ type: "text", text: "go" }] },
          { info: { role: "assistant", finish: "stop" }, parts: [{ type: "text", text: "finished" }] },
        ],
      },
    })
    const { injector, injectCalls, isActiveCalls } = makeInjector()
    const { tools } = await initLaneRuntime({ client, injector, deps: { whichFn: noBinary } })
    // when
    const result = await runTool(tools, "lane_probe", { sessionID: "ses-1" })
    // then
    expect(result["ok"]).toBe(true)
    expect(result["backend"]).toBe("local")
    expect(result["probe"]).toBe("idle")
    expect(result["state"]).toBe("idle")
    expect(isActiveCalls).toContain("ses-1")
    expect(injectCalls).toEqual([])
    expect(promptCalls).toEqual([])
  })

  test("#given an injector-active local session #when probed #then the word is working even with an unfinished turn", async () => {
    // given
    const { client } = makeLocalClient({
      sessions: [{ id: "ses-live" }],
      messagesByID: { "ses-live": [{ info: { role: "assistant" }, parts: [{ type: "text", text: "partial" }] }] },
    })
    const { injector } = makeInjector(new Set(["ses-live"]))
    const { tools } = await initLaneRuntime({ client, injector })
    // when
    const result = await runTool(tools, "lane_probe", { sessionID: "ses-live" })
    // then
    expect(result["ok"]).toBe(true)
    expect(result["probe"]).toBe("working")
    expect(result["active"]).toBe(true)
  })

  test("#given local sessions #when lane_sessions runs #then local sessions list with probe words and no prompt dispatch", async () => {
    // given
    const { client, promptCalls } = makeLocalClient({
      sessions: [
        { id: "ses-1", title: "One", directory: "/work/a" },
        { id: "ses-2", title: "Two" },
      ],
    })
    const { injector, injectCalls } = makeInjector(new Set(["ses-2"]))
    const { tools } = await initLaneRuntime({ client, injector })
    // when
    const result = await runTool(tools, "lane_sessions", {})
    // then
    expect(result["ok"]).toBe(true)
    expect(result["count"]).toBe(2)
    const sessions = result["sessions"] as Array<Record<string, unknown>>
    expect(sessions.map((entry) => entry["id"])).toEqual(["ses-1", "ses-2"])
    expect(sessions[0]?.["backend"]).toBe("local")
    expect(sessions[0]?.["title"]).toBe("One")
    expect(sessions[1]?.["probe"]).toBe("working")
    expect(injectCalls).toEqual([])
    expect(promptCalls).toEqual([])
  })

  test("#given no probe target argument #when lane_probe runs #then the calling session from the tool context is probed", async () => {
    // given
    const { client } = makeLocalClient({
      sessions: [{ id: "ses-parent" }],
      messagesByID: { "ses-parent": [{ info: { role: "assistant", finish: "stop" }, parts: [{ type: "text", text: "x" }] }] },
    })
    const { injector } = makeInjector()
    const { tools } = await initLaneRuntime({ client, injector })
    // when
    const result = await runTool(tools, "lane_probe", {})
    // then
    expect(result["ok"]).toBe(true)
    expect(result["sessionID"]).toBe("ses-parent")
    expect(result["probe"]).toBe("idle")
  })

  test("#given a local transcript #when lane_read runs with a limit #then only the tail is returned and truncation is flagged", async () => {
    // given
    const { client } = makeLocalClient({
      sessions: [{ id: "ses-1" }],
      messagesByID: {
        "ses-1": [
          { info: { role: "user" }, parts: [{ type: "text", text: "first question" }] },
          { info: { role: "assistant", finish: "stop" }, parts: [{ type: "text", text: "first answer" }] },
          { info: { role: "user" }, parts: [{ type: "text", text: "second question" }] },
          { info: { role: "assistant", finish: "stop" }, parts: [{ type: "text", text: "second answer" }] },
        ],
      },
    })
    const { injector } = makeInjector()
    const { tools } = await initLaneRuntime({ client, injector })
    // when
    const limited = await runTool(tools, "lane_read", { sessionID: "ses-1", limit: 1 })
    const full = await runTool(tools, "lane_read", { sessionID: "ses-1" })
    // then
    expect(limited["ok"]).toBe(true)
    expect(limited["backend"]).toBe("local")
    expect(limited["count"]).toBe(1)
    expect(limited["total"]).toBe(4)
    expect(limited["truncated"]).toBe(true)
    expect(String(limited["text"])).toContain("second answer")
    expect(String(limited["text"])).not.toContain("first question")
    expect(full["count"]).toBe(4)
    expect(full["truncated"]).toBe(false)
    expect(String(full["text"])).toContain("first question")
    expect(String(full["text"])).toContain("second answer")
  })

  test("#given a missing local session and no other backends #when lane_probe runs #then it refuses naming every backend tried", async () => {
    // given
    const { client } = makeLocalClient({ sessions: [] })
    const { injector } = makeInjector()
    const { tools } = await initLaneRuntime({ client, injector, deps: { whichFn: noBinary } })
    // when
    const result = await runTool(tools, "lane_probe", { sessionID: "ses-missing" })
    // then
    expect(result["ok"]).toBe(false)
    expect(result["kind"]).toBe("not_found")
    expect(result["probe"]).toBe("gone")
    expect(String(result["error"])).toContain("ses-missing")
    const tried = result["backendsTried"] as Array<Record<string, unknown>>
    expect(tried.map((attempt) => attempt["backend"])).toEqual(["local", "remote", "tmux", "hc"])
    expect(String(result["hint"])).toContain(REMOTE_SESSIONS_SERVICE_KEY)
    expect(String(result["hint"])).toContain(TMUX_PORT_SERVICE_KEY)
    expect(String(result["hint"])).toContain(HC_INSTALL_HINT)
  })
})

describe("lane-runtime absent-everything refusal", () => {
  test("#given a client with no session surface, no services, and no hc binary #when lane_sessions runs #then it refuses naming the backends tried", async () => {
    // given
    const { client } = makeLocalClient({ withListGetMessages: false })
    const { injector } = makeInjector()
    const { tools } = await initLaneRuntime({ client, injector, deps: { whichFn: noBinary } })
    // when
    const sessions = await runTool(tools, "lane_sessions", {})
    const probed = await runTool(tools, "lane_probe", { sessionID: "ses-1" })
    // then
    expect(sessions["ok"]).toBe(false)
    expect(sessions["code"]).toBe("no_backend_available")
    expect(String(sessions["error"])).toContain("local")
    expect(String(sessions["error"])).toContain("hc")
    const tried = sessions["backendsTried"] as Array<Record<string, unknown>>
    expect(tried.map((attempt) => attempt["backend"])).toEqual(["local", "remote", "tmux", "hc"])
    expect(String(sessions["hint"])).toContain(HC_INSTALL_HINT)
    expect(probed["ok"]).toBe(false)
    expect(probed["probe"]).toBeUndefined()
    expect(probed["kind"]).toBe("wrong_state")
  })

  test("#given an invalid backend argument #when lane_probe runs #then it refuses with a usage error naming valid backends", async () => {
    // given
    const { client } = makeLocalClient({ sessions: [{ id: "ses-1" }] })
    const { injector } = makeInjector()
    const { tools } = await initLaneRuntime({ client, injector })
    // when
    const result = await runTool(tools, "lane_probe", { sessionID: "ses-1", backend: "bogus" })
    // then
    expect(result["ok"]).toBe(false)
    expect(result["kind"]).toBe("usage")
    expect(String(result["error"])).toContain("bogus")
    expect(String(result["error"])).toContain("local")
  })
})

describe("lane-runtime remote backend via the remote-sessions service", () => {
  function stubRemotePort(waitIdleByID: Record<string, boolean>): { port: RemoteSessionsPort; calls: string[] } {
    const calls: string[] = []
    const port: RemoteSessionsPort = {
      async list(baseUrl) {
        calls.push(`list:${baseUrl}`)
        return [
          { id: "ses-r1", title: "Remote One" },
          { id: "ses-r2", title: "Remote Two" },
        ]
      },
      async create() {
        throw new Error("create is not used by lane-runtime")
      },
      async prompt() {
        calls.push("prompt")
        return { queued: true }
      },
      async waitIdle(_baseUrl, sessionID) {
        calls.push(`waitIdle:${sessionID}`)
        return { idle: waitIdleByID[sessionID] ?? false }
      },
      async interrupt() {
        return { aborted: true }
      },
    }
    return { port, calls }
  }

  test("#given the remote port registered after init under remote-sessions #when lane_sessions targets remote #then it lists with provenance and calls the real port shape", async () => {
    // given
    const { client } = makeLocalClient({ sessions: [] })
    const { injector } = makeInjector()
    const services = new Map<string, unknown>()
    const { tools } = await initLaneRuntime({
      client,
      injector,
      services,
      config: { remotes: { a: { baseUrl: "http://remote-a:4096" } }, activeRemote: "a" },
      deps: { whichFn: noBinary },
    })
    const { port, calls } = stubRemotePort({})
    services.set(REMOTE_SESSIONS_SERVICE_KEY, port)
    // when
    const result = await runTool(tools, "lane_sessions", { backend: "remote" })
    // then
    expect(result["ok"]).toBe(true)
    expect(result["count"]).toBe(2)
    const sessions = result["sessions"] as Array<Record<string, unknown>>
    expect(sessions[0]?.["id"]).toBe("ses-r1")
    expect(sessions[0]?.["backend"]).toBe("remote")
    expect(sessions[0]?.["provenance"]).toBe("remote:a")
    expect(calls).toEqual(["list:http://remote-a:4096"])
  })

  test("#given local miss and a remote waitIdle answer #when lane_probe runs without a backend filter #then remote answers working", async () => {
    // given
    const { client } = makeLocalClient({ sessions: [] })
    const { injector } = makeInjector()
    const services = new Map<string, unknown>()
    const { port } = stubRemotePort({ "ses-r2": false })
    services.set(REMOTE_SESSIONS_SERVICE_KEY, port)
    const { tools } = await initLaneRuntime({
      client,
      injector,
      services,
      config: { remotes: { a: { baseUrl: "http://remote-a:4096" } }, activeRemote: "a" },
      deps: { whichFn: noBinary },
    })
    // when
    const result = await runTool(tools, "lane_probe", { sessionID: "ses-r2" })
    // then
    expect(result["ok"]).toBe(true)
    expect(result["backend"]).toBe("remote")
    expect(result["probe"]).toBe("working")
  })

  test("#given the real remote-sessions port shape with no read method #when lane_read targets remote #then it refuses honestly instead of faking a transcript", async () => {
    // given
    const { client } = makeLocalClient({ sessions: [] })
    const { injector } = makeInjector()
    const services = new Map<string, unknown>()
    const { port, calls } = stubRemotePort({})
    services.set(REMOTE_SESSIONS_SERVICE_KEY, port)
    const { tools } = await initLaneRuntime({
      client,
      injector,
      services,
      config: { remotes: { a: { baseUrl: "http://remote-a:4096" } }, activeRemote: "a" },
      deps: { whichFn: noBinary },
    })
    // when
    const result = await runTool(tools, "lane_read", { sessionID: "ses-r1", backend: "remote" })
    // then
    expect(result["ok"]).toBe(false)
    expect(String(result["error"])).toContain("remote")
    expect(String(result["hint"])).toContain("remote-sessions")
    const tried = result["backendsTried"] as Array<Record<string, unknown>>
    expect(tried).toHaveLength(1)
    expect(String(tried[0]?.["reason"])).toContain("cannot read transcripts")
    expect(calls).toEqual([])
  })

  test("#given a lane-shaped remote read duck on the registered port #when lane_read runs #then the transcript text is returned", async () => {
    // given
    const { client } = makeLocalClient({ sessions: [] })
    const { injector } = makeInjector()
    const services = new Map<string, unknown>()
    services.set(REMOTE_SESSIONS_SERVICE_KEY, {
      listSessions: async () => [{ id: "ses-r9", title: "Duck" }],
      read: async (_baseUrl: string, sessionID: string) => [
        { info: { role: "assistant", finish: "stop" }, parts: [{ type: "text", text: `duck transcript for ${sessionID}` }] },
      ],
    })
    const { tools } = await initLaneRuntime({
      client,
      injector,
      services,
      config: { remotes: { a: { baseUrl: "http://remote-a:4096" } }, activeRemote: "a" },
      deps: { whichFn: noBinary },
    })
    // when
    const result = await runTool(tools, "lane_read", { sessionID: "ses-r9", backend: "remote" })
    // then
    expect(result["ok"]).toBe(true)
    expect(result["backend"]).toBe("remote")
    expect(String(result["text"])).toContain("duck transcript for ses-r9")
  })
})

describe("lane-runtime tmux backend via the tmux.port soft service", () => {
  function stubTmuxPort(): LaneTmuxPort {
    return {
      listPanes: async () => [
        { pane_id: "%1", pane_current_command: "zsh", pane_dead: "0", session_name: "main" },
        { pane_id: "%2", pane_current_command: "opencode", pane_dead: "0", session_name: "main" },
      ],
      probe: async (ref: string) => (ref === "%1" ? { pane_current_command: "bash", pane_dead: "0" } : { state: "working" }),
      read: async (pane: string) => (pane === "%2" ? "agent output line\nsecond line" : "shell prompt"),
    }
  }

  test("#given the tmux port registered after init under tmux.port #when lane_sessions, lane_probe, and lane_read target tmux #then pane words and captures come from the port", async () => {
    // given
    const { client } = makeLocalClient({ sessions: [] })
    const { injector } = makeInjector()
    const services = new Map<string, unknown>()
    const { tools } = await initLaneRuntime({ client, injector, services, deps: { whichFn: noBinary } })
    services.set(TMUX_PORT_SERVICE_KEY, stubTmuxPort())
    // when
    const sessions = await runTool(tools, "lane_sessions", { backend: "tmux" })
    const shellProbe = await runTool(tools, "lane_probe", { pane: "%1", backend: "tmux" })
    const agentProbe = await runTool(tools, "lane_probe", { pane: "%2" })
    const readResult = await runTool(tools, "lane_read", { pane: "%2", backend: "tmux" })
    // then
    expect(sessions["ok"]).toBe(true)
    const entries = sessions["sessions"] as Array<Record<string, unknown>>
    expect(entries.map((entry) => entry["id"])).toEqual(["%1", "%2"])
    expect(entries[0]?.["probe"]).toBe("shell")
    expect(entries[1]?.["probe"]).toBe("working")
    expect(shellProbe["ok"]).toBe(true)
    expect(shellProbe["probe"]).toBe("shell")
    expect(shellProbe["pane"]).toBe("%1")
    expect(agentProbe["ok"]).toBe(true)
    expect(agentProbe["backend"]).toBe("tmux")
    expect(agentProbe["probe"]).toBe("working")
    expect(readResult["ok"]).toBe(true)
    expect(String(readResult["text"])).toContain("agent output line")
    expect(readResult["lines"]).toEqual(["agent output line", "second line"])
  })

  test("#given no tmux port registered #when lane_probe targets tmux only #then it refuses naming the tmux.port key", async () => {
    // given
    const { client } = makeLocalClient({ sessions: [] })
    const { injector } = makeInjector()
    const { tools } = await initLaneRuntime({ client, injector, deps: { whichFn: noBinary } })
    // when
    const result = await runTool(tools, "lane_probe", { pane: "%9", backend: "tmux" })
    // then
    expect(result["ok"]).toBe(false)
    expect(String(result["error"])).toContain("tmux")
    expect(String(result["hint"])).toContain(TMUX_PORT_SERVICE_KEY)
  })
})

describe("lane-runtime hc presence probe", () => {
  test("#given hc and herdr both absent #when lane_probe targets the hc backend #then it refuses with the install hint", async () => {
    // given
    const { client } = makeLocalClient({ sessions: [{ id: "ses-1" }] })
    const { injector } = makeInjector()
    const { tools } = await initLaneRuntime({ client, injector, deps: { whichFn: noBinary } })
    // when
    const result = await runTool(tools, "lane_probe", { sessionID: "ses-1", backend: "hc" })
    // then
    expect(result["ok"]).toBe(false)
    expect(String(result["error"])).toContain("hc/herdr")
    expect(String(result["hint"])).toBe(HC_INSTALL_HINT)
  })

  test("#given herdr and hc present on PATH #when lane_probe targets hc #then it refuses naming the herdr selection and term-gateway ownership", async () => {
    // given
    const { client } = makeLocalClient({ sessions: [{ id: "ses-1" }] })
    const { injector } = makeInjector()
    const whichFn = (name: string): string | null => (name === "herdr" ? "/usr/bin/herdr" : name === "hc" ? "/usr/bin/hc" : null)
    const { tools } = await initLaneRuntime({ client, injector, deps: { whichFn } })
    // when
    const result = await runTool(tools, "lane_probe", { sessionID: "ses-1", backend: "hc" })
    const sessions = await runTool(tools, "lane_sessions", {})
    // then
    expect(result["ok"]).toBe(false)
    expect(String(result["error"])).toContain("herdr present at /usr/bin/herdr")
    expect(String(result["error"])).toContain("term-gateway")
    expect(sessions["ok"]).toBe(true)
    const tried = sessions["backendsTried"] as Array<Record<string, unknown>>
    const hcAttempt = tried.find((attempt) => attempt["backend"] === "hc")
    expect(hcAttempt?.["binary"]).toBe("herdr")
    expect(hcAttempt?.["available"]).toBe(false)
  })

  test("#given hc present but no local session surface #when lane_sessions runs #then local still answers where available and hc absence is not faked", async () => {
    // given
    const { client } = makeLocalClient({ sessions: [{ id: "ses-1", title: "Only" }] })
    const { injector } = makeInjector()
    const whichFn = (name: string): string | null => (name === "hc" ? "/opt/hc/bin/hc" : null)
    const { tools } = await initLaneRuntime({ client, injector, deps: { whichFn } })
    // when
    const result = await runTool(tools, "lane_sessions", { backend: "hc" })
    // then
    expect(result["ok"]).toBe(false)
    expect(String(result["error"])).toContain("hc present at /opt/hc/bin/hc")
    expect(String(result["hint"])).toContain("Install herdr or hc")
  })
})
