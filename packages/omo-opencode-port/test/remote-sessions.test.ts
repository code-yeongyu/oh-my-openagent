import { describe, expect, test } from "bun:test"
import { createFeatureContext } from "../src/kernel/context.ts"
import type { HostClient, ToolContext, V1ToolDefinition } from "../src/kernel/host-types.ts"
import type { FeatureContext } from "../src/kernel/micro-feature.ts"
import {
  HttpRemoteSessions,
  RemoteError,
  createRemoteSessionsFeature,
  parseRemoteSessionsConfig,
  resolveRemoteHeaders,
  resolveRemoteHeadersDetailed,
  type RemoteConfigEntry,
  type RemoteSessionInfo,
  type RemoteSessionsConfig,
  type RemoteSessionsPort,
} from "../src/features/remote-sessions.ts"

const BASE = "http://remote-a:4096"

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } })
}

interface RecordedCall {
  url: string
  method: string
  headers: Record<string, string>
  body: unknown
}

function fakeFetch(handler: (call: RecordedCall) => Response): { fetchFn: typeof fetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = []
  const fetchFn = (async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : String((input as { url?: string })?.url ?? input)
    const body = init?.body === undefined ? undefined : (JSON.parse(String(init.body)) as unknown)
    const call: RecordedCall = {
      url,
      method: init?.method ?? "GET",
      headers: (init?.headers as Record<string, string> | undefined) ?? {},
      body,
    }
    calls.push(call)
    return handler(call)
  }) as unknown as typeof fetch
  return { fetchFn, calls }
}

function pathOf(call: RecordedCall): string {
  const url = new URL(call.url)
  return `${url.pathname}${url.search}`
}

const mockClient: HostClient = {
  session: {
    prompt: async () => undefined,
    promptAsync: async () => undefined,
    messages: async () => undefined,
    abort: async () => undefined,
  },
}

const toolCtx: ToolContext = { sessionID: "parent-1", ask: async () => undefined, abort: () => {} }

