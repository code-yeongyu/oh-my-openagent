import { mkdir, writeFile } from "node:fs/promises"
import { dirname, isAbsolute, join } from "node:path"
import type { ToolContext } from "../kernel/host-types.ts"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import { canonicalAgentDir } from "../kernel/paths.ts"

export interface CdpTransport {
  fetchJson(url: string): Promise<unknown>
  connect(wsUrl: string): Promise<CdpSession>
}

export interface CdpSession {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>
  close(): void
}

export interface BrowserBridgeToolDefinition {
  description: string
  args: Record<string, unknown>
  execute(args: Record<string, unknown>, ctx?: ToolContext): Promise<Record<string, unknown>>
}

export interface BrowserBridgeDeps {
  transport?: CdpTransport
  cdpTransport?: CdpTransport
  fetchFn?: typeof fetch
  webSocketCtor?: typeof WebSocket
  agentDir?: string
  defaultPort?: number
  port?: number
}

export const BROWSER_BRIDGE_TOOLS = [
  "browser_bridge_status",
  "browser_bridge_attach",
  "browser_bridge_list_targets",
  "browser_bridge_navigate",
  "browser_bridge_evaluate",
  "browser_bridge_screenshot",
  "browser_bridge_click",
  "browser_bridge_type",
  "browser_bridge_stop",
  "browser_bridge_state",
] as const

export const BROWSER_BRIDGE_DEFAULT_PORT = 9222
export const BROWSER_BRIDGE_LOOPBACK_HOST = "127.0.0.1"
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"])

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message !== "") return err.message
  if (typeof err === "string" && err !== "") return err
  if (isRecord(err) && typeof err["message"] === "string" && err["message"] !== "") return String(err["message"])
  return String(err)
}

function stringField(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === "string" && value !== "") return value
  }
  return undefined
}

interface WsLike {
  readyState?: number
  onopen: ((event: unknown) => void) | null
  onerror: ((event: unknown) => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  onclose: ((event: unknown) => void) | null
  send(data: string): void
  close(): void
  addEventListener?: (type: string, listener: (event: { data: unknown }) => void) => void
}

type WsCtor = new (url: string) => WsLike

async function messageText(data: unknown): Promise<string> {
  if (typeof data === "string") return data
  if (data instanceof Uint8Array) return new TextDecoder().decode(data)
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(data))
  if (isRecord(data) && typeof data["text"] === "function") {
    return await (data["text"] as () => Promise<string>)()
  }
  return String(data)
}

