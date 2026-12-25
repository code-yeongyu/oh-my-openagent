// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: hermes-agent gateway/platforms/api_server.py
// (_http_route_table: 33 base routes), api_server_runs.py (8 durable
// /v1/runs routes), api_server_room_grants.py (5 room-member routes):
// 46 distinct method+path routes total. api_server_run_idempotency.py
// (durable reservations keyed by client run_id + request fingerprint),
// api_server_response_store.py (durable responses),
// api_server_memory_sessions.py (per-session memory pins across
// requests; recall backed by the W3 memorySessionRecall contract in
// hermes-episodic-search.ts), api_server_config_guard.py (Bearer
// startup guard; the daemon module owns the token gate), model routing
// in api_server.py (_parse_model_routes/_resolve_route precedence:
// alias > per-request > session lock > global).
// W8 rows H537-H548 (S5-A01..A12). Pure handlers: (request, deps) ->
// {status, body}; no listening, no timers, no network here. The slice
// 46-route census has no files route; media parts ride
// /v1/chat/completions content parts (A04).

import { createHash, randomBytes } from "node:crypto"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import type { MemorySessionRecallRequest, SearchHit } from "./hermes-episodic-search.ts"
import { GATEWAY_PLATFORM_IDS } from "./hermes-gateway-core.ts"

// ---------------------------------------------------------------------------
// Route table: exactly 46 (33 base + 8 runs + 5 room-member grants)
// ---------------------------------------------------------------------------

export interface HermesApiRouteDef {
  method: string
  path: string
  name: string
}

export const HERMES_API_SERVER_ROUTES: readonly HermesApiRouteDef[] = [
  { method: "GET", path: "/health", name: "health" },
  { method: "GET", path: "/health/detailed", name: "health_detailed" },
  { method: "GET", path: "/v1/health", name: "health_v1" },
  { method: "GET", path: "/v1/models", name: "models" },
  { method: "GET", path: "/api/model/options", name: "model_options" },
  { method: "GET", path: "/v1/capabilities", name: "capabilities" },
  { method: "GET", path: "/v1/skills", name: "skills" },
  { method: "GET", path: "/v1/toolsets", name: "toolsets" },
  { method: "GET", path: "/api/sessions", name: "session_list" },
  { method: "POST", path: "/api/sessions", name: "session_create" },
  { method: "GET", path: "/api/sessions/{session_id}", name: "session_get" },
  { method: "PATCH", path: "/api/sessions/{session_id}", name: "session_patch" },
  { method: "DELETE", path: "/api/sessions/{session_id}", name: "session_delete" },
  { method: "GET", path: "/api/sessions/{session_id}/messages", name: "session_messages" },
  { method: "GET", path: "/api/sessions/{session_id}/messages/{message_id}", name: "session_message" },
  { method: "POST", path: "/api/sessions/{session_id}/fork", name: "session_fork" },
  { method: "POST", path: "/api/sessions/{session_id}/chat", name: "session_chat" },
  { method: "POST", path: "/api/sessions/{session_id}/chat/stream", name: "session_chat_stream" },
  { method: "POST", path: "/api/sessions/{session_id}/model", name: "session_model_lock" },
  { method: "POST", path: "/v1/chat/completions", name: "chat_completions" },
  { method: "POST", path: "/v1/responses", name: "responses_create" },
  { method: "GET", path: "/v1/responses/{response_id}", name: "responses_get" },
  { method: "DELETE", path: "/v1/responses/{response_id}", name: "responses_delete" },
  { method: "POST", path: "/api/platforms/{platform}/events", name: "platform_events" },
  { method: "GET", path: "/api/jobs", name: "jobs_list" },
  { method: "POST", path: "/api/jobs", name: "jobs_create" },
  { method: "GET", path: "/api/jobs/{job_id}", name: "jobs_get" },
  { method: "PATCH", path: "/api/jobs/{job_id}", name: "jobs_patch" },
  { method: "DELETE", path: "/api/jobs/{job_id}", name: "jobs_delete" },
  { method: "POST", path: "/api/jobs/{job_id}/pause", name: "jobs_pause" },
  { method: "POST", path: "/api/jobs/{job_id}/resume", name: "jobs_resume" },
  { method: "POST", path: "/api/jobs/{job_id}/run", name: "jobs_run" },
  { method: "POST", path: "/api/cron/fire", name: "cron_fire" },
  { method: "POST", path: "/v1/runs", name: "runs_create" },
  { method: "GET", path: "/v1/runs/{run_id}", name: "runs_get" },
  { method: "GET", path: "/v1/runs/{run_id}/events", name: "runs_events" },
  { method: "POST", path: "/v1/runs/{run_id}/approval", name: "runs_approval" },
  { method: "POST", path: "/v1/runs/{run_id}/clarify", name: "runs_clarify" },
  { method: "POST", path: "/v1/runs/{run_id}/steer", name: "runs_steer" },
  { method: "POST", path: "/v1/runs/{run_id}/resolve-unknown", name: "runs_resolve_unknown" },
  { method: "POST", path: "/v1/runs/{run_id}/stop", name: "runs_stop" },
  { method: "POST", path: "/v1/room-members/invitations", name: "room_invitations" },
  { method: "GET", path: "/v1/room-members/capabilities", name: "room_capabilities" },
  { method: "POST", path: "/v1/room-members/grants/refresh", name: "room_grant_refresh" },
  { method: "POST", path: "/v1/room-members/grants/revoke", name: "room_grant_revoke" },
  { method: "POST", path: "/v1/room-members/runs/close", name: "room_runs_close" },
] as const