function makeCtx(config: RemoteSessionsConfig, services = new Map<string, unknown>()): FeatureContext<RemoteSessionsConfig> {
  return {
    log: () => {},
    location: { directory: "/tmp", worktree: "/tmp" },
    options: {},
    config,
    client: mockClient,
    storage: { get: async () => undefined, set: async () => {}, delete: async () => {} },
    paths: { agentDir: "/tmp/agent", dataDir: "/tmp/data", projectDir: "/tmp" },
    injector: { inject: async () => ({ status: "dispatched" as const }), isActive: async () => false },
    services,
    deferStartupWork: () => {},
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("expected a record result")
  return value as Record<string, unknown>
}

interface PortCall {
  method: string
  baseUrl: string
  headers?: Record<string, string>
  sessionID?: string
  text?: string
  title?: string
  timeoutMs?: number
}

function stubPort(overrides: Partial<RemoteSessionsPort> = {}): { port: RemoteSessionsPort; calls: PortCall[] } {
  const calls: PortCall[] = []
  const sessions: RemoteSessionInfo[] = [
    { id: "ses-1", title: "One" },
    { id: "ses-2", title: "Two" },
  ]
  const port: RemoteSessionsPort = {
    async list(baseUrl, headers) {
      calls.push({ method: "list", baseUrl, headers })
      return sessions
    },
    async create(baseUrl, input, headers) {
      calls.push({ method: "create", baseUrl, headers, title: input.title })
      return { id: "ses-new", title: input.title }
    },
    async prompt(baseUrl, sessionID, text, headers) {
      calls.push({ method: "prompt", baseUrl, headers, sessionID, text })
      return { queued: true, messageID: "msg-1" }
    },
    async waitIdle(baseUrl, sessionID, timeoutMs, headers) {
      calls.push({ method: "waitIdle", baseUrl, headers, sessionID, timeoutMs })
      return { idle: true }
    },
    async interrupt(baseUrl, sessionID, headers) {
      calls.push({ method: "interrupt", baseUrl, headers, sessionID })
      return { aborted: true }
    },
    ...overrides,
  }
  return { port, calls }
}

async function initTools(
  config: RemoteSessionsConfig,
  deps: Parameters<typeof createRemoteSessionsFeature>[0] = {},
  services?: Map<string, unknown>,
): Promise<{ feature: ReturnType<typeof createRemoteSessionsFeature>; tools: Record<string, V1ToolDefinition> }> {
  const feature = createRemoteSessionsFeature(deps)
  const registration = await feature.init(makeCtx(config, services))
  return { feature, tools: registration.tools as Record<string, V1ToolDefinition> }
}

async function runTool(
  tools: Record<string, V1ToolDefinition>,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const tool = tools[name]
  if (!tool) throw new Error(`missing tool ${name}`)
  return asRecord(await tool.execute(args, toolCtx))
}

describe("HttpRemoteSessions.list", () => {
  test("#given a measured v2 envelope #when list runs #then it hits GET /api/session and normalizes sessions", async () => {
    const { fetchFn, calls } = fakeFetch(() =>
      jsonResponse({
        data: [
          { id: "ses-1", title: "One", location: { directory: "/work/a" }, time: { created: 10, updated: 20 } },
          { id: "ses-2", directory: "/work/b", parentID: "ses-1" },
          { nope: true },
        ],
        cursor: { previous: null, next: null },
      }),
    )
    const client = new HttpRemoteSessions({ fetch: fetchFn })
    const sessions = await client.list(BASE)
    expect(calls).toHaveLength(1)
    expect(pathOf(calls[0]!)).toBe("/api/session")
    expect(sessions).toEqual([
      { id: "ses-1", title: "One", directory: "/work/a", created: 10, updated: 20 },
      { id: "ses-2", directory: "/work/b", parentID: "ses-1" },
    ])
  })

  test("#given /api/session 404s #when list runs #then it falls back to GET /session?roots=false and unwraps the array", async () => {
    const { fetchFn, calls } = fakeFetch((call) =>
      pathOf(call) === "/api/session"
        ? jsonResponse({ error: "no route" }, 404)
        : jsonResponse([{ id: "ses-9", title: "Wrapped" }]),
    )
    const sessions = await new HttpRemoteSessions({ fetch: fetchFn }).list(`${BASE}/`)
    expect(sessions).toEqual([{ id: "ses-9", title: "Wrapped" }])
    expect(calls.map((c) => pathOf(c))).toEqual(["/api/session", "/session?roots=false"])
  })

  test("#given a 500 response #when list runs #then it throws RemoteError with status and no header values", async () => {
    const { fetchFn } = fakeFetch(() => jsonResponse({ error: "boom" }, 500))
    const client = new HttpRemoteSessions({ fetch: fetchFn })
    let caught: unknown
    try {
      await client.list(BASE, { Authorization: "Bearer SUPER-SECRET-TOKEN" })
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(RemoteError)
    expect((caught as RemoteError).status).toBe(500)
    expect((caught as Error).message).not.toContain("SUPER-SECRET-TOKEN")
    expect((caught as Error).message).toContain("/api/session")
  })
})

describe("HttpRemoteSessions.create", () => {
  test("#given a title #when create runs #then it POSTs {title} to /api/session and normalizes the {data} reply", async () => {
    const { fetchFn, calls } = fakeFetch(() =>
      jsonResponse({ data: { id: "ses-new", title: "Hello", location: { directory: "/work/a" }, time: { created: 1, updated: 2 } } }),
    )
    const session = await new HttpRemoteSessions({ fetch: fetchFn }).create(BASE, { title: "Hello" })
    expect(calls[0]!.method).toBe("POST")
    expect(pathOf(calls[0]!)).toBe("/api/session")
    expect(calls[0]!.body).toEqual({ title: "Hello" })
    expect(session).toEqual({ id: "ses-new", title: "Hello", directory: "/work/a", created: 1, updated: 2 })
  })

  test("#given /api/session 404s #when create runs #then it falls back to POST /session", async () => {
    const { fetchFn, calls } = fakeFetch((call) =>
      pathOf(call) === "/api/session" ? jsonResponse({ error: "no route" }, 404) : jsonResponse({ id: "ses-legacy", title: "Hello" }),
    )
    const session = await new HttpRemoteSessions({ fetch: fetchFn }).create(BASE, { title: "Hello" })
    expect(session).toEqual({ id: "ses-legacy", title: "Hello" })
    expect(calls.map((c) => `${c.method} ${pathOf(c)}`)).toEqual(["POST /api/session", "POST /session"])
  })
})

describe("HttpRemoteSessions.prompt", () => {
  test("#given the measured v2 prompt route works #when prompt runs #then it POSTs {text} to /api/session/:id/prompt and returns the nested message id", async () => {
    const { fetchFn, calls } = fakeFetch(() => jsonResponse({ data: { id: "msg-42", type: "user", payload: { text: "hi there" } } }))
    const result = await new HttpRemoteSessions({ fetch: fetchFn }).prompt(BASE, "ses-1", "hi there")
    expect(pathOf(calls[0]!)).toBe("/api/session/ses-1/prompt")
    expect(calls[0]!.body).toEqual({ text: "hi there" })
    expect(result).toEqual({ queued: true, messageID: "msg-42" })
  })

  test("#given the v2 prompt route 405s #when prompt runs #then it falls back to v1 /message parts and caches the working path", async () => {
    const { fetchFn, calls } = fakeFetch((call) =>
      pathOf(call) === "/api/session/ses-1/prompt"
        ? jsonResponse({ error: "no route" }, 405)
        : jsonResponse({ info: { id: "msg-7" } }),
    )
    const client = new HttpRemoteSessions({ fetch: fetchFn })
    const first = await client.prompt(BASE, "ses-1", "hello")
    expect(first).toEqual({ queued: true, messageID: "msg-7" })
    expect(calls.map((c) => pathOf(c))).toEqual(["/api/session/ses-1/prompt", "/session/ses-1/message"])
    expect(calls[1]!.body).toEqual({ parts: [{ type: "text", text: "hello" }] })
    const second = await client.prompt(BASE, "ses-1", "again")
    expect(second.queued).toBe(true)
    // Cached: the second prompt goes straight to the working v1 path.
    expect(calls.map((c) => pathOf(c))).toEqual([
      "/api/session/ses-1/prompt",
      "/session/ses-1/message",
      "/session/ses-1/message",
    ])
  })

  test("#given every prompt path 404s #when prompt runs #then it throws RemoteError with status 404", async () => {
    const { fetchFn } = fakeFetch(() => jsonResponse({ error: "nope" }, 404))
    await expect(new HttpRemoteSessions({ fetch: fetchFn }).prompt(BASE, "ses-1", "x")).rejects.toMatchObject({
      name: "RemoteError",
      status: 404,
    })
  })
})

describe("HttpRemoteSessions.interrupt and waitIdle", () => {
  test("#given the v2 interrupt returns {interrupted:true} #when interrupt runs #then aborted is true via /api/session/:id/interrupt", async () => {
    const { fetchFn, calls } = fakeFetch(() => jsonResponse({ interrupted: true }))
    const result = await new HttpRemoteSessions({ fetch: fetchFn }).interrupt(BASE, "ses-1")
    expect(pathOf(calls[0]!)).toBe("/api/session/ses-1/interrupt")
    expect(calls[0]!.method).toBe("POST")
    expect(result).toEqual({ aborted: true })
  })

  test("#given interrupt returns {interrupted:false} #when interrupt runs #then aborted is false", async () => {
    const { fetchFn } = fakeFetch(() => jsonResponse({ interrupted: false }))
    expect(await new HttpRemoteSessions({ fetch: fetchFn }).interrupt(BASE, "ses-1")).toEqual({ aborted: false })
  })

  test("#given the v2 interrupt 404s #when interrupt runs #then it falls back to v1 abort", async () => {
    const { fetchFn, calls } = fakeFetch((call) =>
      pathOf(call) === "/api/session/ses-1/interrupt" ? jsonResponse({ error: "no route" }, 404) : jsonResponse(true),
    )
    const result = await new HttpRemoteSessions({ fetch: fetchFn }).interrupt(BASE, "ses-1")
    expect(result).toEqual({ aborted: true })
    expect(calls.map((c) => pathOf(c))).toEqual(["/api/session/ses-1/interrupt", "/session/ses-1/abort"])
  })

  test("#given v2 assistant messages finish on the third poll #when waitIdle runs #then it polls /api/session/:id/message with injected sleep until idle", async () => {
    const busy = { data: [{ id: "m1", type: "assistant", time: { created: 1 } }], cursor: { previous: null, next: null } }
    const done = {
      data: [{ id: "m1", type: "assistant", finish: "stop", time: { created: 1, completed: 9 } }],
      cursor: { previous: null, next: null },
    }
    let polls = 0
    const { fetchFn, calls } = fakeFetch(() => {
      polls += 1
      return jsonResponse(polls < 3 ? busy : done)
    })
    const sleeps: number[] = []
    const client = new HttpRemoteSessions({
      fetch: fetchFn,
      pollIntervalMs: 10,
      sleep: async (ms) => {
        sleeps.push(ms)
      },
    })
    const result = await client.waitIdle(BASE, "ses-1", 1000)
    expect(result).toEqual({ idle: true })
    expect(polls).toBe(3)
    expect(sleeps).toEqual([10, 10])
    expect(calls.every((c) => pathOf(c) === "/api/session/ses-1/message")).toBe(true)
  })

  test("#given no assistant ever finishes #when waitIdle runs #then it stops at the timeout budget, bounded", async () => {
    let polls = 0
    const { fetchFn } = fakeFetch(() => {
      polls += 1
      return jsonResponse({ data: [{ id: "m1", type: "assistant", time: { created: 1 } }] })
    })
    const client = new HttpRemoteSessions({ fetch: fetchFn, pollIntervalMs: 10, sleep: async () => {} })
    const result = await client.waitIdle(BASE, "ses-1", 25)
    expect(result).toEqual({ idle: false })
    expect(polls).toBeGreaterThan(0)
    expect(polls).toBeLessThanOrEqual(5)
  })

  test("#given only a finish timestamp with a zero budget #when waitIdle runs #then the first poll already reports idle", async () => {
    const { fetchFn } = fakeFetch(() =>
      jsonResponse({ data: [{ id: "m1", type: "assistant", time: { created: 1, completed: 5 } }] }),
    )
    const client = new HttpRemoteSessions({ fetch: fetchFn, sleep: async () => {} })
    expect(await client.waitIdle(BASE, "ses-1", 0)).toEqual({ idle: true })
  })

  test("#given a newest-first v2 list whose newest assistant is unfinished #when waitIdle runs #then it does not mistake the older finished assistant for idle", async () => {
    const { fetchFn } = fakeFetch(() =>
      jsonResponse({
        data: [
          { id: "m2", type: "assistant", time: { created: 20 } },
          { id: "m1", type: "assistant", finish: "stop", time: { created: 1, completed: 5 } },
        ],
      }),
    )
    const client = new HttpRemoteSessions({ fetch: fetchFn, sleep: async () => {} })
    expect(await client.waitIdle(BASE, "ses-1", 0)).toEqual({ idle: false })
  })

  test("#given the v2 message list 404s #when waitIdle runs #then it falls back to the v1 message list", async () => {
    const { fetchFn, calls } = fakeFetch((call) =>
      pathOf(call) === "/api/session/ses-1/message"
        ? jsonResponse({ error: "no route" }, 404)
        : jsonResponse([{ info: { id: "m1", role: "assistant", finish: "stop", time: { created: 1, completed: 9 } } }]),
    )
    const client = new HttpRemoteSessions({ fetch: fetchFn, sleep: async () => {} })
    expect(await client.waitIdle(BASE, "ses-1", 0)).toEqual({ idle: true })
    expect(calls.map((c) => pathOf(c))).toEqual(["/api/session/ses-1/message", "/session/ses-1/message"])
  })
})

describe("headersEnv resolution", () => {
  const entry: RemoteConfigEntry = { baseUrl: BASE, headersEnv: "OMO_TEST_REMOTE_HEADERS" }

  test("#given the env var holds a JSON header object #when resolved #then those headers are used", () => {
    const resolved = resolveRemoteHeadersDetailed(entry, {
      OMO_TEST_REMOTE_HEADERS: JSON.stringify({ Authorization: "Bearer tok-1", "X-Team": "blue" }),
    })
    expect(resolved.headers).toEqual({ Authorization: "Bearer tok-1", "X-Team": "blue" })
    expect(resolved.headersEnvSet).toBe(true)
  })

  test("#given the env var holds a bare token #when resolved #then it becomes a Bearer authorization header", () => {
    expect(resolveRemoteHeaders(entry, { OMO_TEST_REMOTE_HEADERS: "tok-2" })).toEqual({
      Authorization: "Bearer tok-2",
    })
  })

  test("#given the env var is unset #when resolved #then no headers are produced", () => {
    const resolved = resolveRemoteHeadersDetailed(entry, {})
    expect(resolved.headers).toEqual({})
    expect(resolved.headersEnvSet).toBe(false)
  })

  test("#given the env var holds invalid JSON #when resolved #then it reports unresolved instead of throwing", () => {
    const resolved = resolveRemoteHeadersDetailed(entry, { OMO_TEST_REMOTE_HEADERS: "{not-json" })
    expect(resolved.headers).toEqual({})
    expect(resolved.unresolved).toBe(true)
  })

  test("#given a feature wired via deps.env #when remote_list runs #then the port receives the env-resolved headers, and none when unset", async () => {
    const env: Record<string, string | undefined> = {
      OMO_TEST_REMOTE_HEADERS: JSON.stringify({ Authorization: "Bearer env-tok" }),
    }
    const first = stubPort()
    const { tools } = await initTools(
      { remotes: { desk: { baseUrl: BASE, headersEnv: "OMO_TEST_REMOTE_HEADERS" } } },
      { port: first.port, env },
    )
    await runTool(tools, "remote_list", {})
    expect(first.calls[0]?.headers).toEqual({ Authorization: "Bearer env-tok" })

    delete env["OMO_TEST_REMOTE_HEADERS"]
    const second = stubPort()
    const { tools: tools2 } = await initTools(
      { remotes: { desk: { baseUrl: BASE, headersEnv: "OMO_TEST_REMOTE_HEADERS" } } },
      { port: second.port, env },
    )
    await runTool(tools2, "remote_list", {})
    expect(second.calls[0]?.headers).toEqual({})
  })
})

describe("remote-sessions microlith", () => {
  test("#given the factory #when inspected #then it is named remote-sessions with soft requires and five tool claims", async () => {
    const { feature, tools } = await initTools({ remotes: { desk: { baseUrl: BASE } } }, { port: stubPort().port })
    expect(feature.name).toBe("remote-sessions")
    expect(feature.requires).toEqual(["device-relay-protocol", "device-bootstrap"])
    expect(feature.claims?.tools).toEqual(["remote_status", "remote_list", "remote_create", "remote_prompt", "remote_interrupt"])
    expect(Object.keys(tools).sort()).toEqual(
      ["remote_create", "remote_interrupt", "remote_list", "remote_prompt", "remote_status"].sort(),
    )
  })

  test("#given no relay services registered #when remote_status runs #then missing soft requires are explained, not thrown", async () => {
    const { port } = stubPort()
    const { tools } = await initTools({ remotes: { desk: { baseUrl: BASE } } }, { port })
    const status = await runTool(tools, "remote_status", {})
    expect(status["missingRequires"]).toEqual(["device-relay-protocol", "device-bootstrap"])
    expect(status["requires"]).toEqual([
      { name: "device-relay-protocol", available: false },
      { name: "device-bootstrap", available: false },
    ])
    expect(String(status["note"])).toContain("soft requirements")
  })

  test("#given one relay service registered #when remote_status runs #then only the other requirement is missing", async () => {
    const { port } = stubPort()
    const services = new Map<string, unknown>([["device-relay-protocol", { ok: true }]])
    const { tools } = await initTools({ remotes: { desk: { baseUrl: BASE } } }, { port }, services)
    const status = await runTool(tools, "remote_status", {})
    expect(status["missingRequires"]).toEqual(["device-bootstrap"])
  })

  test("#given a remote with a baseUrl and one without #when remote_status runs #then the broken one gets an honest per-remote error and the good one a live count", async () => {
    const { port, calls } = stubPort()
    const { tools } = await initTools(
      { remotes: { desk: { baseUrl: BASE }, broken: {} }, activeRemote: "desk", sshTunnel: { desk: "ssh -L 4096:127.0.0.1:4096 desk-host" } },
      { port },
    )
    const status = await runTool(tools, "remote_status", {})
    const remotes = status["remotes"] as Array<Record<string, unknown>>
    const desk = remotes.find((r) => r["name"] === "desk")
    const broken = remotes.find((r) => r["name"] === "broken")
    expect(desk).toMatchObject({ reachable: true, sessionCount: 2, provenance: "remote:desk", active: true })
    expect(broken?.["missingBaseUrl"]).toBe(true)
    expect(broken?.["reachable"]).toBe(false)
    expect(String(broken?.["error"])).toContain("baseUrl")
    expect(broken?.["provenance"]).toBe("remote:broken")
    expect(status["configuredRemotes"]).toEqual(["desk", "broken"])
    expect(status["sshTunnel"]).toEqual({ desk: "ssh -L 4096:127.0.0.1:4096 desk-host" })
    // The broken remote was never probed.
    expect(calls.map((c) => c.baseUrl)).toEqual([BASE])
  })

  test("#given an unreachable remote #when remote_status runs #then reachability failure is data, not a throw", async () => {
    const { port } = stubPort({
      async list() {
        throw new RemoteError("remote GET /session?roots=false failed with status 503", 503)
      },
    })
    const { tools } = await initTools({ remotes: { desk: { baseUrl: BASE } } }, { port })
    const status = await runTool(tools, "remote_status", {})
    const [desk] = status["remotes"] as Array<Record<string, unknown>>
    expect(desk?.["reachable"]).toBe(false)
    expect(String(desk?.["error"])).toContain("503")
  })

  test("#given an unknown remote name #when remote_list runs #then it returns an honest error naming the configured remotes", async () => {
    const { port, calls } = stubPort()
    const { tools } = await initTools({ remotes: { desk: { baseUrl: BASE }, laptop: { baseUrl: "http://laptop:4096" } } }, { port })
    const result = await runTool(tools, "remote_list", { remote: "nope" })
    expect(result["code"]).toBe("unknown_remote")
    expect(String(result["error"])).toContain('unknown remote "nope"')
    expect(result["configuredRemotes"]).toEqual(["desk", "laptop"])
    expect(calls).toHaveLength(0)
  })

  test("#given no remote selected and several configured #when remote_list runs #then it refuses instead of guessing", async () => {
    const { port, calls } = stubPort()
    const { tools } = await initTools({ remotes: { desk: { baseUrl: BASE }, laptop: { baseUrl: "http://laptop:4096" } } }, { port })
    const result = await runTool(tools, "remote_list", {})
    expect(result["code"]).toBe("no_remote_selected")
    expect(calls).toHaveLength(0)
  })

  test("#given activeRemote in config #when remote_list runs without a remote arg #then it uses the active remote and annotates provenance", async () => {
    const { port, calls } = stubPort()
    const { tools } = await initTools(
      { remotes: { desk: { baseUrl: BASE }, laptop: { baseUrl: "http://laptop:4096" } }, activeRemote: "laptop" },
      { port },
    )
    const result = await runTool(tools, "remote_list", {})
    expect(calls[0]?.baseUrl).toBe("http://laptop:4096")
    expect(result["remote"]).toBe("laptop")
    expect(result["provenance"]).toBe("remote:laptop")
    expect(result["count"]).toBe(2)
    const sessions = result["sessions"] as Array<Record<string, unknown>>
    expect(sessions[0]).toMatchObject({ id: "ses-1", provenance: "remote:laptop" })
  })

  test("#given a title #when remote_create runs #then the created session carries provenance", async () => {
    const { port, calls } = stubPort()
    const { tools } = await initTools({ remotes: { desk: { baseUrl: BASE } } }, { port })
    const result = await runTool(tools, "remote_create", { title: "Hello" })
    expect(calls[0]).toMatchObject({ method: "create", baseUrl: BASE, title: "Hello" })
    expect(result["sessionID"]).toBe("ses-new")
    expect(result["provenance"]).toBe("remote:desk")
    expect(result["session"]).toMatchObject({ id: "ses-new", provenance: "remote:desk" })
  })

  test("#given waitMs #when remote_prompt runs #then it prompts, waits idle, and returns queued/messageID/idle with provenance", async () => {
    const { port, calls } = stubPort()
    const { tools } = await initTools({ remotes: { desk: { baseUrl: BASE } } }, { port })
    const result = await runTool(tools, "remote_prompt", { sessionID: "ses-1", text: "do it", waitMs: 5000 })
    expect(result).toMatchObject({
      remote: "desk",
      sessionID: "ses-1",
      queued: true,
      messageID: "msg-1",
      idle: true,
      provenance: "remote:desk",
    })
    expect(calls.map((c) => c.method)).toEqual(["prompt", "waitIdle"])
    expect(calls[1]?.timeoutMs).toBe(5000)
  })

  test("#given no waitMs #when remote_prompt runs #then idle is omitted", async () => {
    const { port, calls } = stubPort()
    const { tools } = await initTools({ remotes: { desk: { baseUrl: BASE } } }, { port })
    const result = await runTool(tools, "remote_prompt", { sessionID: "ses-1", text: "do it" })
    expect(result["queued"]).toBe(true)
    expect("idle" in result).toBe(false)
    expect(calls.map((c) => c.method)).toEqual(["prompt"])
  })

  test("#given empty text #when remote_prompt runs #then it refuses before touching the port", async () => {
    const { port, calls } = stubPort()
    const { tools } = await initTools({ remotes: { desk: { baseUrl: BASE } } }, { port })
    const result = await runTool(tools, "remote_prompt", { sessionID: "ses-1", text: "  " })
    expect(result["code"]).toBe("invalid_arguments")
    expect(calls).toHaveLength(0)
  })

  test("#given a sessionID #when remote_interrupt runs #then it reports aborted with provenance", async () => {
    const { port, calls } = stubPort()
    const { tools } = await initTools({ remotes: { desk: { baseUrl: BASE } } }, { port })
    const result = await runTool(tools, "remote_interrupt", { sessionID: "ses-1" })
    expect(result).toMatchObject({ remote: "desk", sessionID: "ses-1", aborted: true, provenance: "remote:desk" })
    expect(calls[0]?.method).toBe("interrupt")
  })

  test("#given the port throws RemoteError #when remote_list runs #then the tool returns the sanitized status, not a throw", async () => {
    const { port } = stubPort({
      async list() {
        throw new RemoteError("remote GET /session?roots=false failed with status 401", 401)
      },
    })
    const { tools } = await initTools({ remotes: { desk: { baseUrl: BASE } } }, { port })
    const result = await runTool(tools, "remote_list", {})
    expect(result).toMatchObject({ code: "remote_error", status: 401, provenance: "remote:desk" })
  })
})

describe("parseRemoteSessionsConfig", () => {
  test("#given url-alias and string remotes #when parsed #then baseUrl is filled and missing baseUrl entries are preserved", () => {
    const config = parseRemoteSessionsConfig({
      remotes: {
        desk: { url: "http://desk:4096", headersEnv: "DESK_HEADERS" },
        laptop: "http://laptop:4096",
        broken: {},
        junk: 42,
      },
      activeRemote: "desk",
      sshTunnel: { desk: "ssh -L 1:1 desk-host", bad: 7 },
    })
    expect(config.remotes?.["desk"]).toEqual({ baseUrl: "http://desk:4096", headersEnv: "DESK_HEADERS" })
    expect(config.remotes?.["laptop"]).toEqual({ baseUrl: "http://laptop:4096" })
    expect(config.remotes?.["broken"]).toEqual({})
    expect(config.remotes?.["junk"]).toEqual({})
    expect(config.activeRemote).toBe("desk")
    expect(config.sshTunnel).toEqual({ desk: "ssh -L 1:1 desk-host" })
  })

  test("#given non-record input #when parsed #then it yields an empty config", () => {
    expect(parseRemoteSessionsConfig(undefined)).toEqual({})
    expect(parseRemoteSessionsConfig("desk")).toEqual({})
  })
})

describe("kernel wiring", () => {
  test("#given durable config keyed by feature name #when composed through the kernel context #then tools resolve remotes from it", async () => {
    const { port, calls } = stubPort()
    const feature = createRemoteSessionsFeature({ port })
    const composed = createFeatureContext({
      client: mockClient,
      directory: "/tmp/widget",
      durableConfig: {
        "remote-sessions": { remotes: { desk: { baseUrl: BASE } } },
      },
    })
    const registration = await feature.init(composed.forFeature(feature))
    const tools = registration.tools as Record<string, V1ToolDefinition>
    const result = await runTool(tools, "remote_list", {})
    expect(result["remote"]).toBe("desk")
    expect(calls[0]?.baseUrl).toBe(BASE)
  })
})
