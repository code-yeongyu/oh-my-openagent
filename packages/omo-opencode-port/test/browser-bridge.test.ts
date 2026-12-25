// given / when / then
import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ToolContext } from "../src/kernel/host-types.ts"
import type { FeatureContext } from "../src/kernel/micro-feature.ts"
import {
  BROWSER_BRIDGE_DEFAULT_PORT,
  BROWSER_BRIDGE_LOOPBACK_HOST,
  BROWSER_BRIDGE_TOOLS,
  createBrowserBridgeFeature,
  createHttpCdpTransport,
  type BrowserBridgeToolDefinition,
  type CdpSession,
  type CdpTransport,
} from "../src/features/browser-bridge.ts"

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])

class FakeSession implements CdpSession {
  sent: Array<{ method: string; params?: Record<string, unknown> }> = []
  closed = false
  constructor(
    readonly wsUrl: string,
    private readonly onSend: (method: string, params?: Record<string, unknown>) => unknown,
  ) {}
  async send(method: string, params?: Record<string, unknown>): Promise<unknown> {
    this.sent.push({ method, params })
    return this.onSend(method, params)
  }
  close(): void {
    this.closed = true
  }
}

class FakeTransport implements CdpTransport {
  fetchCalls: string[] = []
  connectCalls: string[] = []
  sessions: FakeSession[] = []
  sent: Array<{ wsUrl: string; method: string; params?: Record<string, unknown> }> = []
  version: Record<string, unknown> = {
    Browser: "Chrome/146.0.0.0",
    "Protocol-Version": "1.3",
    webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/fake-browser",
  }
  targets: Array<Record<string, unknown>> = [
    {
      id: "page-1",
      type: "page",
      title: "Example",
      url: "https://example.com/",
      webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/page-1",
    },
    { id: "bg-1", type: "service_worker", title: "", url: "chrome-extension://x/bg.js" },
  ]

  async fetchJson(url: string): Promise<unknown> {
    this.fetchCalls.push(url)
    if (url.endsWith("/json/version")) return this.version
    if (url.endsWith("/json/list")) return this.targets
    throw new Error(`unexpected fetch ${url}`)
  }

  async connect(wsUrl: string): Promise<CdpSession> {
    this.connectCalls.push(wsUrl)
    const session = new FakeSession(wsUrl, (method, params) => {
      this.sent.push({ wsUrl, method, params })
      return this.respond(method, params)
    })
    this.sessions.push(session)
    return session
  }

  private respond(method: string, params?: Record<string, unknown>): unknown {
    if (method === "Page.navigate") return { frameId: "frame-1", loaderId: "loader-1" }
    if (method === "Runtime.evaluate") {
      const expression = String(params?.["expression"] ?? "")
      if (expression.includes("throwBad")) {
        return {
          result: { type: "object", className: "Error" },
          exceptionDetails: {
            text: "Uncaught",
            exception: { type: "object", subtype: "error", description: "Error: bad expr" },
          },
        }
      }
      return { result: { type: "number", value: 42 } }
    }
    if (method === "Page.captureScreenshot") {
      return { data: Buffer.from(PNG_BYTES).toString("base64") }
    }
    if (method === "Input.dispatchMouseEvent" || method === "Input.insertText") return {}
    if (method === "Target.getTargets") return { targetInfos: this.targets }
    return {}
  }
}

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeCtx(agentDir: string, services = new Map<string, unknown>()): FeatureContext {
  return {
    log: () => {},
    location: { directory: "/tmp", worktree: "/tmp" },
    options: {},
    config: {},
    client: {
      session: {
        prompt: async () => null,
        promptAsync: async () => null,
        messages: async () => null,
        abort: async () => null,
      },
    },
    storage: {
      get: async () => undefined,
      set: async () => {},
      delete: async () => {},
    },
    paths: { agentDir, dataDir: join(agentDir, "data"), projectDir: "/tmp" },
    injector: {
      inject: async () => ({ status: "dispatched" }),
      isActive: async () => false,
    },
    services,
    deferStartupWork: () => {},
  }
}