export function createHttpCdpTransport(
  deps?: { fetchFn?: typeof fetch; webSocketCtor?: typeof WebSocket },
): CdpTransport {
  return {
    async fetchJson(url: string): Promise<unknown> {
      const fetchFn = deps?.fetchFn ?? globalThis.fetch
      if (typeof fetchFn !== "function") throw new Error("fetch is not available for CDP discovery")
      const response: unknown = await fetchFn(url)
      if (isRecord(response) && response["ok"] === false) {
        throw new Error(`CDP discovery failed: HTTP ${String(response["status"] ?? "unknown")} for ${url}`)
      }
      if (isRecord(response) && typeof response["json"] === "function") {
        return await (response["json"] as () => Promise<unknown>)()
      }
      throw new Error(`CDP discovery response has no json body for ${url}`)
    },

    async connect(wsUrl: string): Promise<CdpSession> {
      const ctor = (deps?.webSocketCtor ?? globalThis.WebSocket) as unknown as WsCtor | undefined
      if (typeof ctor !== "function") throw new Error("WebSocket is not available for CDP transport")
      const ws = new ctor(wsUrl)
      const pending = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>()
      const handledIds = new Set<number>()
      let nextId = 1
      let closed = false

      const rejectAll = (err: Error): void => {
        for (const entry of pending.values()) entry.reject(err)
        pending.clear()
      }

      const handleMessage = async (event: { data: unknown }): Promise<void> => {
        if (closed) return
        let parsed: unknown
        try {
          parsed = JSON.parse(await messageText(event?.data))
        } catch {
          return
        }
        if (!isRecord(parsed)) return
        const id = parsed["id"]
        if (typeof id === "number") {
          if (handledIds.has(id)) return
          handledIds.add(id)
        }
        if (typeof id === "number" && pending.has(id)) {
          const entry = pending.get(id)!
          pending.delete(id)
          const errVal = parsed["error"]
          if (isRecord(errVal)) {
            entry.reject(new Error(stringField(errVal, ["message"]) ?? "CDP error"))
          } else if (errVal !== undefined && errVal !== null) {
            entry.reject(new Error(stringField({ message: String(errVal) }, ["message"]) ?? "CDP error"))
          } else {
            entry.resolve("result" in parsed ? parsed["result"] : parsed)
          }
          return
        }
        if (typeof parsed["method"] === "string") return
        if (pending.size === 1) {
          const first = pending.entries().next()
          if (!first.done) {
            const [onlyId, entry] = first.value
            pending.delete(onlyId)
            const errVal = parsed["error"]
            if (isRecord(errVal)) {
              entry.reject(new Error(stringField(errVal, ["message"]) ?? "CDP error"))
            } else {
              entry.resolve("result" in parsed ? parsed["result"] : parsed)
            }
          }
        }
      }

      const onMessage = (event: { data: unknown }): void => {
        void handleMessage(event)
      }
      try {
        ws.addEventListener?.("message", onMessage)
      } catch {
        void 0
      }
      try {
        ws.onmessage = onMessage
      } catch {
        void 0
      }

      const session: CdpSession = {
        send(method: string, params?: Record<string, unknown>): Promise<unknown> {
          if (closed) return Promise.reject(new Error("cdp session closed"))
          const id = nextId++
          return new Promise<unknown>((resolve, reject) => {
            pending.set(id, { resolve, reject })
            try {
              ws.send(JSON.stringify({ id, method, params: params ?? {} }))
            } catch (err) {
              pending.delete(id)
              reject(err instanceof Error ? err : new Error(errorMessage(err)))
            }
          })
        },
        close(): void {
          if (closed) return
          closed = true
          rejectAll(new Error("cdp session closed"))
          try {
            ws.close()
          } catch {
            void 0
          }
        },
      }

      await new Promise<void>((resolve, reject) => {
        let settled = false
        const ok = (): void => {
          if (!settled) {
            settled = true
            resolve()
          }
        }
        const bad = (err: unknown): void => {
          if (!settled) {
            settled = true
            reject(err instanceof Error ? err : new Error("websocket connect failed"))
          }
        }
        try {
          ws.onopen = ok
        } catch {
          void 0
        }
        try {
          ws.addEventListener?.("open", () => ok())
        } catch {
          void 0
        }
        try {
          ws.onerror = bad
        } catch {
          void 0
        }
        try {
          ws.addEventListener?.("error", (event) => bad(event))
        } catch {
          void 0
        }
        try {
          ws.onclose = (event) => {
            bad(event)
            if (!closed) {
              closed = true
              rejectAll(new Error("cdp session closed"))
            }
          }
        } catch {
          void 0
        }
        try {
          ws.addEventListener?.("close", (event) => {
            bad(event)
            if (!closed) {
              closed = true
              rejectAll(new Error("cdp session closed"))
            }
          })
        } catch {
          void 0
        }
        if (ws.readyState === 1) ok()
      })

      return session
    },
  }
}

function validatePort(raw: unknown): number | null {
  let value: number
  if (typeof raw === "number") {
    value = raw
  } else if (typeof raw === "string" && /^[0-9]+$/.test(raw.trim())) {
    value = Number(raw.trim())
  } else {
    return null
  }
  if (!Number.isInteger(value) || value < 1 || value > 65535) return null
  return value
}

function normalizeLoopbackHost(raw: string): string {
  let host = raw.trim().toLowerCase()
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1)
  return host
}

function isLoopbackHost(raw: string): boolean {
  return LOOPBACK_HOSTS.has(normalizeLoopbackHost(raw))
}

function normalizeTargets(raw: unknown): Array<Record<string, unknown>> {
  let list: unknown[] = []
  if (Array.isArray(raw)) list = raw
  else if (isRecord(raw) && Array.isArray(raw["targets"])) list = raw["targets"]
  else if (isRecord(raw) && Array.isArray(raw["targetInfos"])) list = raw["targetInfos"]
  else if (isRecord(raw) && isRecord(raw["result"])) {
    const result = raw["result"]
    if (Array.isArray(result["targetInfos"])) list = result["targetInfos"]
    else if (Array.isArray(result["targets"])) list = result["targets"]
  }
  const out: Array<Record<string, unknown>> = []
  for (const entry of list) {
    if (!isRecord(entry)) continue
    const idRaw = entry["targetId"] ?? entry["id"]
    const id = typeof idRaw === "string" ? idRaw : typeof idRaw === "number" ? String(idRaw) : ""
    out.push({ ...entry, targetId: id, id })
  }
  return out
}

