// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` tools/mcp/manager.py (MCPManager:
// per-profile discovery, connect concurrency, _discover_and_register_server
// -> _register_server_tools with ownership pre-check, toolset alias
// mcp-<name>, lazy-from-cache registration, per-server registered names
// teardown), tools/mcp/handlers.py (_tool_candidates/_register_candidates,
// MCP_TOOL_NAME_PREFIX munging), tools/mcp/schema.py (name prefix),
// tools/mcp/transport.py + connection.py + runtime.py + policy.py +
// errors.py (stdio + HTTP/SSE transports, circuit breaker, lazy wake),
// tools/mcp/elicitation.py, tools/connectors/tool.py (manage_connections:
// install/inspect/enable/disable/authorize/remove behind consent; hosted
// disconnect stays portal-only), tools/connectors/catalog_tool.py
// (manage_catalog search/install), tools/connectors/mcp_launch.py (launch
// display scrubs secrets by NAME, shows exact approved command),
// plugins/web/keyless_mcp.py (hand-rolled tools/call JSON-RPC), and the
// target inverse-direction substrate src/mcp/doriterm-server.ts (M09
// ADAPT row: a future manager could register that server like any other).
// W9 rows H878-H887 (S7-M01..M10). Backs NO W5 tool deps: this feature
// claims zero tools and registers nothing.
//
// Dynamic-tool admission gate (M10): discovered MCP tools become candidate
// definitions ONLY through admitHermesMcpTools, which defaults to DENY.
// Registration into the model tool list is integrator-owned (W10/Phase 4
// census exception): this module returns candidates and never mutates any
// registry. Transports ride injected deps only (stdio runner handle over
// argv+scrubbed env, HTTP fetcher); no global fetch, no spawn here, no
// timers (cooldowns are pure over the injected clock).

import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import { buildHermesSubprocessEnv } from "./hermes-dispatch.ts"
import type { HermesHttpFetcher, HermesSecretResolver } from "./hermes-image-gen.ts"

export type { HermesHttpFetcher, HermesSecretResolver }

// ---------------------------------------------------------------------------
// Transport deps (precise)
// ---------------------------------------------------------------------------

export interface HermesMcpStdioHandle {
  pid: number
  send(line: string): void
  nextLine(): Promise<string>
  close(): void
}

export interface HermesMcpStdioRunner {
  spawn(argv: readonly string[], opts: { env: Record<string, string>; cwd?: string }): Promise<HermesMcpStdioHandle>
}

export interface HermesMcpOAuthDep {
  authorize(server: string): Promise<{ headers: Record<string, string> }>
}

