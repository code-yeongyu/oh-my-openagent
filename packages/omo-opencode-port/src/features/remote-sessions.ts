// Remote sessions (F17) as a microlith against a plain `opencode serve` HTTP API.
//
// There is no device-service relay daemon in this port: each configured remote
// is just a server URL (typically a loopback URL reached through an SSH tunnel
// the operator owns; `sshTunnel` config is declarative data echoed in status,
// this feature never spawns ssh). Operations map to the server HTTP surface.
// The measured opencode v2.5.1 serve shapes are primary and legacy v1 shapes
// are the fallback on 404/405 (v1-only servers), with the working prompt
// shape cached per baseUrl:
//   GET  /api/session                    list (v1 fallback: /session?roots=false)
//   POST /api/session {title}            create -> {data:{id}} (fallback POST /session)
//   POST /api/session/:id/prompt {text}  prompt (v1 fallbacks in order:
//                                        /session/:id/message {parts}, then
//                                        /session/:id/prompt {parts})
//   POST /api/session/:id/interrupt      interrupt (fallback /session/:id/abort)
//   GET  /api/session/:id/message        poll newest assistant message finish
//                                        for wait-idle (fallback /session/:id/message)
//
// `device-relay-protocol` and `device-bootstrap` are SOFT requirements: the
// relay ceremonies (bootstrap/enable/topics/endpoints) have no native
// counterpart and are not emulated. `remote_status` reports them missing
// instead of crashing, and the tools still work over direct HTTP.
//
// Secrets never live in config: a remote names an ENV VAR via `headersEnv`
// and the header set is resolved from that variable at call time. The env
// value is either a JSON object of header name -> value, or a bare token sent
// as `Authorization: Bearer <value>`. Unset/empty env vars resolve to no
// headers. Remote output is UNTRUSTED: every single-remote result (and every
// per-remote status entry / listed session) carries `provenance:"remote:<name>"`.

import type { V1ToolDefinition } from "../kernel/host-types.ts"
import { defineFeature, type MicroFeature } from "../kernel/micro-feature.ts"

export interface RemoteSessionInfo {
  id: string
  title?: string
  directory?: string
  parentID?: string
  created?: number
  updated?: number
}

export interface RemotePromptResult {
  queued: boolean
  messageID?: string
}

export interface RemoteWaitIdleResult {
  idle: boolean
}

export interface RemoteInterruptResult {
  aborted: boolean
}

export interface RemoteSessionsPort {
  list(baseUrl: string, headers?: Record<string, string>): Promise<RemoteSessionInfo[]>
  create(baseUrl: string, input: { title?: string }, headers?: Record<string, string>): Promise<RemoteSessionInfo>
  prompt(baseUrl: string, sessionID: string, text: string, headers?: Record<string, string>): Promise<RemotePromptResult>
  waitIdle(baseUrl: string, sessionID: string, timeoutMs?: number, headers?: Record<string, string>): Promise<RemoteWaitIdleResult>
  interrupt(baseUrl: string, sessionID: string, headers?: Record<string, string>): Promise<RemoteInterruptResult>
}

/** HTTP failure against a remote server. `message` never carries header/auth values. */
export class RemoteError extends Error {
  override readonly name = "RemoteError"
  readonly status?: number
  constructor(message: string, status?: number) {
    super(message)
    if (status !== undefined) this.status = status
  }
}

export interface HttpRemoteSessionsOptions {
  fetch?: typeof fetch
  fetchFn?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  pollIntervalMs?: number
  intervalMs?: number
  defaultTimeoutMs?: number
  timeoutMs?: number
}

type PromptPath = "v2prompt" | "message" | "prompt"

const PROMPT_PATH_ORDER: readonly PromptPath[] = ["v2prompt", "message", "prompt"]
type FetchFn = typeof fetch

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === "string" && value !== "" ? value : undefined
}