function sanitizeFileStem(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]/g, "_")
  return cleaned === "" || cleaned === "." || cleaned === ".." ? "unknown" : cleaned
}

function targetIdArg(args: Record<string, unknown>): string | undefined {
  const raw = args["targetId"] ?? args["target"] ?? args["id"]
  if (typeof raw === "string" && raw !== "") return raw
  if (typeof raw === "number" && Number.isFinite(raw)) return String(raw)
  return undefined
}

function promptInfo(args: unknown[]): { sessionID?: string; suppressReset: boolean } {
  const input = isRecord(args[0]) ? args[0] : {}
  const output = isRecord(args[1]) ? args[1] : {}
  const message = isRecord(output["message"]) ? output["message"] : isRecord(input["message"]) ? input["message"] : {}
  const metadata = isRecord(message["metadata"]) ? message["metadata"] : isRecord(input["metadata"]) ? input["metadata"] : {}
  const role = stringField(message, ["role"]) ?? stringField(input, ["role"]) ?? stringField(output, ["role"])
  const source =
    stringField(metadata, ["source"]) ??
    stringField(message, ["source"]) ??
    stringField(input, ["source"]) ??
    stringField(output, ["source"])
  const sessionID =
    stringField(input, ["sessionID", "sessionId"]) ??
    stringField(message, ["sessionID", "sessionId"]) ??
    stringField(output, ["sessionID", "sessionId"])
  return {
    ...(sessionID !== undefined ? { sessionID } : {}),
    suppressReset: (role !== undefined && role !== "user") || source === "extension",
  }
}