function toolCtx(sessionID = "ses-1"): ToolContext {
  return { sessionID, ask: async () => undefined, abort: () => {} }
}

type Handler = (...args: unknown[]) => Promise<unknown>

async function setup(
  transport = new FakeTransport(),
  opts: { withServices?: boolean } = {},
) {
  const agentDir = makeTempDir("omo-browser-bridge-agent-")
  const services = new Map<string, unknown>()
  if (opts.withServices) {
    services.set("browser", {})
    services.set("desktop-toolkit", {})
  }
  const feature = createBrowserBridgeFeature({ transport })
  const registration = await feature.init(makeCtx(agentDir, services))
  const tools = registration.tools as Record<string, BrowserBridgeToolDefinition>
  const hook = registration.hooks?.find((h) => h.slot === "prompt.admission")
  if (!hook) throw new Error("no prompt.admission hook")
  return {
    feature,
    registration,
    tools,
    transport,
    agentDir,
    promptHandler: hook.handler as Handler,
    promptHook: hook,
  }
}

class FakeWebSocket {
  static instances: FakeWebSocket[] = []
  readyState = 0
  onopen: ((event: unknown) => void) | null = null
  onerror: ((event: unknown) => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onclose: ((event: unknown) => void) | null = null
  sent: string[] = []
  private listeners = new Map<string, Array<(event: { data: unknown }) => void>>()
  replyMode: "ok" | "error" | "hold" = "ok"

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this)
    queueMicrotask(() => {
      this.readyState = 1
      this.dispatch("open", { data: undefined })
    })
  }

  addEventListener(type: string, listener: (event: { data: unknown }) => void): void {
    const list = this.listeners.get(type) ?? []
    list.push(listener)
    this.listeners.set(type, list)
  }

  private dispatch(type: string, event: { data: unknown }): void {
    if (type === "open") this.onopen?.(event)
    if (type === "message") this.onmessage?.(event)
    if (type === "close") this.onclose?.(event)
    for (const listener of this.listeners.get(type) ?? []) listener(event)
  }

  send(data: string): void {
    this.sent.push(data)
    const msg = JSON.parse(data) as { id: number; method: string }
    if (this.replyMode === "hold") return
    queueMicrotask(() => {
      if (this.replyMode === "error") {
        this.dispatch("message", {
          data: JSON.stringify({ id: msg.id, error: { message: `failed:${msg.method}` } }),
        })
      } else {
        this.dispatch("message", {
          data: JSON.stringify({ id: msg.id, result: { echoed: msg.method } }),
        })
      }
    })
  }

  replyNow(id: number, result: unknown): void {
    this.dispatch("message", { data: JSON.stringify({ id, result }) })
  }

  close(): void {
    this.readyState = 3
    this.dispatch("close", { data: undefined })
  }
}

describe("browser-bridge claims", () => {
  test("#given the factory #when inspected #then it is soft-gated on browser and desktop-toolkit and claims the ten tools", async () => {
    // given
    const { feature, tools } = await setup()
    // then
    expect(feature.name).toBe("browser-bridge")
    expect(feature.requires).toEqual(["browser", "desktop-toolkit"])
    expect(feature.provides).toEqual(["browser-bridge"])
    expect(feature.claims?.tools).toEqual([...BROWSER_BRIDGE_TOOLS])
    expect(Object.keys(tools).sort()).toEqual([...BROWSER_BRIDGE_TOOLS].sort())
  })

  test("#given the prompt hook #when inspected #then it is an open prompt.admission hook", async () => {
    // given
    const { promptHook } = await setup()
    // then
    expect(promptHook.mode).toBe("open")
  })
})