export const HERMES_API_CAPABILITY_ORDER = [
  "chat_completions",
  "responses",
  "runs",
  "sessions",
  "jobs",
  "memory_sessions",
  "room_grants",
  "platform_events",
  "sse_streaming",
] as const

// ---------------------------------------------------------------------------
// Deps + state
// ---------------------------------------------------------------------------

export interface HermesApiTurnInput {
  prompt: string
  sessionId?: string
  runId?: string
  model?: string
  mediaParts?: readonly unknown[]
  memoryContext?: string
  signal: AbortSignal
}

export interface HermesApiTurnOutput {
  text: string
  failed?: boolean
  error?: string
}

export type HermesApiTurnRunner = (input: HermesApiTurnInput) => Promise<HermesApiTurnOutput>

export type HermesApiRecall = (request: MemorySessionRecallRequest) => Promise<SearchHit[]> | SearchHit[]

export interface HermesApiSessionRecord {
  id: string
  title?: string
  model?: string
  memoryPins: string[]
  messages: Array<Record<string, unknown>>
  createdAtMs: number
}

export interface HermesApiSessionStore {
  list(): HermesApiSessionRecord[]
  get(id: string): HermesApiSessionRecord | null
  create(input: { title?: string }): HermesApiSessionRecord
  patch(id: string, patch: Partial<Pick<HermesApiSessionRecord, "title" | "model">>): HermesApiSessionRecord | null
  delete(id: string): boolean
  appendMessage(id: string, message: Record<string, unknown>): boolean
  fork(id: string): HermesApiSessionRecord | null
}