export function createBrowserBridgeFeature(deps: BrowserBridgeDeps = {}): MicroFeature {
  const transport: CdpTransport =
    deps.transport ??
    deps.cdpTransport ??
    createHttpCdpTransport({
      ...(deps.fetchFn !== undefined ? { fetchFn: deps.fetchFn } : {}),
      ...(deps.webSocketCtor !== undefined ? { webSocketCtor: deps.webSocketCtor } : {}),
    })

  let capturedCtx: FeatureContext | undefined
  let attachedPort: number | null = null
  let browserSession: CdpSession | null = null
  let browserWsUrl: string | undefined
  let versionInfo: Record<string, unknown> | null = null
  let lastTargets: Array<Record<string, unknown>> = []
  let lastState: Record<string, unknown> | null = null
  const targetSessions = new Map<string, CdpSession>()
  let stoppedGlobal = false
  const stoppedSessions = new Set<string>()

  const isStopped = (ctx?: ToolContext): boolean => {
    if (stoppedGlobal) return true
    const sessionID = ctx?.sessionID
    if (sessionID) return stoppedSessions.has(sessionID)
    return stoppedSessions.size > 0
  }

  const stoppedResult = (): Record<string, unknown> => ({
    ok: false,
    stopped: true,
    error: "browser bridge stopped; latch clears on the next user prompt",
  })

  const resolveAgentDir = (): string =>
    deps.agentDir ?? capturedCtx?.paths.agentDir ?? canonicalAgentDir()

  const configPort = (): number | undefined => {
    const config = capturedCtx?.config
    if (!isRecord(config)) return undefined
    const raw = config["port"] ?? config["defaultPort"]
    const validated = validatePort(raw)
    return validated ?? undefined
  }

  const defaultPort = (): number =>
    validatePort(deps.defaultPort) ?? validatePort(deps.port) ?? configPort() ?? BROWSER_BRIDGE_DEFAULT_PORT

  const missingRequires = (): string[] => {
    const services = capturedCtx?.services
    return (["browser", "desktop-toolkit"] as const).filter((name) => !(services && services.has(name)))
  }

  const closeAllSessions = (): void => {
    for (const session of targetSessions.values()) {
      try {
        session.close()
      } catch {
        void 0
      }
    }
    targetSessions.clear()
    if (browserSession) {
      try {
        browserSession.close()
      } catch {
        void 0
      }
    }
    browserSession = null
    browserWsUrl = undefined
    attachedPort = null
    versionInfo = null
    lastTargets = []
  }

  const fetchListHttp = async (port: number): Promise<Array<Record<string, unknown>>> => {
    const raw = await transport.fetchJson(`http://${BROWSER_BRIDGE_LOOPBACK_HOST}:${port}/json/list`)
    return normalizeTargets(raw)
  }

  const fetchListTargets = async (
    port: number,
    session: CdpSession | null,
  ): Promise<Array<Record<string, unknown>>> => {
    try {
      return await fetchListHttp(port)
    } catch (httpErr) {
      if (!session) throw httpErr
      try {
        const raw = await session.send("Target.getTargets", {})
        return normalizeTargets(raw)
      } catch {
        throw httpErr
      }
    }
  }

  const getTargetSession = async (targetId: string): Promise<CdpSession> => {
    const cached = targetSessions.get(targetId)
    if (cached) return cached
    let wsUrl: string | undefined
    const known = lastTargets.find((entry) => entry["targetId"] === targetId)
    if (known && typeof known["webSocketDebuggerUrl"] === "string") wsUrl = known["webSocketDebuggerUrl"]
    if (!wsUrl && attachedPort !== null) {
      try {
        const fresh = await fetchListTargets(attachedPort, browserSession)
        lastTargets = fresh
        const found = fresh.find((entry) => entry["targetId"] === targetId)
        if (found && typeof found["webSocketDebuggerUrl"] === "string") wsUrl = found["webSocketDebuggerUrl"]
      } catch {
        void 0
      }
    }
    if (wsUrl && wsUrl !== browserWsUrl) {
      const session = await transport.connect(wsUrl)
      targetSessions.set(targetId, session)
      return session
    }
    if (browserSession) return browserSession
    if (attachedPort !== null) {
      const constructed = `ws://${BROWSER_BRIDGE_LOOPBACK_HOST}:${attachedPort}/devtools/page/${targetId}`
      const session = await transport.connect(constructed)
      targetSessions.set(targetId, session)
      return session
    }
    throw new Error("not attached: call browser_bridge_attach first")
  }

  const sendToTarget = async (
    targetId: string,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> => {
    const session = await getTargetSession(targetId)
    return session.send(method, { targetId, ...params })
  }

  const resolveAttachEndpoint = (
    args: Record<string, unknown>,
  ): { ok: true; port: number } | { ok: false; error: string } => {
    for (const key of ["host", "hostname"] as const) {
      const raw = args[key]
      if (raw !== undefined && raw !== null && String(raw).trim() !== "") {
        const host = String(raw)
        if (!isLoopbackHost(host)) {
          return {
            ok: false,
            error: `non-loopback host refused: ${host}; browser bridge is loopback-only (${BROWSER_BRIDGE_LOOPBACK_HOST})`,
          }
        }
      }
    }
    let urlPort: number | undefined
    for (const key of ["url", "endpoint", "wsUrl", "webSocketDebuggerUrl", "cdpUrl"] as const) {
      const raw = args[key]
      if (typeof raw !== "string" || raw.trim() === "") continue
      const value = raw.trim()
      if (value.includes("://")) {
        try {
          const parsed = new URL(value)
          if (!isLoopbackHost(parsed.hostname)) {
            return {
              ok: false,
              error: `non-loopback host refused: ${parsed.hostname}; browser bridge is loopback-only (${BROWSER_BRIDGE_LOOPBACK_HOST})`,
            }
          }
          if (parsed.port !== "") urlPort = Number(parsed.port)
        } catch {
          return { ok: false, error: `invalid endpoint refused: ${value}` }
        }
      } else {
        const match = value.match(/^([^:\/\s]+):([0-9]+)$/)
        if (match) {
          if (!isLoopbackHost(match[1]!)) {
            return {
              ok: false,
              error: `non-loopback host refused: ${match[1]}; browser bridge is loopback-only (${BROWSER_BRIDGE_LOOPBACK_HOST})`,
            }
          }
          urlPort = Number(match[2])
        }
      }
    }
    const portRaw = args["port"] ?? args["debuggerPort"] ?? urlPort ?? defaultPort()
    const port = validatePort(portRaw)
    if (port === null) {
      return { ok: false, error: `invalid port: ${String(portRaw)}; port must be an integer 1..65535` }
    }
    return { ok: true, port }
  }

  const notAttachedResult = (): Record<string, unknown> => ({
    ok: false,
    reason: "not_attached",
    error: "not attached: call browser_bridge_attach first",
  })

  const browserBridgeStatus: BrowserBridgeToolDefinition = {
    description:
      "Report browser bridge latch and attachment state. Works in degraded mode when the browser or desktop-toolkit microliths are absent.",
    args: {},
    async execute(_args, ctx) {
      const missing = missingRequires()
      return {
        ok: true,
        stopped: isStopped(ctx),
        attached: attachedPort !== null,
        degraded: missing.length > 0,
        missing,
        host: BROWSER_BRIDGE_LOOPBACK_HOST,
        port: attachedPort,
        ...(versionInfo
          ? {
              browser: stringField(versionInfo, ["Browser", "browser"]) ?? null,
              protocolVersion: stringField(versionInfo, ["Protocol-Version", "protocolVersion"]) ?? null,
            }
          : {}),
      }
    },
  }

  const browserBridgeAttach: BrowserBridgeToolDefinition = {
    description:
      "Attach to a Chrome/Chromium debugging endpoint on 127.0.0.1. Discovers /json/version, connects its WebSocket, and lists targets. Host is forced to 127.0.0.1; non-loopback hosts are refused.",
    args: {
      port: { type: "number", description: "Loopback debugging port (1..65535)" },
      host: { type: "string", description: "Ignored unless non-loopback, which is refused; endpoint is always 127.0.0.1" },
    },
    async execute(args, ctx) {
      if (isStopped(ctx)) return stoppedResult()
      const resolved = resolveAttachEndpoint(args)
      if (!resolved.ok) return { ok: false, attached: attachedPort !== null, error: resolved.error }
      const port = resolved.port
      try {
        const versionRaw = await transport.fetchJson(
          `http://${BROWSER_BRIDGE_LOOPBACK_HOST}:${port}/json/version`,
        )
        const versionRecord = isRecord(versionRaw) ? versionRaw : {}
        const wsUrl = stringField(versionRecord, [
          "webSocketDebuggerUrl",
          "webSocketUrl",
          "wsUrl",
          "debuggerUrl",
        ])
        let newBrowserSession: CdpSession | null = null
        if (wsUrl) newBrowserSession = await transport.connect(wsUrl)
        let targets: Array<Record<string, unknown>> = []
        try {
          targets = await fetchListTargets(port, newBrowserSession)
        } catch {
          targets = []
        }
        closeAllSessions()
        browserSession = newBrowserSession
        browserWsUrl = wsUrl
        attachedPort = port
        versionInfo = versionRecord
        lastTargets = targets
        return {
          ok: true,
          attached: true,
          stopped: false,
          host: BROWSER_BRIDGE_LOOPBACK_HOST,
          port,
          browser: stringField(versionRecord, ["Browser", "browser"]) ?? null,
          protocolVersion: stringField(versionRecord, ["Protocol-Version", "protocolVersion"]) ?? null,
          webSocketDebuggerUrl: wsUrl ?? null,
          version: versionRecord,
          targets,
        }
      } catch (err) {
        return { ok: false, attached: attachedPort !== null, error: errorMessage(err) }
      }
    },
  }

  const browserBridgeListTargets: BrowserBridgeToolDefinition = {
    description: "List CDP targets from /json/list on the attached loopback endpoint.",
    args: {},
    async execute(_args, ctx) {
      if (isStopped(ctx)) return stoppedResult()
      if (attachedPort === null) return notAttachedResult()
      try {
        const targets = await fetchListTargets(attachedPort, browserSession)
        lastTargets = targets
        return { ok: true, targets, port: attachedPort }
      } catch (err) {
        return { ok: false, error: errorMessage(err) }
      }
    },
  }

  const browserBridgeNavigate: BrowserBridgeToolDefinition = {
    description: "Navigate a target with Page.navigate over CDP.",
    args: {
      targetId: { type: "string" },
      url: { type: "string" },
    },
    async execute(args, ctx) {
      if (isStopped(ctx)) return stoppedResult()
      if (attachedPort === null) return notAttachedResult()
      const targetId = targetIdArg(args)
      const url = typeof args["url"] === "string" && args["url"] !== "" ? args["url"] : undefined
      if (!targetId) return { ok: false, error: "targetId is required" }
      if (!url) return { ok: false, error: "url is required" }
      try {
        const raw = await sendToTarget(targetId, "Page.navigate", { url })
        if (isRecord(raw) && typeof raw["errorText"] === "string" && raw["errorText"] !== "") {
          return { ok: false, targetId, url, error: raw["errorText"], result: raw }
        }
        return { ok: true, targetId, url, result: raw }
      } catch (err) {
        return { ok: false, targetId, url, error: errorMessage(err) }
      }
    },
  }

  const browserBridgeEvaluate: BrowserBridgeToolDefinition = {
    description: "Evaluate an expression with Runtime.evaluate (returnByValue). exceptionDetails become an error result.",
    args: {
      targetId: { type: "string" },
      expression: { type: "string" },
    },
    async execute(args, ctx) {
      if (isStopped(ctx)) return stoppedResult()
      if (attachedPort === null) return notAttachedResult()
      const targetId = targetIdArg(args)
      const expression = typeof args["expression"] === "string" ? args["expression"] : undefined
      if (!targetId) return { ok: false, error: "targetId is required" }
      if (!expression || expression.trim() === "") return { ok: false, targetId, error: "expression is required" }
      try {
        const raw = await sendToTarget(targetId, "Runtime.evaluate", {
          expression,
          returnByValue: true,
          awaitPromise: true,
        })
        if (isRecord(raw) && raw["exceptionDetails"] !== undefined && raw["exceptionDetails"] !== null) {
          const details = raw["exceptionDetails"]
          let text = "Runtime.evaluate failed"
          if (isRecord(details)) {
            const exc = isRecord(details["exception"]) ? details["exception"] : {}
            text =
              stringField(exc, ["description", "value"]) ??
              stringField(details, ["text", "value"]) ??
              text
          }
          return { ok: false, targetId, expression, error: text, exceptionDetails: details }
        }
        let value: unknown
        let result: unknown = raw
        if (isRecord(raw) && isRecord(raw["result"])) {
          result = raw["result"]
          value = raw["result"]["value"]
        } else if (isRecord(raw) && "value" in raw) {
          value = raw["value"]
        }
        return { ok: true, targetId, expression, value, result }
      } catch (err) {
        return { ok: false, targetId, expression, error: errorMessage(err) }
      }
    },
  }

  const browserBridgeScreenshot: BrowserBridgeToolDefinition = {
    description:
      "Capture a PNG screenshot with Page.captureScreenshot, save it (default agentDir/screenshots/<targetId>.png), and return its path and byte count.",
    args: {
      targetId: { type: "string" },
      path: { type: "string", description: "Optional output path; defaults to under agentDir/screenshots/" },
    },
    async execute(args, ctx) {
      if (isStopped(ctx)) return stoppedResult()
      if (attachedPort === null) return notAttachedResult()
      const targetId = targetIdArg(args)
      if (!targetId) return { ok: false, error: "targetId is required" }
      try {
        const raw = await sendToTarget(targetId, "Page.captureScreenshot", { format: "png" })
        const data = isRecord(raw) ? raw["data"] : undefined
        if (typeof data !== "string" || data === "") {
          return { ok: false, targetId, error: "screenshot response missing data" }
        }
        const bytes = Buffer.from(data, "base64")
        const explicit = typeof args["path"] === "string" && args["path"].trim() !== "" ? args["path"] : undefined
        const outPath = explicit
          ? isAbsolute(explicit)
            ? explicit
            : join(resolveAgentDir(), explicit)
          : join(resolveAgentDir(), "screenshots", `${sanitizeFileStem(targetId)}.png`)
        await mkdir(dirname(outPath), { recursive: true })
        await writeFile(outPath, bytes)
        return { ok: true, targetId, path: outPath, bytes: bytes.byteLength, format: "png" }
      } catch (err) {
        return { ok: false, targetId, error: errorMessage(err) }
      }
    },
  }

  const browserBridgeClick: BrowserBridgeToolDefinition = {
    description: "Click at viewport coordinates with Input.dispatchMouseEvent (mousePressed then mouseReleased).",
    args: {
      targetId: { type: "string" },
      x: { type: "number" },
      y: { type: "number" },
    },
    async execute(args, ctx) {
      if (isStopped(ctx)) return stoppedResult()
      if (attachedPort === null) return notAttachedResult()
      const targetId = targetIdArg(args)
      const x = args["x"]
      const y = args["y"]
      if (!targetId) return { ok: false, error: "targetId is required" }
      if (typeof x !== "number" || !Number.isFinite(x)) return { ok: false, targetId, error: "x must be a finite number" }
      if (typeof y !== "number" || !Number.isFinite(y)) return { ok: false, targetId, error: "y must be a finite number" }
      try {
        await sendToTarget(targetId, "Input.dispatchMouseEvent", {
          type: "mousePressed",
          x,
          y,
          button: "left",
          clickCount: 1,
        })
        await sendToTarget(targetId, "Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x,
          y,
          button: "left",
          clickCount: 1,
        })
        return { ok: true, targetId, x, y }
      } catch (err) {
        return { ok: false, targetId, x, y, error: errorMessage(err) }
      }
    },
  }

  const browserBridgeType: BrowserBridgeToolDefinition = {
    description: "Insert text into the target with Input.insertText.",
    args: {
      targetId: { type: "string" },
      text: { type: "string" },
    },
    async execute(args, ctx) {
      if (isStopped(ctx)) return stoppedResult()
      if (attachedPort === null) return notAttachedResult()
      const targetId = targetIdArg(args)
      const text = args["text"]
      if (!targetId) return { ok: false, error: "targetId is required" }
      if (typeof text !== "string") return { ok: false, targetId, error: "text is required" }
      try {
        await sendToTarget(targetId, "Input.insertText", { text })
        return { ok: true, targetId, text }
      } catch (err) {
        return { ok: false, targetId, error: errorMessage(err) }
      }
    },
  }

  const browserBridgeStop: BrowserBridgeToolDefinition = {
    description: "Set the stopped latch. Browser operations stay blocked until the next user prompt clears it.",
    args: {},
    async execute(_args, ctx) {
      const sessionID = ctx?.sessionID
      if (sessionID) stoppedSessions.add(sessionID)
      else stoppedGlobal = true
      return { ok: true, stopped: true }
    },
  }

  const browserBridgeState: BrowserBridgeToolDefinition = {
    description:
      "Read or republish bridge state. Give data with string engine and status to store it; malformed data is refused with reason invalid_state.",
    args: {
      data: { type: "object", description: "Optional state payload with engine and status strings" },
    },
    async execute(args, ctx) {
      const direct =
        typeof args["engine"] === "string" || typeof args["status"] === "string" ? args : undefined
      const data = direct ?? args["data"]
      if (data !== undefined) {
        if (!isRecord(data) || typeof data["engine"] !== "string" || typeof data["status"] !== "string") {
          return { ok: false, stopped: isStopped(ctx), attached: attachedPort !== null, reason: "invalid_state" }
        }
        lastState = { ...data }
        return { ok: true, stopped: isStopped(ctx), attached: attachedPort !== null, state: lastState }
      }
      return { ok: true, stopped: isStopped(ctx), attached: attachedPort !== null, state: lastState }
    },
  }

  const tools: Record<string, BrowserBridgeToolDefinition> = {
    browser_bridge_status: browserBridgeStatus,
    browser_bridge_attach: browserBridgeAttach,
    browser_bridge_list_targets: browserBridgeListTargets,
    browser_bridge_navigate: browserBridgeNavigate,
    browser_bridge_evaluate: browserBridgeEvaluate,
    browser_bridge_screenshot: browserBridgeScreenshot,
    browser_bridge_click: browserBridgeClick,
    browser_bridge_type: browserBridgeType,
    browser_bridge_stop: browserBridgeStop,
    browser_bridge_state: browserBridgeState,
  }

  return defineFeature({
    name: "browser-bridge",
    apiVersion: 1,
    requires: ["browser", "desktop-toolkit"],
    provides: ["browser-bridge"],
    claims: {
      tools: [...BROWSER_BRIDGE_TOOLS],
    },
    init(ctx: FeatureContext) {
      capturedCtx = ctx
      return {
        tools,
        hooks: [
          {
            slot: "prompt.admission",
            mode: "open" as const,
            handler: async (...args: unknown[]) => {
              const info = promptInfo(args)
              if (info.suppressReset) return
              stoppedGlobal = false
              if (info.sessionID) stoppedSessions.delete(info.sessionID)
              else stoppedSessions.clear()
            },
          },
        ],
        dispose: () => {
          closeAllSessions()
        },
      }
    },
  })
}