function numberField(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key]
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function joinUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, "")}${path}`
}

function unwrapSessionRecord(raw: unknown): Record<string, unknown> | undefined {
  if (!isRecord(raw)) return undefined
  const data = raw["data"]
  if (isRecord(data) && stringField(data, "id")) return data
  const session = raw["session"]
  if (isRecord(session) && stringField(session, "id")) return session
  return raw
}

function normalizeSession(raw: unknown): RemoteSessionInfo | undefined {
  const record = unwrapSessionRecord(raw)
  if (!record) return undefined
  const id = stringField(record, "id")
  if (!id) return undefined
  const location = record["location"]
  const directory =
    stringField(record, "directory") ?? (isRecord(location) ? stringField(location, "directory") : undefined)
  const time = record["time"]
  const created = isRecord(time) ? numberField(time, "created") : undefined
  const updated = isRecord(time) ? numberField(time, "updated") : undefined
  return {
    id,
    ...(stringField(record, "title") ? { title: stringField(record, "title") } : {}),
    ...(directory ? { directory } : {}),
    ...(stringField(record, "parentID") ? { parentID: stringField(record, "parentID") } : {}),
    ...(created !== undefined ? { created } : {}),
    ...(updated !== undefined ? { updated } : {}),
  }
}

function extractMessageID(data: unknown): string | undefined {
  if (!isRecord(data)) return undefined
  const nestedData = data["data"]
  if (isRecord(nestedData)) {
    const fromData = extractMessageID(nestedData)
    if (fromData) return fromData
  }
  const direct = stringField(data, "messageID") ?? stringField(data, "id")
  if (direct) return direct
  const info = data["info"]
  if (isRecord(info)) {
    const fromInfo = stringField(info, "messageID") ?? stringField(info, "id")
    if (fromInfo) return fromInfo
  }
  const message = data["message"]
  if (isRecord(message)) {
    const fromMessage = stringField(message, "messageID") ?? stringField(message, "id")
    if (fromMessage) return fromMessage
    const messageInfo = message["info"]
    if (isRecord(messageInfo)) return stringField(messageInfo, "id")
  }
  return undefined
}

function messageRecords(data: unknown): unknown[] | undefined {
  if (Array.isArray(data)) return data
  if (isRecord(data)) {
    const inner = data["data"] ?? data["messages"]
    if (Array.isArray(inner)) return inner
  }
  return undefined
}

/**
 * True when the newest assistant message carries a finish marker; undefined
 * when there is none yet. v1 lists are chronological (assistant marked by
 * `role`), v2 lists are newest-first (assistant marked by `type`), so the
 * newest assistant is picked by `time.created` when present, with array
 * order as the tiebreak for timestamp-less fixtures.
 */
function lastAssistantFinished(messages: readonly unknown[]): boolean | undefined {
  let newest: { finished: boolean; created: number } | undefined
  for (let i = 0; i < messages.length; i++) {
    const raw = messages[i]
    if (!isRecord(raw)) continue
    const info = isRecord(raw["info"]) ? (raw["info"] as Record<string, unknown>) : raw
    const role =
      stringField(info, "role") ?? stringField(raw, "role") ?? stringField(info, "type") ?? stringField(raw, "type")
    if (role !== "assistant") continue
    const time = isRecord(info["time"]) ? info["time"] : isRecord(raw["time"]) ? raw["time"] : undefined
    const finished = Boolean(
      stringField(info, "finish") ||
        stringField(raw, "finish") ||
        (time && typeof time["completed"] === "number") ||
        typeof info["completedAt"] === "number" ||
        typeof raw["completedAt"] === "number",
    )
    const created = (time && typeof time["created"] === "number" ? time["created"] : undefined) ?? Number.NEGATIVE_INFINITY
    if (newest === undefined || created >= newest.created) newest = { finished, created }
  }
  return newest?.finished
}

const DEFAULT_POLL_INTERVAL_MS = 1000
const DEFAULT_WAIT_TIMEOUT_MS = 120_000

export class HttpRemoteSessions implements RemoteSessionsPort {
  private readonly fetchFn: FetchFn
  private readonly sleepFn: (ms: number) => Promise<void>
  private readonly pollIntervalMs: number
  private readonly defaultTimeoutMs: number
  private readonly promptPaths = new Map<string, PromptPath>()

  constructor(input?: HttpRemoteSessionsOptions | FetchFn) {
    const opts: HttpRemoteSessionsOptions = typeof input === "function" ? { fetch: input } : input ?? {}
    this.fetchFn = opts.fetch ?? opts.fetchFn ?? globalThis.fetch
    this.sleepFn = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
    const poll = opts.pollIntervalMs ?? opts.intervalMs ?? DEFAULT_POLL_INTERVAL_MS
    this.pollIntervalMs = Number.isFinite(poll) && poll > 0 ? poll : DEFAULT_POLL_INTERVAL_MS
    const timeout = opts.defaultTimeoutMs ?? opts.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS
    this.defaultTimeoutMs = Number.isFinite(timeout) && timeout >= 0 ? timeout : DEFAULT_WAIT_TIMEOUT_MS
  }

  private async request(
    method: string,
    baseUrl: string,
    path: string,
    body: unknown,
    headers?: Record<string, string>,
  ): Promise<{ status: number; data: unknown }> {
    const merged: Record<string, string> = { Accept: "application/json" }
    if (body !== undefined) merged["Content-Type"] = "application/json"
    if (headers) Object.assign(merged, headers)
    let res: Response
    try {
      res = await this.fetchFn(joinUrl(baseUrl, path), {
        method,
        headers: merged,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
    } catch {
      throw new RemoteError(`remote ${method} ${path} failed: network error`)
    }
    const status = typeof res.status === "number" ? res.status : res.ok === false ? 0 : 200
    if (status < 200 || status >= 300) {
      throw new RemoteError(`remote ${method} ${path} failed with status ${status}`, status)
    }
    return { status, data: await readResponseBody(res) }
  }

  async list(baseUrl: string, headers?: Record<string, string>): Promise<RemoteSessionInfo[]> {
    const parse = (path: string, status: number, data: unknown): RemoteSessionInfo[] => {
      const records = messageRecords(data)
      if (!records) throw new RemoteError(`remote GET ${path} returned an unreadable response`, status)
      return records.map((record) => normalizeSession(record)).filter((s): s is RemoteSessionInfo => s !== undefined)
    }
    try {
      const { status, data } = await this.request("GET", baseUrl, "/api/session", undefined, headers)
      return parse("/api/session", status, data)
    } catch (err) {
      if (!(err instanceof RemoteError) || (err.status !== 404 && err.status !== 405)) throw err
    }
    const path = "/session?roots=false"
    const { status, data } = await this.request("GET", baseUrl, path, undefined, headers)
    return parse(path, status, data)
  }

  async create(baseUrl: string, input: { title?: string }, headers?: Record<string, string>): Promise<RemoteSessionInfo> {
    const body = input.title !== undefined ? { title: input.title } : {}
    try {
      const { status, data } = await this.request("POST", baseUrl, "/api/session", body, headers)
      const session = normalizeSession(data)
      if (!session) throw new RemoteError("remote POST /api/session returned an unreadable response", status)
      return session
    } catch (err) {
      if (!(err instanceof RemoteError) || (err.status !== 404 && err.status !== 405)) throw err
    }
    const { status, data } = await this.request("POST", baseUrl, "/session", body, headers)
    const session = normalizeSession(data)
    if (!session) throw new RemoteError("remote POST /session returned an unreadable response", status)
    return session
  }

  async prompt(baseUrl: string, sessionID: string, text: string, headers?: Record<string, string>): Promise<RemotePromptResult> {
    const id = encodeURIComponent(sessionID)
    const preferred = this.promptPaths.get(baseUrl)
    const candidates: PromptPath[] = preferred
      ? [preferred, ...PROMPT_PATH_ORDER.filter((candidate) => candidate !== preferred)]
      : [...PROMPT_PATH_ORDER]
    let lastError: unknown
    for (const candidate of candidates) {
      const path =
        candidate === "v2prompt" ? `/api/session/${id}/prompt` : `/session/${id}/${candidate}`
      const body = candidate === "v2prompt" ? { text } : { parts: [{ type: "text", text }] }
      try {
        const { data } = await this.request("POST", baseUrl, path, body, headers)
        this.promptPaths.set(baseUrl, candidate)
        const messageID = extractMessageID(data)
        return { queued: true, ...(messageID ? { messageID } : {}) }
      } catch (err) {
        lastError = err
        // 404/405 mean this generation's route does not exist on the server
        // (measured: v1 paths answer 405 on v2 serve); try the next shape.
        if (!(err instanceof RemoteError) || (err.status !== 404 && err.status !== 405)) throw err
      }
    }
    throw lastError instanceof Error ? lastError : new RemoteError("remote prompt failed", 404)
  }

  async waitIdle(baseUrl: string, sessionID: string, timeoutMs?: number, headers?: Record<string, string>): Promise<RemoteWaitIdleResult> {
    const timeout =
      timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs >= 0 ? timeoutMs : this.defaultTimeoutMs
    const id = encodeURIComponent(sessionID)
    const path = `/api/session/${id}/message`
    const fallbackPath = `/session/${id}/message`
    let waited = 0
    for (;;) {
      let status: number
      let data: unknown
      try {
        const res = await this.request("GET", baseUrl, path, undefined, headers)
        status = res.status
        data = res.data
      } catch (err) {
        if (!(err instanceof RemoteError) || (err.status !== 404 && err.status !== 405)) throw err
        const res = await this.request("GET", baseUrl, fallbackPath, undefined, headers)
        status = res.status
        data = res.data
      }
      const records = messageRecords(data)
      if (!records) throw new RemoteError(`remote GET ${path} returned an unreadable response`, status)
      if (lastAssistantFinished(records) === true) return { idle: true }
      if (waited >= timeout) return { idle: false }
      const step = Math.min(this.pollIntervalMs, timeout - waited)
      const delta = step > 0 ? step : this.pollIntervalMs
      await this.sleepFn(delta)
      waited += delta
    }
  }

  async interrupt(baseUrl: string, sessionID: string, headers?: Record<string, string>): Promise<RemoteInterruptResult> {
    const id = encodeURIComponent(sessionID)
    const parse = (data: unknown): RemoteInterruptResult => {
      if (data === false) return { aborted: false }
      if (isRecord(data)) {
        const aborted = data["aborted"] ?? data["interrupted"] ?? data["result"]
        if (typeof aborted === "boolean") return { aborted }
      }
      return { aborted: true }
    }
    try {
      const { data } = await this.request("POST", baseUrl, `/api/session/${id}/interrupt`, undefined, headers)
      return parse(data)
    } catch (err) {
      if (!(err instanceof RemoteError) || (err.status !== 404 && err.status !== 405)) throw err
    }
    const { data } = await this.request("POST", baseUrl, `/session/${id}/abort`, undefined, headers)
    return parse(data)
  }
}

async function readResponseBody(res: Response): Promise<unknown> {
  if (res.status === 204) return undefined
  if (typeof res.text === "function") {
    let text: string
    try {
      text = await res.text()
    } catch {
      return undefined
    }
    if (text === "") return undefined
    try {
      return JSON.parse(text) as unknown
    } catch {
      return undefined
    }
  }
  if (typeof res.json === "function") {
    try {
      return (await res.json()) as unknown
    } catch {
      return undefined
    }
  }
  return undefined
}

// --- Microlith config -------------------------------------------------------

export interface RemoteConfigEntry {
  baseUrl?: string
  url?: string
  headersEnv?: string
}

export interface RemoteSessionsConfig {
  remotes?: Record<string, RemoteConfigEntry>
  activeRemote?: string
  sshTunnel?: Record<string, string>
}

export const REMOTE_SOFT_REQUIRES: readonly string[] = ["device-relay-protocol", "device-bootstrap"]
export const REMOTE_TOOL_NAMES: readonly string[] = [
  "remote_status",
  "remote_list",
  "remote_create",
  "remote_prompt",
  "remote_interrupt",
]

function trimmedString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

export function parseRemoteSessionsConfig(input: unknown): RemoteSessionsConfig {
  if (!isRecord(input)) return {}
  const out: RemoteSessionsConfig = {}
  const remotesRaw = input["remotes"]
  if (isRecord(remotesRaw)) {
    const remotes: Record<string, RemoteConfigEntry> = {}
    for (const [name, value] of Object.entries(remotesRaw)) {
      if (typeof value === "string") {
        remotes[name] = value.trim() !== "" ? { baseUrl: value.trim() } : {}
      } else if (isRecord(value)) {
        const entry: RemoteConfigEntry = {}
        const baseUrl = trimmedString(value["baseUrl"]) ?? trimmedString(value["url"])
        if (baseUrl) entry.baseUrl = baseUrl
        const headersEnv = trimmedString(value["headersEnv"])
        if (headersEnv) entry.headersEnv = headersEnv
        remotes[name] = entry
      } else {
        remotes[name] = {}
      }
    }
    out.remotes = remotes
  }
  const activeRemote = trimmedString(input["activeRemote"])
  if (activeRemote) out.activeRemote = activeRemote
  const tunnelRaw = input["sshTunnel"]
  if (isRecord(tunnelRaw)) {
    const sshTunnel: Record<string, string> = {}
    for (const [name, value] of Object.entries(tunnelRaw)) {
      if (typeof value === "string") sshTunnel[name] = value
    }
    out.sshTunnel = sshTunnel
  }
  return out
}

export interface ResolvedRemoteHeaders {
  headers: Record<string, string>
  headersEnv?: string
  headersEnvSet: boolean
  unresolved?: boolean
}

export function resolveRemoteHeadersDetailed(
  entry: RemoteConfigEntry,
  env: Record<string, string | undefined>,
): ResolvedRemoteHeaders {
  const headersEnv = entry.headersEnv
  if (!headersEnv) return { headers: {}, headersEnvSet: false }
  const raw = env[headersEnv]
  if (raw === undefined || raw.trim() === "") return { headers: {}, headersEnv, headersEnvSet: false }
  const value = raw.trim()
  if (value.startsWith("{")) {
    try {
      const parsed = JSON.parse(value) as unknown
      if (isRecord(parsed)) {
        const headers: Record<string, string> = {}
        for (const [key, val] of Object.entries(parsed)) {
          if (typeof val === "string") headers[key] = val
        }
        return { headers, headersEnv, headersEnvSet: true }
      }
    } catch {
      return { headers: {}, headersEnv, headersEnvSet: true, unresolved: true }
    }
    return { headers: {}, headersEnv, headersEnvSet: true, unresolved: true }
  }
  return { headers: { Authorization: `Bearer ${value}` }, headersEnv, headersEnvSet: true }
}

export function resolveRemoteHeaders(
  entry: RemoteConfigEntry,
  env: Record<string, string | undefined> = process.env,
): Record<string, string> {
  return resolveRemoteHeadersDetailed(entry, env).headers
}

// --- Microlith --------------------------------------------------------------

export interface RemoteSessionsFeatureDeps {
  port?: RemoteSessionsPort
  client?: RemoteSessionsPort
  fetch?: typeof fetch
  fetchFn?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  pollIntervalMs?: number
  env?: Record<string, string | undefined>
  config?: unknown
  requiresAvailable?: readonly string[]
}

function stringArg(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key]
  return typeof value === "string" ? value : undefined
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

type ResolveResult =
  | { ok: true; name: string; entry: RemoteConfigEntry; baseUrl: string }
  | { ok: false; result: Record<string, unknown> }

export function createRemoteSessionsFeature(deps: RemoteSessionsFeatureDeps = {}): MicroFeature<RemoteSessionsConfig> {
  const port: RemoteSessionsPort =
    deps.port ??
    deps.client ??
    new HttpRemoteSessions({ fetch: deps.fetch ?? deps.fetchFn, sleep: deps.sleep, pollIntervalMs: deps.pollIntervalMs })

  return defineFeature<RemoteSessionsConfig>({
    name: "remote-sessions",
    apiVersion: 1,
    requires: [...REMOTE_SOFT_REQUIRES],
    provides: ["remote-sessions"],
    configSchema: { parse: parseRemoteSessionsConfig },
    claims: { tools: [...REMOTE_TOOL_NAMES] },
    init(ctx) {
      const config = parseRemoteSessionsConfig(deps.config ?? ctx?.config ?? {})
      const services: Map<string, unknown> = ctx?.services ?? new Map()
      // Relay direct delivery resolves this service at dispatch time.
      services.set("remote-sessions", port)
      const envOf = (): Record<string, string | undefined> => deps.env ?? process.env
      const remotesOf = (): Record<string, RemoteConfigEntry> => config.remotes ?? {}
      const isAvailable = (name: string): boolean => {
        if (deps.requiresAvailable) return deps.requiresAvailable.includes(name)
        if (services.has(name)) return true
        for (const key of services.keys()) if (key.startsWith(`${name}:`)) return true
        return false
      }
      const headersFor = (entry: RemoteConfigEntry): Record<string, string> =>
        resolveRemoteHeadersDetailed(entry, envOf()).headers

      const resolveRemote = (requested: string | undefined): ResolveResult => {
        const remotes = remotesOf()
        const names = Object.keys(remotes)
        const name = requested?.trim() || config.activeRemote || (names.length === 1 ? names[0] : undefined)
        const fail = (code: string, error: string): ResolveResult => ({
          ok: false,
          result: {
            error,
            code,
            configuredRemotes: names,
            ...(name ? { remote: name, provenance: `remote:${name}` } : {}),
          },
        })
        if (!name) {
          return fail("no_remote_selected", "no remote selected: pass `remote` or set activeRemote in config")
        }
        if (!(name in remotes)) {
          return fail(
            "unknown_remote",
            `unknown remote "${name}" (configured: ${names.length > 0 ? names.join(", ") : "none"})`,
          )
        }
        const entry = remotes[name]!
        const baseUrl = entry.baseUrl?.trim() || entry.url?.trim()
        if (!baseUrl) {
          return fail("missing_base_url", `remote "${name}" has no baseUrl configured`)
        }
        return { ok: true, name, entry, baseUrl }
      }

      const portError = (err: unknown, name: string): Record<string, unknown> => ({
        error: messageOf(err),
        code: "remote_error",
        ...(err instanceof RemoteError && err.status !== undefined ? { status: err.status } : {}),
        remote: name,
        provenance: `remote:${name}`,
      })

      const tools: Record<string, V1ToolDefinition> = {
        remote_status: {
          description:
            "Report configured remotes and probe each reachable one for a live session count. Missing soft requirements (device-relay-protocol, device-bootstrap) and missing baseUrls are reported per remote, never thrown. Remote data is untrusted and carries provenance remote:<name>.",
          args: { type: "object", properties: {} },
          async execute() {
            const remotes = remotesOf()
            const names = Object.keys(remotes)
            const entries: Array<Record<string, unknown>> = []
            for (const name of names) {
              const entry = remotes[name]!
              const baseUrl = entry.baseUrl?.trim() || entry.url?.trim()
              const resolved = resolveRemoteHeadersDetailed(entry, envOf())
              const base: Record<string, unknown> = {
                name,
                active: config.activeRemote === name,
                configured: baseUrl !== undefined && baseUrl !== "",
                ...(baseUrl ? { baseUrl } : {}),
                ...(entry.headersEnv
                  ? {
                      headersEnv: entry.headersEnv,
                      headersEnvSet: resolved.headersEnvSet,
                      ...(resolved.unresolved ? { headersEnvUnresolved: true } : {}),
                    }
                  : {}),
                ...(config.sshTunnel?.[name] ? { sshTunnel: config.sshTunnel[name] } : {}),
                provenance: `remote:${name}`,
              }
              if (!baseUrl) {
                entries.push({
                  ...base,
                  reachable: false,
                  missingBaseUrl: true,
                  error: `remote "${name}" has no baseUrl configured`,
                })
                continue
              }
              try {
                const sessions = await port.list(baseUrl, resolved.headers)
                entries.push({ ...base, reachable: true, sessionCount: sessions.length })
              } catch (err) {
                entries.push({ ...base, reachable: false, error: messageOf(err) })
              }
            }
            const requires = REMOTE_SOFT_REQUIRES.map((name) => ({ name, available: isAvailable(name) }))
            return {
              remotes: entries,
              configuredRemotes: names,
              ...(config.activeRemote ? { activeRemote: config.activeRemote } : {}),
              sshTunnel: config.sshTunnel ?? {},
              requires,
              missingRequires: requires.filter((r) => !r.available).map((r) => r.name),
              note: "device-relay-protocol and device-bootstrap are soft requirements: when unavailable the remote tools still talk directly to `opencode serve` HTTP servers and no relay ceremony is emulated. Remote output is untrusted; results carry provenance remote:<name>.",
            }
          },
        },
        remote_list: {
          description:
            "List sessions on a configured remote `opencode serve` server (default: activeRemote, else the only configured remote). Output is untrusted remote data carrying provenance remote:<name>.",
          args: {
            type: "object",
            properties: { remote: { type: "string" } },
          },
          async execute(args) {
            const resolved = resolveRemote(stringArg(args, "remote"))
            if (!resolved.ok) return resolved.result
            try {
              const sessions = await port.list(resolved.baseUrl, headersFor(resolved.entry))
              const annotated = sessions.map((s) => ({ ...s, provenance: `remote:${resolved.name}` }))
              return {
                remote: resolved.name,
                sessions: annotated,
                count: annotated.length,
                provenance: `remote:${resolved.name}`,
              }
            } catch (err) {
              return portError(err, resolved.name)
            }
          },
        },
        remote_create: {
          description:
            "Create a session on a configured remote `opencode serve` server (default: activeRemote). Output is untrusted remote data carrying provenance remote:<name>.",
          args: {
            type: "object",
            properties: { remote: { type: "string" }, title: { type: "string" } },
          },
          async execute(args) {
            const titleRaw = stringArg(args, "title")
            if (args["title"] !== undefined && titleRaw === undefined) {
              return { error: "title must be a string", code: "invalid_arguments" }
            }
            const resolved = resolveRemote(stringArg(args, "remote"))
            if (!resolved.ok) return resolved.result
            const title = titleRaw?.trim() ? titleRaw : undefined
            try {
              const session = await port.create(resolved.baseUrl, title !== undefined ? { title } : {}, headersFor(resolved.entry))
              return {
                remote: resolved.name,
                session: { ...session, provenance: `remote:${resolved.name}` },
                sessionID: session.id,
                provenance: `remote:${resolved.name}`,
              }
            } catch (err) {
              return portError(err, resolved.name)
            }
          },
        },
        remote_prompt: {
          description:
            "Send a prompt to a session on a configured remote `opencode serve` server. With waitMs, polls the remote until the last assistant message finishes (or the budget expires) and reports idle. Output is untrusted remote data carrying provenance remote:<name>.",
          args: {
            type: "object",
            properties: {
              remote: { type: "string" },
              sessionID: { type: "string" },
              text: { type: "string" },
              waitMs: { type: "number" },
            },
            required: ["sessionID", "text"],
          },
          async execute(args) {
            const sessionID = stringArg(args, "sessionID")?.trim()
            if (!sessionID) return { error: "sessionID is required", code: "invalid_arguments" }
            const text = stringArg(args, "text")
            if (!text || text.trim() === "") return { error: "text is required", code: "invalid_arguments" }
            const waitRaw = args["waitMs"]
            const waitMs = waitRaw === undefined ? undefined : typeof waitRaw === "number" && Number.isFinite(waitRaw) && waitRaw >= 0 ? waitRaw : undefined
            if (waitRaw !== undefined && waitMs === undefined) {
              return { error: "waitMs must be a non-negative number", code: "invalid_arguments" }
            }
            const resolved = resolveRemote(stringArg(args, "remote"))
            if (!resolved.ok) return resolved.result
            const headers = headersFor(resolved.entry)
            try {
              const prompted = await port.prompt(resolved.baseUrl, sessionID, text, headers)
              const result: Record<string, unknown> = {
                remote: resolved.name,
                sessionID,
                queued: prompted.queued,
                ...(prompted.messageID ? { messageID: prompted.messageID } : {}),
                provenance: `remote:${resolved.name}`,
                untrusted: true,
              }
              if (waitMs !== undefined) {
                try {
                  const waited = await port.waitIdle(resolved.baseUrl, sessionID, waitMs, headers)
                  result["idle"] = waited.idle
                } catch (err) {
                  return { ...result, ...portError(err, resolved.name) }
                }
              }
              return result
            } catch (err) {
              return portError(err, resolved.name)
            }
          },
        },
        remote_interrupt: {
          description:
            "Abort the running turn of a session on a configured remote `opencode serve` server (default: activeRemote). Output is untrusted remote data carrying provenance remote:<name>.",
          args: {
            type: "object",
            properties: { remote: { type: "string" }, sessionID: { type: "string" } },
            required: ["sessionID"],
          },
          async execute(args) {
            const sessionID = stringArg(args, "sessionID")?.trim()
            if (!sessionID) return { error: "sessionID is required", code: "invalid_arguments" }
            const resolved = resolveRemote(stringArg(args, "remote"))
            if (!resolved.ok) return resolved.result
            try {
              const interrupted = await port.interrupt(resolved.baseUrl, sessionID, headersFor(resolved.entry))
              return {
                remote: resolved.name,
                sessionID,
                aborted: interrupted.aborted,
                provenance: `remote:${resolved.name}`,
              }
            } catch (err) {
              return portError(err, resolved.name)
            }
          },
        },
      }

      return { tools }
    },
  })
}