describe("browser_bridge_status", () => {
  test("#given no browser or desktop services #when status runs #then it reports degraded stopped=false attached=false without throwing", async () => {
    // given
    const { tools } = await setup()
    // when
    const result = await tools["browser_bridge_status"]!.execute({}, toolCtx())
    // then
    expect(result["ok"]).toBe(true)
    expect(result["stopped"]).toBe(false)
    expect(result["attached"]).toBe(false)
    expect(result["degraded"]).toBe(true)
    expect(result["missing"]).toEqual(["browser", "desktop-toolkit"])
    expect(result["host"]).toBe(BROWSER_BRIDGE_LOOPBACK_HOST)
  })

  test("#given both soft services present #when status runs #then degraded is false", async () => {
    // given
    const { tools } = await setup(new FakeTransport(), { withServices: true })
    // when
    const result = await tools["browser_bridge_status"]!.execute({}, toolCtx())
    // then
    expect(result["degraded"]).toBe(false)
    expect(result["missing"]).toEqual([])
  })
})

describe("browser_bridge_attach", () => {
  test("#given a fake transport #when attach runs with the default port #then it discovers version over loopback and returns targets", async () => {
    // given
    const transport = new FakeTransport()
    const { tools } = await setup(transport)
    // when
    const result = await tools["browser_bridge_attach"]!.execute({}, toolCtx())
    // then
    expect(result["ok"]).toBe(true)
    expect(result["attached"]).toBe(true)
    expect(result["port"]).toBe(BROWSER_BRIDGE_DEFAULT_PORT)
    expect(result["host"]).toBe("127.0.0.1")
    expect(result["browser"]).toContain("Chrome")
    expect(result["protocolVersion"]).toBe("1.3")
    expect(transport.fetchCalls).toContain(`http://127.0.0.1:${BROWSER_BRIDGE_DEFAULT_PORT}/json/version`)
    expect(transport.fetchCalls).toContain(`http://127.0.0.1:${BROWSER_BRIDGE_DEFAULT_PORT}/json/list`)
    expect(transport.connectCalls).toContain("ws://127.0.0.1:9222/devtools/browser/fake-browser")
    const targets = result["targets"] as Array<Record<string, unknown>>
    expect(targets).toHaveLength(2)
    expect(targets[0]!["targetId"]).toBe("page-1")
  })

  test("#given an explicit port #when attach runs #then both discovery URLs use that loopback port", async () => {
    // given
    const transport = new FakeTransport()
    const { tools } = await setup(transport)
    // when
    const result = await tools["browser_bridge_attach"]!.execute({ port: 9333 }, toolCtx())
    // then
    expect(result["ok"]).toBe(true)
    expect(result["port"]).toBe(9333)
    expect(transport.fetchCalls[0]).toBe("http://127.0.0.1:9333/json/version")
  })

  test("#given a localhost host #when attach runs #then the endpoint is still forced to 127.0.0.1", async () => {
    // given
    const transport = new FakeTransport()
    const { tools } = await setup(transport)
    // when
    const result = await tools["browser_bridge_attach"]!.execute({ host: "localhost", port: 9222 }, toolCtx())
    // then
    expect(result["ok"]).toBe(true)
    expect(transport.fetchCalls[0]).toBe("http://127.0.0.1:9222/json/version")
  })

  test("#given a non-loopback host #when attach runs #then it is refused and no discovery fetch happens", async () => {
    // given
    const transport = new FakeTransport()
    const { tools } = await setup(transport)
    // when
    const result = await tools["browser_bridge_attach"]!.execute({ host: "192.168.1.5", port: 9222 }, toolCtx())
    // then
    expect(result["ok"]).toBe(false)
    expect(String(result["error"])).toContain("non-loopback")
    expect(transport.fetchCalls).toEqual([])
    const status = await tools["browser_bridge_status"]!.execute({}, toolCtx())
    expect(status["attached"]).toBe(false)
  })

  test("#given a non-loopback endpoint #when attach runs #then it is refused before any fetch", async () => {
    // given
    const transport = new FakeTransport()
    const { tools } = await setup(transport)
    // when
    const result = await tools["browser_bridge_attach"]!.execute(
      { endpoint: "http://example.com:9222/json/version" },
      toolCtx(),
    )
    // then
    expect(result["ok"]).toBe(false)
    expect(String(result["error"])).toContain("non-loopback")
    expect(transport.fetchCalls).toEqual([])
  })

  test("#given invalid ports #when attach runs #then each is refused without a fetch", async () => {
    // given
    const transport = new FakeTransport()
    const { tools } = await setup(transport)
    // when / then
    for (const port of [0, 65536, -1, 1.5, "abc"]) {
      const result = await tools["browser_bridge_attach"]!.execute({ port }, toolCtx())
      expect(result["ok"]).toBe(false)
      expect(String(result["error"])).toContain("invalid port")
    }
    expect(transport.fetchCalls).toEqual([])
  })
})