export interface HermesMcpClientDeps {
  stdioRunner?: HermesMcpStdioRunner
  fetcher?: HermesHttpFetcher
  resolveSecret?: HermesSecretResolver
  oauth?: HermesMcpOAuthDep
  baseEnv?: Record<string, string | undefined>
  nowMs?: () => number
  protocolVersion?: string
  clientInfo?: { name: string; version: string }
  /** Injected connector catalog provider (M06); absent refuses by name. */
  catalogProvider?: (query: string) => Promise<Array<{ kind: string; id: string; installed?: boolean }>>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
function str(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined
}
function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export const HERMES_MCP_PROTOCOL_VERSION = "2024-11-05"
export const HERMES_MCP_TOOL_NAME_PREFIX = "mcp_"

// ---------------------------------------------------------------------------
// Server config (M04 shape): command/args/env or url/headers; env values are
// W1 refs resolved at connect, literal secrets refused by name.
// ---------------------------------------------------------------------------

export interface HermesMcpServerConfig {
  name: string
  kind: "stdio" | "http"
  hosted?: boolean
  command?: string
  args?: string[]
  envRefs?: Record<string, string>
  url?: string
  headerRefs?: Record<string, string>
  enabled?: boolean
}

const SECRET_VALUE_RE = /^(sk-|Bearer\s|ghp_|github_pat_|xox[baprs]-)/

export function parseHermesMcpServerConfig(name: string, raw: unknown): { ok: true; config: HermesMcpServerConfig } | { ok: false; code: string; error: string } {
  if (!isRecord(raw)) return { ok: false, code: "mcp_server_config_invalid", error: `MCP server '${name}' config is not an object` }
  const url = str(raw["url"])
  const command = str(raw["command"])
  if (url !== undefined) {
    const headerRefs: Record<string, string> = {}
    if (isRecord(raw["headers"])) {
      for (const [key, value] of Object.entries(raw["headers"])) {
        if (typeof value !== "string" || value === "") continue
        if (SECRET_VALUE_RE.test(value)) return { ok: false, code: "mcp_server_literal_secret_refused", error: `MCP server '${name}' header '${key}' carries a literal secret value; use a W1 ref (env:NAME)` }
        headerRefs[key] = value
      }
    }
    return { ok: true, config: { name, kind: "http", url, headerRefs, enabled: raw["enabled"] !== false, ...(raw["hosted"] === true ? { hosted: true } : {}) } }
  }
  if (command === undefined) return { ok: false, code: "mcp_server_config_invalid", error: `MCP server '${name}' needs either url (http) or command (stdio)` }
  const args = Array.isArray(raw["args"]) ? raw["args"].filter((v): v is string => typeof v === "string") : []
  const envRefs: Record<string, string> = {}
  if (isRecord(raw["env"])) {
    for (const [key, value] of Object.entries(raw["env"])) {
      if (typeof value !== "string" || value === "") continue
      if (SECRET_VALUE_RE.test(value)) return { ok: false, code: "mcp_server_literal_secret_refused", error: `MCP server '${name}' env '${key}' carries a literal secret value; use a W1 ref (env:NAME)` }
      envRefs[key] = value
    }
  }
  return { ok: true, config: { name, kind: "stdio", command, args, envRefs, enabled: raw["enabled"] !== false, ...(raw["hosted"] === true ? { hosted: true } : {}) } }
}

/** Launch display scrub (mcp_launch.py): shows the exact approved command, masks secrets by name. */
export function hermesMcpLaunchDisplay(config: HermesMcpServerConfig): { command: string; maskedEnvNames: string[]; maskedHeaderNames: string[] } {
  const argv = config.kind === "stdio" ? [config.command ?? "", ...(config.args ?? [])] : [config.url ?? ""]
  const maskedEnvNames = Object.keys(config.envRefs ?? {})
  const maskedHeaderNames = Object.keys(config.headerRefs ?? {})
  return { command: argv.join(" "), maskedEnvNames, maskedHeaderNames }
}

// ---------------------------------------------------------------------------
// Error taxonomy (M02 errors.py shape) + circuit breaker (policy.py)
// ---------------------------------------------------------------------------

export type HermesMcpErrorCode = "mcp_transport_error" | "mcp_connect_failed" | "mcp_protocol_error" | "mcp_oauth_required" | "mcp_timeout" | "mcp_circuit_open" | "mcp_tool_error"

export function classifyHermesMcpError(err: unknown): { code: HermesMcpErrorCode; error: string } {
  const text = errText(err)
  const lower = text.toLowerCase()
  if (lower.includes("401") || lower.includes("unauthorized") || lower.includes("oauth")) return { code: "mcp_oauth_required", error: text }
  if (lower.includes("timeout") || lower.includes("timed out")) return { code: "mcp_timeout", error: text }
  if (lower.includes("json") || lower.includes("protocol") || lower.includes("parse")) return { code: "mcp_protocol_error", error: text }
  if (lower.includes("connect") || lower.includes("spawn") || lower.includes("refused") || lower.includes("econn")) return { code: "mcp_connect_failed", error: text }
  return { code: "mcp_transport_error", error: text }
}

export function hermesMcpCooldownMs(failures: number, opts: { baseMs?: number; capMs?: number } = {}): number {
  const base = opts.baseMs ?? 1000
  const cap = opts.capMs ?? 60_000
  return Math.min(cap, base * 2 ** Math.max(0, failures - 1))
}

// ---------------------------------------------------------------------------
// Dynamic-tool admission gate (M10): default DENY, candidates only.
// ---------------------------------------------------------------------------

export interface HermesMcpCandidateTool {
  name: string
  server: string
  toolName: string
  description: string
  inputSchema: Record<string, unknown>
  toolset: string
}

export interface HermesMcpAllowlist {
  enabled?: boolean
  servers?: readonly string[]
  tools?: readonly string[]
}

export type HermesMcpAdmission =
  | { admitted: HermesMcpCandidateTool[]; refused: Array<{ server: string; tool: string; reason: string }>; code: "admitted" }
  | { admitted: []; refused: Array<{ server: string; tool: string; reason: string }>; code: "mcp_admission_denied_default" | "mcp_admission_disabled" }

function hermesMungeToolName(server: string, tool: string): string {
  const clean = (v: string): string => v.replace(/[^A-Za-z0-9_]/g, "_").replace(/_+/g, "_").replace(/^_+|_+$/g, "")
  return `${HERMES_MCP_TOOL_NAME_PREFIX}${clean(server)}_${clean(tool)}`
}

/**
 * Admission gate: an explicit allowlist config is required. With no
 * allowlist (or enabled=false) every candidate is refused by name and the
 * function registers nothing — it only returns candidate definitions for
 * the integrator-owned registration step.
 */
export function admitHermesMcpTools(input: {
  server: string
  tools: Array<{ name: string; description?: string; inputSchema?: unknown }>
  allowlist?: HermesMcpAllowlist
}): HermesMcpAdmission {
  const refused: Array<{ server: string; tool: string; reason: string }> = []
  const allowlist = input.allowlist
  if (allowlist === undefined || allowlist.enabled === false) {
    for (const tool of input.tools) refused.push({ server: input.server, tool: tool.name, reason: "default-deny: no explicit MCP admission allowlist configured" })
    return { admitted: [], refused, code: allowlist?.enabled === false ? "mcp_admission_disabled" : "mcp_admission_denied_default" }
  }
  const servers = new Set(allowlist.servers ?? [])
  const toolsAllow = allowlist.tools === undefined ? undefined : new Set(allowlist.tools)
  if (!servers.has(input.server) && !servers.has("*")) {
    for (const tool of input.tools) refused.push({ server: input.server, tool: tool.name, reason: `server '${input.server}' not in admission allowlist` })
    return { admitted: [], refused, code: "mcp_admission_denied_default" }
  }
  const admitted: HermesMcpCandidateTool[] = []
  for (const tool of input.tools) {
    const qualified = `${input.server}/${tool.name}`
    if (toolsAllow !== undefined && !toolsAllow.has(qualified) && !toolsAllow.has(tool.name) && !toolsAllow.has("*")) {
      refused.push({ server: input.server, tool: tool.name, reason: `tool '${qualified}' not in admission allowlist` })
      continue
    }
    admitted.push({
      name: hermesMungeToolName(input.server, tool.name),
      server: input.server,
      toolName: tool.name,
      description: tool.description ?? "",
      inputSchema: isRecord(tool.inputSchema) ? tool.inputSchema : { type: "object", properties: {} },
      toolset: `mcp-${input.server}`,
    })
  }
  return { admitted, refused, code: "admitted" }
}

// ---------------------------------------------------------------------------
// Service: handshake, discovery, lifecycle registry, connectors (M05/M06)
// ---------------------------------------------------------------------------

export interface HermesMcpClientResult {
  success: boolean
  ok?: boolean
  server?: string
  tools?: HermesMcpCandidateTool[]
  error?: string
  code?: string
  [key: string]: unknown
}

function refusal(code: string, error: string, extra: Record<string, unknown> = {}): HermesMcpClientResult {
  return { success: false, ok: false, code, error, ...extra }
}

interface ServerState {
  config: HermesMcpServerConfig
  state: "unknown" | "connecting" | "ready" | "failed" | "disabled" | "removed"
  tools: Array<{ name: string; description?: string; inputSchema?: unknown }>
  cachedTools: Array<{ name: string; description?: string; inputSchema?: unknown }>
  failures: number
  cooldownUntilMs: number
  lastError?: string
  handle?: HermesMcpStdioHandle
  sessionId?: string
  nextId: number
}

export function createHermesMcpClientService(deps: HermesMcpClientDeps = {}) {
  const nowMs = deps.nowMs ?? Date.now
  const protocolVersion = deps.protocolVersion ?? HERMES_MCP_PROTOCOL_VERSION
  const clientInfo = deps.clientInfo ?? { name: "omo-opencode-port", version: "0" }
  const servers = new Map<string, ServerState>()
  const CONNECT_CONCURRENCY = 4
  void CONNECT_CONCURRENCY

  async function resolveRefValue(ref: string): Promise<string | undefined> {
    if (deps.resolveSecret === undefined) return undefined
    const got = await deps.resolveSecret(ref)
    if (typeof got === "string" && got !== "") return got
    if (isRecord(got) && got["ok"] === true) return str(got["value"])
    return undefined
  }

  function scrubbedChildEnv(): Record<string, string> {
    return buildHermesSubprocessEnv({ baseEnv: deps.baseEnv ?? {} }).env
  }

  function noteFailure(state: ServerState, classified: { code: string; error: string }): void {
    state.failures += 1
    state.state = "failed"
    state.lastError = classified.error
    state.cooldownUntilMs = nowMs() + hermesMcpCooldownMs(state.failures)
  }

  async function httpRequest(state: ServerState, method: string, params: Record<string, unknown>, extraHeaders: Record<string, string> = {}): Promise<Record<string, unknown> | HermesMcpClientResult> {
    if (deps.fetcher === undefined) {
      return refusal("hermes_mcp_fetcher_missing", "MCP HTTP transport requires the injected fetcher dep 'hermes-mcp-http-fetcher'; none was provided", { server: state.config.name, missingDep: "hermes-mcp-http-fetcher" })
    }
    const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json", ...extraHeaders }
    for (const [key, ref] of Object.entries(state.config.headerRefs ?? {})) {
      const value = await resolveRefValue(ref)
      if (value !== undefined) headers[key] = value
    }
    if (state.sessionId !== undefined) headers["Mcp-Session-Id"] = state.sessionId
    const id = ++state.nextId
    try {
      const res = await deps.fetcher({ url: state.config.url ?? "", method: "POST", headers, body: { jsonrpc: "2.0", id, method, params } })
      if (res.status === 401 || res.status === 403) {
        if (deps.oauth !== undefined) {
          const granted = await deps.oauth.authorize(state.config.name)
          return httpRequest(state, method, params, granted.headers)
        }
        return refusal("mcp_oauth_required", `MCP server '${state.config.name}' requires OAuth (HTTP ${res.status}); no OAuth dep 'hermes-mcp-oauth' was provided`, { server: state.config.name, missingDep: "hermes-mcp-oauth" })
      }
      if (res.status >= 400) return refusal("mcp_transport_error", `MCP server '${state.config.name}' returned HTTP ${res.status}`, { server: state.config.name, status: res.status })
      const sid = res.headers?.["mcp-session-id"] ?? res.headers?.["Mcp-Session-Id"]
      if (sid !== undefined) state.sessionId = sid
      const payload = res.json
      if (!isRecord(payload)) return refusal("mcp_protocol_error", `MCP server '${state.config.name}' returned a non-object JSON-RPC payload`, { server: state.config.name })
      if (isRecord(payload["error"])) {
        return refusal("mcp_tool_error", `MCP server '${state.config.name}' error: ${errText(payload["error"]["message"] ?? "jsonrpc error")}`, { server: state.config.name })
      }
      return isRecord(payload["result"]) ? payload["result"] : payload
    } catch (err) {
      const classified = classifyHermesMcpError(err)
      return refusal(classified.code, `MCP server '${state.config.name}': ${classified.error}`, { server: state.config.name })
    }
  }

  async function stdioRequest(state: ServerState, method: string, params: Record<string, unknown>): Promise<Record<string, unknown> | HermesMcpClientResult> {
    const handle = state.handle
    if (handle === undefined) return refusal("mcp_connect_failed", `MCP server '${state.config.name}' stdio handle is not connected`, { server: state.config.name })
    const id = ++state.nextId
    try {
      handle.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }))
      const line = await handle.nextLine()
      const payload: unknown = JSON.parse(line)
      if (!isRecord(payload)) return refusal("mcp_protocol_error", `MCP server '${state.config.name}' returned a non-object JSON-RPC line`, { server: state.config.name })
      if (isRecord(payload["error"])) {
        return refusal("mcp_tool_error", `MCP server '${state.config.name}' error: ${errText(payload["error"]["message"] ?? "jsonrpc error")}`, { server: state.config.name })
      }
      return isRecord(payload["result"]) ? payload["result"] : payload
    } catch (err) {
      const classified = classifyHermesMcpError(err)
      return refusal(classified.code, `MCP server '${state.config.name}': ${classified.error}`, { server: state.config.name })
    }
  }

  async function request(state: ServerState, method: string, params: Record<string, unknown>): Promise<Record<string, unknown> | HermesMcpClientResult> {
    return state.config.kind === "http" ? httpRequest(state, method, params) : stdioRequest(state, method, params)
  }

  async function connectAndDiscover(config: HermesMcpServerConfig): Promise<HermesMcpClientResult> {
    let state = servers.get(config.name)
    if (state === undefined) {
      state = { config, state: "unknown", tools: [], cachedTools: [], failures: 0, cooldownUntilMs: 0, nextId: 0 }
      servers.set(config.name, state)
    } else {
      state.config = config
    }
    if (config.enabled === false) {
      state.state = "disabled"
      return refusal("mcp_server_disabled", `MCP server '${config.name}' is disabled`, { server: config.name })
    }
    if (state.failures > 0 && nowMs() < state.cooldownUntilMs) {
      return refusal("mcp_circuit_open", `MCP server '${config.name}' is in cooldown after ${state.failures} failure(s); retry at ${state.cooldownUntilMs}`, { server: config.name })
    }
    if (config.kind === "stdio") {
      if (deps.stdioRunner === undefined) {
        const classified = { code: "mcp_connect_failed" as const, error: "stdio runner dep 'hermes-mcp-stdio-runner' missing" }
        noteFailure(state, classified)
        return refusal(classified.code, `MCP server '${config.name}': ${classified.error}`, { server: config.name, missingDep: "hermes-mcp-stdio-runner" })
      }
      const env = scrubbedChildEnv()
      for (const [key, ref] of Object.entries(config.envRefs ?? {})) {
        const value = await resolveRefValue(ref)
        if (value !== undefined) env[key] = value
      }
      try {
        state.handle = await deps.stdioRunner.spawn([config.command ?? "", ...(config.args ?? [])], { env })
      } catch (err) {
        const classified = classifyHermesMcpError(err)
        noteFailure(state, classified)
        return refusal(classified.code, `MCP server '${config.name}': ${classified.error}`, { server: config.name })
      }
    }
    state.state = "connecting"
    const init = await request(state, "initialize", { protocolVersion, capabilities: {}, clientInfo })
    if (!isRecord(init) || init["success"] === false) {
      const code = isRecord(init) && typeof init["code"] === "string" ? String(init["code"]) : "mcp_protocol_error"
      const error = isRecord(init) && typeof init["error"] === "string" ? String(init["error"]) : "initialize handshake failed"
      noteFailure(state, { code, error })
      state.handle?.close()
      state.handle = undefined
      return refusal(code, error, { server: config.name })
    }
    if (config.kind === "http") {
      // notifications/initialized (best-effort over HTTP; stdio sends the line)
      void httpRequest(state, "notifications/initialized", {}).catch(() => undefined)
    } else {
      state.handle?.send(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }))
    }
    const listed = await request(state, "tools/list", {})
    if (!isRecord(listed) || listed["success"] === false) {
      const code = isRecord(listed) && typeof listed["code"] === "string" ? String(listed["code"]) : "mcp_protocol_error"
      const error = isRecord(listed) && typeof listed["error"] === "string" ? String(listed["error"]) : "tools/list failed"
      noteFailure(state, { code, error })
      return refusal(code, error, { server: config.name })
    }
    const rawTools = Array.isArray(listed["tools"]) ? listed["tools"] : []
    state.tools = rawTools.filter((t): t is { name: string; description?: string; inputSchema?: unknown } => isRecord(t) && typeof t["name"] === "string").map((t) => ({ name: t["name"], description: t["description"], inputSchema: t["inputSchema"] }))
    state.cachedTools = state.tools
    state.failures = 0
    state.state = "ready"
    return { success: true, server: config.name, tools: state.tools.map((t) => ({ name: hermesMungeToolName(config.name, t.name), server: config.name, toolName: t.name, description: t.description ?? "", inputSchema: isRecord(t.inputSchema) ? t.inputSchema : { type: "object", properties: {} }, toolset: `mcp-${config.name}` })) }
  }

  function registerServer(input: { name: string; config: unknown }): HermesMcpClientResult {
    const parsed = parseHermesMcpServerConfig(input.name, input.config)
    if (!parsed.ok) return refusal(parsed.code, parsed.error, { server: input.name })
    const existing = servers.get(input.name)
    servers.set(input.name, existing !== undefined ? { ...existing, config: parsed.config } : { config: parsed.config, state: "unknown", tools: [], cachedTools: [], failures: 0, cooldownUntilMs: 0, nextId: 0 })
    return { success: true, server: input.name, kind: parsed.config.kind }
  }

  async function discover(input: { name: string; allowlist?: HermesMcpAllowlist; lazy?: boolean }): Promise<HermesMcpClientResult & { admission?: HermesMcpAdmission }> {
    const state = servers.get(input.name)
    if (state === undefined) return refusal("mcp_server_unknown", `unknown MCP server '${input.name}'; register it first`, { server: input.name })
    if (input.lazy === true && state.cachedTools.length > 0) {
      const admission = admitHermesMcpTools({ server: input.name, tools: state.cachedTools, allowlist: input.allowlist })
      return { success: true, server: input.name, tools: admission.admitted, admission, lazy: true }
    }
    const connected = await connectAndDiscover(state.config)
    if (!connected.success) return connected
    const admission = admitHermesMcpTools({ server: input.name, tools: state.tools, allowlist: input.allowlist })
    return { ...connected, admission }
  }

  async function callTool(input: { server: string; tool: string; args?: Record<string, unknown> }): Promise<HermesMcpClientResult> {
    const state = servers.get(input.server)
    if (state === undefined) return refusal("mcp_server_unknown", `unknown MCP server '${input.server}'`, { server: input.server })
    if (state.state !== "ready") {
      const connected = await connectAndDiscover(state.config)
      if (!connected.success) return connected
    }
    const result = await request(state, "tools/call", { name: input.tool, arguments: input.args ?? {} })
    if (!isRecord(result) || result["success"] === false) return result as HermesMcpClientResult
    return { success: true, server: input.server, result }
  }

  function statusRows(): Array<Record<string, unknown>> {
    return [...servers.values()].map((state) => ({
      server: state.config.name,
      kind: state.config.kind,
      state: state.state,
      tools: state.tools.map((t) => t.name),
      cachedTools: state.cachedTools.map((t) => t.name),
      failures: state.failures,
      cooldownUntilMs: state.cooldownUntilMs,
      ...(state.lastError !== undefined ? { lastError: state.lastError } : {}),
      launch: hermesMcpLaunchDisplay(state.config),
    }))
  }

  async function manageConnections(input: Record<string, unknown>): Promise<HermesMcpClientResult> {
    const action = str(input["action"]) ?? "status"
    if (action === "status") return { success: true, servers: statusRows() }
    const name = str(input["server"]) ?? str(input["name"]) ?? str(input["connector"])
    if (name === undefined) return refusal("mcp_manage_server_required", `manage_connections action '${action}' requires a server name`, {})
    const state = servers.get(name)
    if (state === undefined) return refusal("mcp_server_unknown", `unknown MCP server '${name}'`, { server: name })
    if (action === "disable" || action === "enable") {
      if (state.config.hosted === true && action === "enable") {
        return refusal("mcp_hosted_portal_only", `hosted connector '${name}' enablement is portal-only (user decision)`, { server: name })
      }
      state.config.enabled = action === "enable"
      state.state = action === "enable" ? "unknown" : "disabled"
      return { success: true, server: name, action, enabled: state.config.enabled }
    }
    if (action === "remove") {
      if (state.config.hosted === true) return refusal("mcp_hosted_portal_only", `hosted connector '${name}' removal stays portal-only (user decision); plain MCP servers are fully manageable`, { server: name })
      state.handle?.close()
      servers.delete(name)
      return { success: true, server: name, action, removed: true }
    }
    if (action === "inspect") return { success: true, server: name, row: statusRows().find((r) => r["server"] === name) }
    if (action === "authorize" || action === "install") {
      return refusal("mcp_connect_failed", `manage_connections '${action}' for '${name}' requires user consent through the connection-operation host (M05); this client surface does not fake consent`, { server: name, missingDep: "hermes-connection-consent" })
    }
    return refusal("mcp_manage_action_unknown", `unknown manage_connections action '${action}'`, { server: name })
  }

  async function manageCatalog(input: Record<string, unknown>): Promise<HermesMcpClientResult> {
    const action = str(input["action"]) ?? "search"
    if (action === "search") {
      if (deps.catalogProvider === undefined) {
        return refusal("hermes_catalog_provider_missing", "manage_catalog search requires the injected catalog provider dep 'hermes-catalog-provider'; none was provided", { missingDep: "hermes-catalog-provider" })
      }
      const rows = await deps.catalogProvider(str(input["query"]) ?? "")
      return { success: true, results: rows }
    }
    if (action === "install") {
      return refusal("mcp_connect_failed", "manage_catalog install opens the M05 connection operation behind a per-item approval card; this client surface does not fake the card", { missingDep: "hermes-connection-consent" })
    }
    return refusal("mcp_catalog_action_unknown", `unknown manage_catalog action '${action}'`, {})
  }

  /** Keyless MCP tools/call over HTTP (M08/W07 mechanism, standalone entry). */
  async function keylessCall(input: { url: string; tool: string; args?: Record<string, unknown> }): Promise<HermesMcpClientResult> {
    if (deps.fetcher === undefined) {
      return refusal("hermes_mcp_fetcher_missing", "keyless MCP requires the injected fetcher dep 'hermes-mcp-http-fetcher'", { missingDep: "hermes-mcp-http-fetcher" })
    }
    try {
      const res = await deps.fetcher({
        url: input.url,
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: input.tool, arguments: input.args ?? {} } },
      })
      if (res.status >= 400) return refusal("mcp_transport_error", `keyless MCP returned HTTP ${res.status}`, { status: res.status })
      return { success: true, result: res.json }
    } catch (err) {
      const classified = classifyHermesMcpError(err)
      return refusal(classified.code, classified.error, {})
    }
  }

  return {
    registerServer,
    connectAndDiscover,
    discover,
    callTool,
    statusRows,
    manageConnections,
    manageCatalog,
    keylessCall,
    admit: admitHermesMcpTools,
  }
}

export type HermesMcpClientService = ReturnType<typeof createHermesMcpClientService>

export function parseHermesMcpClientConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) return input as Record<string, unknown>
  return {}
}

/** Services-only microlith: claims ZERO tools. Admission gate only (see header). */
export function createHermesMcpClientFeature(deps: HermesMcpClientDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-mcp-client",
    apiVersion: 1,
    provides: ["hermes-mcp-client"],
    configSchema: { parse: parseHermesMcpClientConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      ctx.services.set("hermes-mcp-client", createHermesMcpClientService(deps))
      ctx.log("hermes-mcp-client ready", { admission: "default-deny" })
      return {}
    },
  })
}