export class InMemoryHermesApiSessionStore implements HermesApiSessionStore {
  private readonly rows = new Map<string, HermesApiSessionRecord>()
  private readonly nowFn: () => number
  private readonly idGen: () => string
  constructor(deps: { nowMs?: () => number; idGen?: () => string } = {}) {
    this.nowFn = deps.nowMs ?? (() => Date.now())
    this.idGen = deps.idGen ?? (() => `ses_${randomBytes(8).toString("hex")}`)
  }
  list(): HermesApiSessionRecord[] {
    return [...this.rows.values()]
  }
  get(id: string): HermesApiSessionRecord | null {
    return this.rows.get(id) ?? null
  }
  create(input: { title?: string }): HermesApiSessionRecord {
    const row: HermesApiSessionRecord = { id: this.idGen(), title: input.title, memoryPins: [], messages: [], createdAtMs: this.nowFn() }
    this.rows.set(row.id, row)
    return row
  }
  patch(id: string, patch: Partial<Pick<HermesApiSessionRecord, "title" | "model">>): HermesApiSessionRecord | null {
    const row = this.rows.get(id)
    if (row === undefined) return null
    if (patch.title !== undefined) row.title = patch.title
    if (patch.model !== undefined) row.model = patch.model
    return row
  }
  delete(id: string): boolean {
    return this.rows.delete(id)
  }
  appendMessage(id: string, message: Record<string, unknown>): boolean {
    const row = this.rows.get(id)
    if (row === undefined) return false
    row.messages.push(message)
    return true
  }
  fork(id: string): HermesApiSessionRecord | null {
    const source = this.rows.get(id)
    if (source === undefined) return null
    const row: HermesApiSessionRecord = {
      id: this.idGen(),
      title: source.title,
      model: source.model,
      memoryPins: [...source.memoryPins],
      messages: source.messages.map((m) => ({ ...m })),
      createdAtMs: this.nowFn(),
    }
    this.rows.set(row.id, row)
    return row
  }
}

export type HermesApiRunStatus = "running" | "completed" | "failed" | "cancelled" | "interrupted"

export interface HermesApiRunRecord {
  runId: string
  scope: string
  status: HermesApiRunStatus
  output: string | null
  error: string | null
  events: Array<{ type: string; atMs: number; data?: unknown }>
  idempotencyKey: string | null
  fingerprint: string | null
  sessionId?: string
  createdAtMs: number
}

export interface HermesApiServerState {
  runs: Map<string, HermesApiRunRecord>
  responses: Map<string, Record<string, unknown>>
  inFlight: number
}

export function createHermesApiServerState(): HermesApiServerState {
  return { runs: new Map(), responses: new Map(), inFlight: 0 }
}

export interface HermesApiModelRoute {
  model: string
  provider?: string
}

export interface HermesApiCronJobsDoor {
  handle(routeName: string, params: Record<string, string>, body: Record<string, unknown>): Promise<{ status: number; body: unknown }> | { status: number; body: unknown }
}

export interface HermesApiRoomGrantsDoor {
  handle(routeName: string, body: Record<string, unknown>): Promise<{ status: number; body: unknown }> | { status: number; body: unknown }
}

export interface HermesApiServerDeps {
  state?: HermesApiServerState
  runTurn?: HermesApiTurnRunner
  recallMemory?: HermesApiRecall
  sessions?: HermesApiSessionStore
  cronJobs?: HermesApiCronJobsDoor
  roomGrants?: HermesApiRoomGrantsDoor
  cronFire?: (input: { token: unknown; body: Record<string, unknown> }) => Promise<{ status: number; body: unknown }> | { status: number; body: unknown }
  /** Injected Bearer validator; the daemon module owns the token gate. Absent admits (loopback harness). */
  validateBearer?: (authorizationHeader: string | undefined) => boolean
  profileName?: string
  models?: readonly string[]
  modelRoutes?: Record<string, HermesApiModelRoute>
  globalModel?: string
  skills?: readonly string[]
  toolsets?: readonly string[]
  healthInfo?: () => Record<string, unknown>
  maxConcurrentRuns?: number
  nowMs?: () => number
  idGen?: (prefix: string) => string
}

export interface HermesApiRequest {
  method: string
  path: string
  query?: Record<string, string>
  body?: Record<string, unknown>
  headers?: Record<string, string>
}

export interface HermesApiResponse {
  status: number
  body: unknown
}