describe("browser_bridge_list_targets", () => {
  test("#given an attached fake #when list runs #then targets carry both id and targetId with type url title", async () => {
    // given
    const { tools } = await setup()
    await tools["browser_bridge_attach"]!.execute({}, toolCtx())
    // when
    const result = await tools["browser_bridge_list_targets"]!.execute({}, toolCtx())
    // then
    expect(result["ok"]).toBe(true)
    const targets = result["targets"] as Array<Record<string, unknown>>
    expect(targets[0]).toMatchObject({
      id: "page-1",
      targetId: "page-1",
      type: "page",
      url: "https://example.com/",
      title: "Example",
    })
  })

  test("#given no attach yet #when list runs #then it reports not attached", async () => {
    // given
    const { tools } = await setup()
    // when
    const result = await tools["browser_bridge_list_targets"]!.execute({}, toolCtx())
    // then
    expect(result["ok"]).toBe(false)
    expect(result["reason"]).toBe("not_attached")
  })
})

describe("target operations over the fake transport", () => {
  test("#given an attached page target #when navigate runs #then Page.navigate is sent to that target session", async () => {
    // given
    const transport = new FakeTransport()
    const { tools } = await setup(transport)
    await tools["browser_bridge_attach"]!.execute({}, toolCtx())
    // when
    const result = await tools["browser_bridge_navigate"]!.execute(
      { targetId: "page-1", url: "https://example.org/next" },
      toolCtx(),
    )
    // then
    expect(result["ok"]).toBe(true)
    expect(result["targetId"]).toBe("page-1")
    expect(result["url"]).toBe("https://example.org/next")
    const nav = transport.sent.find((entry) => entry.method === "Page.navigate")
    expect(nav).toBeDefined()
    expect(nav!.wsUrl).toContain("/devtools/page/page-1")
    expect(nav!.params).toMatchObject({ targetId: "page-1", url: "https://example.org/next" })
  })

  test("#given a fake Runtime.evaluate success #when evaluate runs #then value is returned and returnByValue was sent", async () => {
    // given
    const transport = new FakeTransport()
    const { tools } = await setup(transport)
    await tools["browser_bridge_attach"]!.execute({}, toolCtx())
    // when
    const result = await tools["browser_bridge_evaluate"]!.execute(
      { targetId: "page-1", expression: "6 * 7" },
      toolCtx(),
    )
    // then
    expect(result["ok"]).toBe(true)
    expect(result["value"]).toBe(42)
    const ev = transport.sent.find((entry) => entry.method === "Runtime.evaluate")
    expect(ev!.params).toMatchObject({ expression: "6 * 7", returnByValue: true })
  })

  test("#given a fake exceptionDetails response #when evaluate runs #then the result is an error carrying the exception text", async () => {
    // given
    const transport = new FakeTransport()
    const { tools } = await setup(transport)
    await tools["browser_bridge_attach"]!.execute({}, toolCtx())
    // when
    const result = await tools["browser_bridge_evaluate"]!.execute(
      { targetId: "page-1", expression: "throwBad()" },
      toolCtx(),
    )
    // then
    expect(result["ok"]).toBe(false)
    expect(String(result["error"])).toContain("bad expr")
    expect(result["exceptionDetails"]).toBeDefined()
  })

  test("#given an attached fake #when screenshot runs without a path #then the PNG is saved under agentDir/screenshots and path plus bytes are returned", async () => {
    // given
    const { tools, agentDir } = await setup()
    await tools["browser_bridge_attach"]!.execute({}, toolCtx())
    // when
    const result = await tools["browser_bridge_screenshot"]!.execute({ targetId: "page-1" }, toolCtx())
    // then
    expect(result["ok"]).toBe(true)
    const expectedPath = join(agentDir, "screenshots", "page-1.png")
    expect(result["path"]).toBe(expectedPath)
    expect(result["bytes"]).toBe(PNG_BYTES.byteLength)
    expect(existsSync(expectedPath)).toBe(true)
    expect(new Uint8Array(readFileSync(expectedPath))).toEqual(PNG_BYTES)
  })

  test("#given an attached fake #when screenshot runs with an explicit absolute path #then the PNG is saved there", async () => {
    // given
    const { tools, agentDir } = await setup()
    await tools["browser_bridge_attach"]!.execute({}, toolCtx())
    const explicit = join(agentDir, "shots", "custom.png")
    // when
    const result = await tools["browser_bridge_screenshot"]!.execute(
      { targetId: "page-1", path: explicit },
      toolCtx(),
    )
    // then
    expect(result["ok"]).toBe(true)
    expect(result["path"]).toBe(explicit)
    expect(result["bytes"]).toBe(PNG_BYTES.byteLength)
    expect(existsSync(explicit)).toBe(true)
  })

  test("#given an attached fake #when click and type run #then Input mouse and insertText commands are sent", async () => {
    // given
    const transport = new FakeTransport()
    const { tools } = await setup(transport)
    await tools["browser_bridge_attach"]!.execute({}, toolCtx())
    // when
    const click = await tools["browser_bridge_click"]!.execute({ targetId: "page-1", x: 12, y: 34 }, toolCtx())
    const typed = await tools["browser_bridge_type"]!.execute({ targetId: "page-1", text: "hello" }, toolCtx())
    // then
    expect(click["ok"]).toBe(true)
    expect(typed["ok"]).toBe(true)
    const inputs = transport.sent.filter((entry) => entry.method.startsWith("Input."))
    expect(inputs.map((entry) => entry.params?.["type"] ?? entry.method)).toEqual([
      "mousePressed",
      "mouseReleased",
      "Input.insertText",
    ])
    expect(inputs[0]!.params).toMatchObject({ x: 12, y: 34 })
    expect(inputs[2]!.params).toMatchObject({ text: "hello" })
  })

  test("#given a transport with no websocket URLs in version or list #when navigate runs #then it connects the conventional page websocket for the target", async () => {
    // given
    const transport = new FakeTransport()
    transport.version = { Browser: "Chrome/146" }
    transport.targets = [{ id: "page-9", type: "page", title: "Nine", url: "https://nine.example/" }]
    const { tools } = await setup(transport)
    await tools["browser_bridge_attach"]!.execute({}, toolCtx())
    // when
    const result = await tools["browser_bridge_navigate"]!.execute(
      { targetId: "page-9", url: "https://nine.example/next" },
      toolCtx(),
    )
    // then
    expect(result["ok"]).toBe(true)
    expect(transport.connectCalls).toContain("ws://127.0.0.1:9222/devtools/page/page-9")
    expect(transport.sent.find((entry) => entry.method === "Page.navigate")?.wsUrl).toBe(
      "ws://127.0.0.1:9222/devtools/page/page-9",
    )
  })

  test("#given no attach yet #when navigate runs #then it reports not attached and sends nothing", async () => {
    // given
    const transport = new FakeTransport()
    const { tools } = await setup(transport)
    // when
    const result = await tools["browser_bridge_navigate"]!.execute(
      { targetId: "page-1", url: "https://example.com/" },
      toolCtx(),
    )
    // then
    expect(result["ok"]).toBe(false)
    expect(result["reason"]).toBe("not_attached")
    expect(transport.sent).toEqual([])
  })
})