// ---------------------------------------------------------------------------
// Helpers: canonical fingerprint (A03), model routing (A09), matching
// ---------------------------------------------------------------------------

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null"
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  const rec = value as Record<string, unknown>
  return `{${Object.keys(rec).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`).join(",")}}`
}

export function hermesApiFingerprint(body: Record<string, unknown>): string {
  const copy: Record<string, unknown> = { ...body }
  delete copy["run_id"]
  delete copy["idempotency_key"]
  delete copy["idempotencyKey"]
  return createHash("sha256").update(canonicalJson(copy)).digest("hex")
}

export type ModelRouteResolution =
  | { ok: true; model: string; via: "alias" | "request" | "session_lock" | "global" }
  | { ok: false; code: string; error: string }

/** Precedence: alias > per-request > session lock > global; alias provider conflict refuses 400 (A09). */
export function resolveHermesApiModelRoute(input: {
  requested?: string
  provider?: string
  sessionLock?: string
  routes?: Record<string, HermesApiModelRoute>
  globalModel?: string
}): ModelRouteResolution {
  const routes = input.routes ?? {}
  if (input.requested !== undefined && routes[input.requested] !== undefined) {
    const alias = routes[input.requested]!
    if (input.provider !== undefined && alias.provider !== undefined && input.provider !== alias.provider) {
      return { ok: false, code: "model_route_provider_conflict", error: `model_route_provider_conflict: request provider '${input.provider}' conflicts with alias provider '${alias.provider}'` }
    }
    return { ok: true, model: alias.model, via: "alias" }
  }
  if (input.requested !== undefined && input.requested !== "") return { ok: true, model: input.requested, via: "request" }
  if (input.sessionLock !== undefined && input.sessionLock !== "") return { ok: true, model: input.sessionLock, via: "session_lock" }
  if (input.globalModel !== undefined && input.globalModel !== "") return { ok: true, model: input.globalModel, via: "global" }
  return { ok: false, code: "model_unresolved", error: "model_unresolved: no alias, request, session-lock, or global model resolved" }
}

function matchRoute(method: string, path: string): { def: HermesApiRouteDef; params: Record<string, string> } | null {
  for (const def of HERMES_API_SERVER_ROUTES) {
    if (def.method !== method) continue
    const patternParts = def.path.split("/").filter((p) => p !== "")
    const pathParts = path.split("/").filter((p) => p !== "")
    if (patternParts.length !== pathParts.length) continue
    const params: Record<string, string> = {}
    let matched = true
    for (let i = 0; i < patternParts.length; i += 1) {
      const part = patternParts[i]!
      if (part.startsWith("{") && part.endsWith("}")) {
        params[part.slice(1, -1)] = decodeURIComponent(pathParts[i]!)
      } else if (part !== pathParts[i]) {
        matched = false
        break
      }
    }
    if (matched) return { def, params }
  }
  return null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function err(status: number, code: string, error: string, extra: Record<string, unknown> = {}): HermesApiResponse {
  return { status, body: { error: { code, message: error }, code, ...extra } }
}

function missingDep(depName: string): HermesApiResponse {
  return err(503, "hermes_api_dep_missing", `hermes_api_dep_missing: route requires injected dep '${depName}'; none was provided`, { missingDep: depName })
}

function promptFromInput(body: Record<string, unknown>): string {
  if (typeof body["input"] === "string") return body["input"] as string
  if (Array.isArray(body["messages"])) {
    const messages = body["messages"] as unknown[]
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i]
      if (isRecord(message) && message["role"] === "user") {
        const content = message["content"]
        if (typeof content === "string") return content
        if (Array.isArray(content)) {
          return content
            .filter((p) => isRecord(p) && p["type"] === "text")
            .map((p) => String((p as Record<string, unknown>)["text"] ?? ""))
            .join("\n")
        }
      }
    }
  }
  if (typeof body["prompt"] === "string") return body["prompt"] as string
  return ""
}

function mediaPartsFromInput(body: Record<string, unknown>): unknown[] {
  const parts: unknown[] = []
  const collect = (content: unknown): void => {
    if (!Array.isArray(content)) return
    for (const part of content) {
      if (isRecord(part) && (part["type"] === "image_url" || part["type"] === "input_audio" || part["type"] === "image" || part["type"] === "audio")) {
        parts.push(part)
      }
    }
  }
  collect(body["content"])
  if (Array.isArray(body["messages"])) {
    for (const message of body["messages"] as unknown[]) {
      if (isRecord(message)) collect(message["content"])
    }
  }
  return parts
}

async function recallContext(deps: HermesApiServerDeps, prompt: string, sessionId?: string): Promise<{ text: string; hits: number }> {
  if (deps.recallMemory === undefined || prompt === "") return { text: "", hits: 0 }
  const hits = await deps.recallMemory({ query: prompt, sessionId, limit: 5 })
  const text = hits.map((h) => h.snippet ?? "").filter((s) => s !== "").join("\n")
  return { text, hits: hits.length }
}

// ---------------------------------------------------------------------------
// Dispatcher
// ---------------------------------------------------------------------------

const PUBLIC_ROUTES: ReadonlySet<string> = new Set(["health", "health_v1"])

export async function handleHermesApiRequest(request: HermesApiRequest, deps: HermesApiServerDeps = {}): Promise<HermesApiResponse> {
  const method = request.method.toUpperCase()
  const path = request.path.length > 1 && request.path.endsWith("/") ? request.path.slice(0, -1) : request.path
  const body = request.body ?? {}
  const matched = matchRoute(method, path)
  if (matched === null) return err(404, "route_not_found", `route_not_found: no api_server route for ${method} ${path}`)
  const { def, params } = matched

  if (!PUBLIC_ROUTES.has(def.name) && deps.validateBearer !== undefined) {
    if (!deps.validateBearer(request.headers?.["authorization"])) {
      return err(401, "unauthorized", "unauthorized: a valid Bearer key is required")
    }
  }

  const nowFn = deps.nowMs ?? (() => Date.now())
  const idGen = deps.idGen ?? ((prefix: string) => `${prefix}${randomBytes(10).toString("hex")}`)
  const state = deps.state ?? createHermesApiServerState()
  const profileName = deps.profileName ?? "default"
  const sessions = deps.sessions ?? new InMemoryHermesApiSessionStore({ nowMs: nowFn })

  const runTurnOrRefuse = async (input: HermesApiTurnInput): Promise<HermesApiTurnOutput | HermesApiResponse> => {
    if (deps.runTurn === undefined) return missingDep("runTurn")
    const cap = deps.maxConcurrentRuns ?? 16
    if (state.inFlight >= cap) return err(429, "admission_cap_exceeded", `admission_cap_exceeded: ${cap} agent turns already in flight`)
    state.inFlight += 1
    try {
      return await deps.runTurn(input)
    } finally {
      state.inFlight -= 1
    }
  }

  switch (def.name) {
    case "health":
    case "health_v1":
      return { status: 200, body: { status: "ok", profile: profileName } }
    case "health_detailed": {
      const extra = deps.healthInfo !== undefined ? deps.healthInfo() : {}
      return { status: 200, body: { status: "ok", profile: profileName, ...extra } }
    }
    case "models": {
      const models = deps.models !== undefined ? [...deps.models] : [profileName]
      const aliases = Object.keys(deps.modelRoutes ?? {})
      return { status: 200, body: { object: "list", data: [...models, ...aliases].map((id) => ({ id, object: "model" })) } }
    }
    case "model_options": {
      return { status: 200, body: { models: deps.models !== undefined ? [...deps.models] : [profileName], routes: deps.modelRoutes ?? {} } }
    }
    case "capabilities": {
      return {
        status: 200,
        body: {
          profile: profileName,
          auth: { required: deps.validateBearer !== undefined },
          features: [...HERMES_API_CAPABILITY_ORDER],
        },
      }
    }
    case "skills":
      return { status: 200, body: { skills: deps.skills !== undefined ? [...deps.skills] : [] } }
    case "toolsets":
      return { status: 200, body: { toolsets: deps.toolsets !== undefined ? [...deps.toolsets] : [] } }

    case "session_list":
      return { status: 200, body: { sessions: sessions.list().map((s) => ({ id: s.id, title: s.title ?? null, model: s.model ?? null })) } }
    case "session_create": {
      const row = sessions.create({ title: typeof body["title"] === "string" ? (body["title"] as string) : undefined })
      return { status: 201, body: { id: row.id, title: row.title ?? null } }
    }
    case "session_get": {
      const row = sessions.get(params["session_id"]!)
      if (row === null) return err(404, "session_not_found", `session_not_found: '${params["session_id"]}'`)
      return { status: 200, body: { id: row.id, title: row.title ?? null, model: row.model ?? null, memory_pins: row.memoryPins } }
    }
    case "session_patch": {
      const row = sessions.patch(params["session_id"]!, {
        title: typeof body["title"] === "string" ? (body["title"] as string) : undefined,
        model: typeof body["model"] === "string" ? (body["model"] as string) : undefined,
      })
      if (row === null) return err(404, "session_not_found", `session_not_found: '${params["session_id"]}'`)
      return { status: 200, body: { id: row.id, title: row.title ?? null, model: row.model ?? null } }
    }
    case "session_delete": {
      if (!sessions.delete(params["session_id"]!)) return err(404, "session_not_found", `session_not_found: '${params["session_id"]}'`)
      return { status: 200, body: { deleted: true, id: params["session_id"] } }
    }
    case "session_messages": {
      const row = sessions.get(params["session_id"]!)
      if (row === null) return err(404, "session_not_found", `session_not_found: '${params["session_id"]}'`)
      return { status: 200, body: { session_id: row.id, messages: row.messages } }
    }
    case "session_message": {
      const row = sessions.get(params["session_id"]!)
      if (row === null) return err(404, "session_not_found", `session_not_found: '${params["session_id"]}'`)
      const messageId = params["message_id"]!
      const message = row.messages.find((m) => String(m["id"] ?? m["message_id"] ?? "") === messageId)
      if (message === undefined) return err(404, "message_not_found", `message_not_found: '${messageId}'`)
      return { status: 200, body: message }
    }
    case "session_fork": {
      const row = sessions.fork(params["session_id"]!)
      if (row === null) return err(404, "session_not_found", `session_not_found: '${params["session_id"]}'`)
      return { status: 201, body: { id: row.id, forked_from: params["session_id"] } }
    }
    case "session_model_lock": {
      const model = typeof body["model"] === "string" ? (body["model"] as string) : ""
      if (model === "") return err(400, "missing_argument", "missing_argument: session model lock requires a model")
      const row = sessions.patch(params["session_id"]!, { model })
      if (row === null) return err(404, "session_not_found", `session_not_found: '${params["session_id"]}'`)
      return { status: 200, body: { id: row.id, model: row.model } }
    }
    case "session_chat":
    case "session_chat_stream": {
      const row = sessions.get(params["session_id"]!)
      if (row === null) return err(404, "session_not_found", `session_not_found: '${params["session_id"]}'`)
      const prompt = promptFromInput(body)
      if (prompt === "") return err(400, "missing_argument", "missing_argument: chat requires a prompt or user message")
      const resolution = resolveHermesApiModelRoute({
        requested: typeof body["model"] === "string" ? (body["model"] as string) : undefined,
        provider: typeof body["provider"] === "string" ? (body["provider"] as string) : undefined,
        sessionLock: row.model,
        routes: deps.modelRoutes,
        globalModel: deps.globalModel,
      })
      if (!resolution.ok) return err(400, resolution.code, resolution.error)
      const recalled = await recallContext(deps, prompt, row.id)
      const output = await runTurnOrRefuse({
        prompt,
        sessionId: row.id,
        model: resolution.model,
        mediaParts: mediaPartsFromInput(body),
        memoryContext: recalled.text,
        signal: new AbortController().signal,
      })
      if ("status" in output) return output
      sessions.appendMessage(row.id, { role: "user", content: prompt })
      sessions.appendMessage(row.id, { role: "assistant", content: output.text })
      const payload = { session_id: row.id, model: resolution.model, role: "assistant", content: output.text, memory_hits: recalled.hits }
      if (def.name === "session_chat_stream") {
        return { status: 200, body: { stream: true, events: [{ type: "message", data: payload }, { type: "done" }] } }
      }
      return { status: 200, body: payload }
    }

    case "chat_completions": {
      const prompt = promptFromInput(body)
      if (prompt === "") return err(400, "missing_argument", "missing_argument: chat completions requires a user message")
      const resolution = resolveHermesApiModelRoute({
        requested: typeof body["model"] === "string" ? (body["model"] as string) : undefined,
        provider: typeof body["provider"] === "string" ? (body["provider"] as string) : undefined,
        routes: deps.modelRoutes,
        globalModel: deps.globalModel,
      })
      if (!resolution.ok) return err(400, resolution.code, resolution.error)
      const sessionId = typeof body["session_id"] === "string" ? (body["session_id"] as string) : undefined
      const recalled = await recallContext(deps, prompt, sessionId)
      const output = await runTurnOrRefuse({
        prompt,
        sessionId,
        model: resolution.model,
        mediaParts: mediaPartsFromInput(body),
        memoryContext: recalled.text,
        signal: new AbortController().signal,
      })
      if ("status" in output) return output
      return {
        status: 200,
        body: {
          id: idGen("chatcmpl-"),
          object: "chat.completion",
          model: resolution.model,
          choices: [{ index: 0, message: { role: "assistant", content: output.text }, finish_reason: "stop" }],
        },
      }
    }
    case "responses_create": {
      const prompt = promptFromInput(body)
      if (prompt === "") return err(400, "missing_argument", "missing_argument: responses requires input")
      const output = await runTurnOrRefuse({ prompt, signal: new AbortController().signal })
      if ("status" in output) return output
      const id = idGen("resp_")
      const record = { id, object: "response", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: output.text }] }] }
      state.responses.set(id, record)
      return { status: 201, body: record }
    }
    case "responses_get": {
      const record = state.responses.get(params["response_id"]!)
      if (record === undefined) return err(404, "response_not_found", `response_not_found: '${params["response_id"]}'`)
      return { status: 200, body: record }
    }
    case "responses_delete": {
      if (!state.responses.delete(params["response_id"]!)) return err(404, "response_not_found", `response_not_found: '${params["response_id"]}'`)
      return { status: 200, body: { deleted: true, id: params["response_id"] } }
    }

    case "platform_events": {
      const platform = params["platform"]!
      if (!(GATEWAY_PLATFORM_IDS as readonly string[]).includes(platform)) {
        return err(404, "not_found", `not_found: unknown platform '${platform}'`)
      }
      const producerProfile = request.headers?.["x-hermes-profile"]
      if (producerProfile !== undefined && producerProfile !== profileName) {
        return err(404, "profile_mismatch", `profile_mismatch: producer scope '${producerProfile}' does not own this gateway`)
      }
      return { status: 202, body: { accepted: true, receipt_id: idGen("rcpt_"), platform } }
    }

    case "jobs_list":
    case "jobs_create":
    case "jobs_get":
    case "jobs_patch":
    case "jobs_delete":
    case "jobs_pause":
    case "jobs_resume":
    case "jobs_run": {
      if (deps.cronJobs === undefined) return missingDep("cronJobs")
      return deps.cronJobs.handle(def.name, params, body)
    }
    case "cron_fire": {
      if (deps.cronFire === undefined) return missingDep("cronFire")
      return deps.cronFire({ token: request.headers?.["authorization"], body })
    }

    case "runs_create": {
      const prompt = promptFromInput(body)
      if (prompt === "") return err(400, "missing_argument", "missing_argument: run creation requires input")
      const headerKey = request.headers?.["x-idempotency-key"]
      const clientKey =
        (typeof body["run_id"] === "string" ? (body["run_id"] as string) : undefined) ??
        (typeof body["idempotency_key"] === "string" ? (body["idempotency_key"] as string) : undefined) ??
        headerKey
      const scope = profileName
      const fingerprint = clientKey !== undefined ? hermesApiFingerprint(body) : null
      if (clientKey !== undefined) {
        for (const existing of state.runs.values()) {
          if (existing.scope === scope && existing.idempotencyKey === clientKey) {
            if (existing.fingerprint === fingerprint) {
              return { status: 200, body: { run_id: existing.runId, status: existing.status, replayed: true } }
            }
            return err(409, "idempotency_key_conflict", `idempotency_key_conflict: run_id '${clientKey}' was already used with a different request body`)
          }
        }
      }
      const runId = clientKey ?? idGen("run_")
      const recalled = await recallContext(deps, prompt, typeof body["session_id"] === "string" ? (body["session_id"] as string) : undefined)
      const output = await runTurnOrRefuse({ prompt, runId, memoryContext: recalled.text, signal: new AbortController().signal })
      if ("status" in output) return output
      const atMs = nowFn()
      const record: HermesApiRunRecord = {
        runId,
        scope,
        status: output.failed === true ? "failed" : "completed",
        output: output.text,
        error: output.error ?? null,
        events: [
          { type: "run.created", atMs },
          { type: "run.started", atMs },
          { type: output.failed === true ? "run.failed" : "run.completed", atMs },
        ],
        idempotencyKey: clientKey ?? null,
        fingerprint,
        sessionId: typeof body["session_id"] === "string" ? (body["session_id"] as string) : undefined,
        createdAtMs: atMs,
      }
      state.runs.set(runId, record)
      return { status: 201, body: { run_id: runId, status: record.status } }
    }
    case "runs_get": {
      const record = state.runs.get(params["run_id"]!)
      if (record === undefined) return err(404, "run_not_found", `run_not_found: '${params["run_id"]}'`)
      return { status: 200, body: { run_id: record.runId, status: record.status, output: record.output, error: record.error } }
    }
    case "runs_events": {
      const record = state.runs.get(params["run_id"]!)
      if (record === undefined) return err(404, "run_not_found", `run_not_found: '${params["run_id"]}'`)
      return { status: 200, body: { run_id: record.runId, events: record.events } }
    }
    case "runs_approval":
    case "runs_clarify":
    case "runs_steer":
    case "runs_resolve_unknown":
    case "runs_stop": {
      const record = state.runs.get(params["run_id"]!)
      if (record === undefined) return err(404, "run_not_found", `run_not_found: '${params["run_id"]}'`)
      if (def.name === "runs_stop") {
        if (record.status === "running") record.status = "cancelled"
        record.events.push({ type: "run.stopped", atMs: nowFn(), data: body })
        return { status: 200, body: { run_id: record.runId, status: record.status } }
      }
      if (def.name === "runs_resolve_unknown") {
        record.events.push({ type: "run.unknown_resolved", atMs: nowFn(), data: body })
        return { status: 200, body: { run_id: record.runId, status: record.status, resolved: true } }
      }
      record.events.push({ type: `run.${def.name.replace("runs_", "")}`, atMs: nowFn(), data: body })
      return { status: 200, body: { run_id: record.runId, status: record.status, accepted: true } }
    }

    case "room_invitations":
    case "room_capabilities":
    case "room_grant_refresh":
    case "room_grant_revoke":
    case "room_runs_close": {
      if (deps.roomGrants === undefined) return missingDep("roomGrants")
      return deps.roomGrants.handle(def.name, body)
    }
    default:
      return err(404, "route_not_found", `route_not_found: unhandled route '${def.name}'`)
  }
}

// ---------------------------------------------------------------------------
// MicroFeature
// ---------------------------------------------------------------------------

export interface HermesApiServerService {
  routes: readonly HermesApiRouteDef[]
  capabilities: readonly string[]
  handle: typeof handleHermesApiRequest
  createState: typeof createHermesApiServerState
  sessions: InMemoryHermesApiSessionStore
}

export function createHermesApiServerFeature(deps: HermesApiServerDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-api-server",
    apiVersion: 1,
    provides: ["hermes-api-server"],
    configSchema: { parse: (input: unknown) => (isRecord(input) ? input : {}) },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const service: HermesApiServerService = {
        routes: HERMES_API_SERVER_ROUTES,
        capabilities: HERMES_API_CAPABILITY_ORDER,
        handle: handleHermesApiRequest,
        createState: createHermesApiServerState,
        sessions: new InMemoryHermesApiSessionStore(),
      }
      ctx.services.set("hermes-api-server", service)
      ctx.log("hermes-api-server ready", { routes: HERMES_API_SERVER_ROUTES.length })
      void deps
      void ctx
      return {}
    },
  })
}