describe("browser_bridge_state", () => {
  test("#given a well formed state payload #when state runs #then it is stored and echoed", async () => {
    // given
    const { tools } = await setup()
    // when
    const result = await tools["browser_bridge_state"]!.execute(
      { data: { engine: "cdp", status: "ready", extra: 1 } },
      toolCtx(),
    )
    // then
    expect(result["ok"]).toBe(true)
    expect(result["state"]).toMatchObject({ engine: "cdp", status: "ready" })
    const reread = await tools["browser_bridge_state"]!.execute({}, toolCtx())
    expect(reread["state"]).toMatchObject({ engine: "cdp", status: "ready" })
  })

  test("#given a malformed state payload #when state runs #then invalid_state is returned and nothing is stored", async () => {
    // given
    const { tools } = await setup()
    // when
    const result = await tools["browser_bridge_state"]!.execute({ data: { engine: 7 } }, toolCtx())
    // then
    expect(result["ok"]).toBe(false)
    expect(result["reason"]).toBe("invalid_state")
    const reread = await tools["browser_bridge_state"]!.execute({}, toolCtx())
    expect(reread["state"]).toBeNull()
  })
})

describe("stopped latch", () => {
  test("#given an attached fake #when stop runs #then navigate is blocked with no new CDP send until the prompt hook resets the latch", async () => {
    // given
    const transport = new FakeTransport()
    const { tools, promptHandler } = await setup(transport)
    await tools["browser_bridge_attach"]!.execute({}, toolCtx())
    await tools["browser_bridge_navigate"]!.execute({ targetId: "page-1", url: "https://a.example/" }, toolCtx())
    const sentBeforeStop = transport.sent.length
    // when
    const stopped = await tools["browser_bridge_stop"]!.execute({}, toolCtx())
    const blocked = await tools["browser_bridge_navigate"]!.execute(
      { targetId: "page-1", url: "https://b.example/" },
      toolCtx(),
    )
    // then
    expect(stopped).toMatchObject({ ok: true, stopped: true })
    expect(blocked["ok"]).toBe(false)
    expect(blocked["stopped"]).toBe(true)
    expect(String(blocked["error"])).toContain("stopped")
    expect(transport.sent.length).toBe(sentBeforeStop)
    const status = await tools["browser_bridge_status"]!.execute({}, toolCtx())
    expect(status["stopped"]).toBe(true)
    // when the next user prompt arrives the latch clears
    await promptHandler(
      { sessionID: "ses-1" },
      { message: { role: "user", parts: [{ type: "text", text: "continue" }] } },
    )
    const after = await tools["browser_bridge_navigate"]!.execute(
      { targetId: "page-1", url: "https://b.example/" },
      toolCtx(),
    )
    expect(after["ok"]).toBe(true)
    expect(transport.sent.filter((entry) => entry.method === "Page.navigate")).toHaveLength(2)
  })

  test("#given a stopped latch #when an assistant or extension prompt arrives #then the latch holds, and a later user prompt clears it", async () => {
    // given
    const { tools, promptHandler } = await setup()
    await tools["browser_bridge_attach"]!.execute({}, toolCtx())
    await tools["browser_bridge_stop"]!.execute({}, toolCtx())
    // when
    await promptHandler(
      { sessionID: "ses-1" },
      { message: { role: "assistant", parts: [{ type: "text", text: "working" }] } },
    )
    await promptHandler({ sessionID: "ses-1", source: "extension" }, { message: { role: "user" } })
    // then
    const still = await tools["browser_bridge_status"]!.execute({}, toolCtx())
    expect(still["stopped"]).toBe(true)
    // when a real user prompt arrives
    await promptHandler({ sessionID: "ses-1" }, { message: { role: "user" } })
    const cleared = await tools["browser_bridge_status"]!.execute({}, toolCtx())
    expect(cleared["stopped"]).toBe(false)
  })

  test("#given a stopped latch for one session #when another session navigates #then it is not blocked", async () => {
    // given
    const { tools } = await setup()
    await tools["browser_bridge_attach"]!.execute({}, toolCtx("ses-1"))
    await tools["browser_bridge_stop"]!.execute({}, toolCtx("ses-1"))
    // when
    const other = await tools["browser_bridge_navigate"]!.execute(
      { targetId: "page-1", url: "https://example.com/" },
      toolCtx("ses-2"),
    )
    const own = await tools["browser_bridge_navigate"]!.execute(
      { targetId: "page-1", url: "https://example.com/" },
      toolCtx("ses-1"),
    )
    // then
    expect(other["ok"]).toBe(true)
    expect(own["ok"]).toBe(false)
  })
})

function fakeFetch(response: { ok: boolean; status?: number; body: unknown }, seen?: string[]): typeof fetch {
  return (async (input: unknown) => {
    seen?.push(String(input))
    return { ok: response.ok, status: response.status ?? 200, json: async () => response.body }
  }) as unknown as typeof fetch
}

describe("createHttpCdpTransport", () => {
  test("#given a fake fetch and WebSocket #when fetchJson runs #then it returns the parsed body and rejects on HTTP failure", async () => {
    // given
    const seen: string[] = []
    const transport = createHttpCdpTransport({
      fetchFn: fakeFetch(
        { ok: true, status: 200, body: { Browser: "Chrome/146", webSocketDebuggerUrl: "ws://127.0.0.1:9222/x" } },
        seen,
      ),
      webSocketCtor: FakeWebSocket as unknown as typeof WebSocket,
    })
    // when
    const body = await transport.fetchJson("http://127.0.0.1:9222/json/version")
    // then
    expect(seen).toEqual(["http://127.0.0.1:9222/json/version"])
    expect(body).toMatchObject({ Browser: "Chrome/146" })

    const failing = createHttpCdpTransport({
      fetchFn: fakeFetch({ ok: false, status: 500, body: {} }),
      webSocketCtor: FakeWebSocket as unknown as typeof WebSocket,
    })
    await expect(failing.fetchJson("http://127.0.0.1:9222/json/version")).rejects.toThrow("500")
  })

  test("#given a fake WebSocket #when two sends are in flight #then out-of-order replies resolve by id and an error reply rejects", async () => {
    // given
    FakeWebSocket.instances.length = 0
    const transport = createHttpCdpTransport({
      fetchFn: fakeFetch({ ok: true, body: {} }),
      webSocketCtor: FakeWebSocket as unknown as typeof WebSocket,
    })
    const session = await transport.connect("ws://127.0.0.1:9222/devtools/page/page-1")
    const ws = FakeWebSocket.instances[0]!
    ws.replyMode = "hold"
    // when
    const first = session.send("Page.navigate", { url: "https://example.com/" })
    const second = session.send("Runtime.evaluate", { expression: "1" })
    ws.replyNow(2, { echoed: "second" })
    ws.replyNow(1, { echoed: "first" })
    // then
    await expect(first).resolves.toEqual({ echoed: "first" })
    await expect(second).resolves.toEqual({ echoed: "second" })
    expect(JSON.parse(ws.sent[0]!)).toMatchObject({ id: 1, method: "Page.navigate" })
    expect(JSON.parse(ws.sent[1]!)).toMatchObject({ id: 2, method: "Runtime.evaluate" })

    ws.replyMode = "error"
    await expect(session.send("Nope.nope", {})).rejects.toThrow("failed:Nope.nope")
    session.close()
  })
})
