// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` hermes_cli/auth_zai_kimi.py (Z.AI
// endpoint auto-detection: four endpoints probed coding-first, 1113
// insufficient-balance is not transient, 300s in-process negative cache
// keyed by key hash, per-key probe single-flight) and
// hermes_cli/azure_detect.py (Azure Foundry detection: /models OpenAI
// probe with api-version fallbacks, Anthropic-by-path and live probe,
// Entra Bearer-only vs api-key both headers, body caps, never throws).
// No Hermes code copied. Pure with an injected fetcher: no global fetch
// runs at import or construction, and credentials travel only in the
// Authorization header of the injected call, never in URLs or results.

import { createHash } from "node:crypto"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"

export interface HermesProbeResponse {
  status: number
  /** Parsed JSON body when the endpoint answered JSON, else null. */
  body?: unknown
  /** Raw text body (used for the capped error-body checks), when available. */
  text?: string
}

export interface HermesProbeRequest {
  url: string
  method: "GET" | "POST"
  headers: Record<string, string>
  body?: string
}

export type HermesProbeFetcher = (req: HermesProbeRequest) => Promise<HermesProbeResponse>

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function keyHashOf(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 16)
}

// ---------------------------------------------------------------------------
// Z.AI endpoint detection (hermes_cli/auth_zai_kimi.py)
// ---------------------------------------------------------------------------

export const ZAI_PROBE_ORDER = "coding-first" as const
export const ZAI_PROBE_FAILURE_TTL_SECONDS = 300

export const ZAI_CODING_PROBE_MODELS = ["glm-5.3", "glm-5.3-flash", "glm-5.2", "glm-5.1", "glm-5v-turbo", "glm-4.7"] as const

export interface ZaiEndpointDef {
  id: string
  baseUrl: string
  probeModels: readonly string[]
  label: string
}

export const ZAI_ENDPOINTS: readonly ZaiEndpointDef[] = [
  { id: "coding-global", baseUrl: "https://api.z.ai/api/coding/paas/v4", probeModels: ZAI_CODING_PROBE_MODELS, label: "Global (Coding Plan)" },
  { id: "coding-cn", baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4", probeModels: ZAI_CODING_PROBE_MODELS, label: "China (Coding Plan)" },
  { id: "global", baseUrl: "https://api.z.ai/api/paas/v4", probeModels: ["glm-5"], label: "Global" },
  { id: "cn", baseUrl: "https://open.bigmodel.cn/api/paas/v4", probeModels: ["glm-5"], label: "China" },
]

export interface ZaiDetection {
  id: string
  baseUrl: string
  model: string
  label: string
  /** Set when a higher-priority probe ended without a verdict (throttled/down). */
  provisional?: boolean
}

function zaiErrorCode(resp: HermesProbeResponse): string {
  if (!isRecord(resp.body)) return ""
  const error = resp.body["error"]
  if (!isRecord(error)) return ""
  const code = error["code"]
  return code === undefined || code === null ? "" : String(code)
}

/** A throttle or server error says nothing about entitlement; a 1113 429 does (that plan is not on the key). */
export function zaiProbeIsTransient(resp: HermesProbeResponse): boolean {
  if (resp.status >= 500 || resp.status === 408) return true
  return resp.status === 429 && zaiErrorCode(resp) !== "1113"
}

/** Probe one Z.AI endpoint, trying its candidate models in order. Returns (winner, transient). */
export async function probeSingleZaiEndpoint(
  fetcher: HermesProbeFetcher,
  apiKey: string,
  endpoint: ZaiEndpointDef,
): Promise<{ winner: ZaiDetection | null; transient: boolean }> {
  let transient = false
  for (const model of endpoint.probeModels) {
    try {
      const resp = await fetcher({
        url: `${endpoint.baseUrl}/chat/completions`,
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model, stream: false, max_tokens: 1, messages: [{ role: "user", content: "ping" }] }),
      })
      if (resp.status === 200) {
        return { winner: { id: endpoint.id, baseUrl: endpoint.baseUrl, model, label: endpoint.label }, transient: false }
      }
      transient = transient || zaiProbeIsTransient(resp)
    } catch {
      transient = true
    }
  }
  return { winner: null, transient }
}

/**
 * Probe all four endpoints (concurrently) and return the first winner
 * in priority order. A winner reached past a transient higher-priority
 * probe is provisional (wallet-billed until a re-probe).
 */
export async function detectZaiEndpoint(fetcher: HermesProbeFetcher, apiKey: string): Promise<ZaiDetection | null> {
  const results = await Promise.all(
    ZAI_ENDPOINTS.map(async (endpoint) => {
      try {
        return await probeSingleZaiEndpoint(fetcher, apiKey, endpoint)
      } catch {
        return { winner: null, transient: true }
      }
    }),
  )
  let provisional = false
  for (const result of results) {
    if (result.winner !== null) {
      return provisional ? { ...result.winner, provisional: true } : result.winner
    }
    provisional = provisional || result.transient
  }
  return null
}

export interface ZaiDetectorState {
  /** keyHash -> detected base URL persisted by the caller (success only). */
  persisted: Map<string, string>
  /** keyHash -> epoch ms until which a failed probe is negatively cached. */
  failedUntilMs: Map<string, number>
  /** keyHash -> base URL detected this process but not persisted. */
  unpersisted: Map<string, string>
  /** flight key -> in-flight detection promise (single-flight per key). */
  inflight: Map<string, Promise<string>>
  nowMs: () => number
}

export function createZaiDetectorState(nowMs: () => number = Date.now): ZaiDetectorState {
  return { persisted: new Map(), failedUntilMs: new Map(), unpersisted: new Map(), inflight: new Map(), nowMs }
}

/**
 * Cached-or-detect: returns the persisted/unpersisted endpoint, else the
 * fallback while a fresh failure is negatively cached (300s), else runs
 * the probe single-flight per key hash and records the outcome. Success
 * is handed to the injected persister; the key itself is never stored.
 */
export async function detectCachedZaiBaseUrl(
  fetcher: HermesProbeFetcher,
  apiKey: string,
  deps: {
    state: ZaiDetectorState
    fallbackUrl: string
    flightScope?: string
    persist?: (detected: ZaiDetection & { keyHash: string; probeOrder: typeof ZAI_PROBE_ORDER }) => void
  },
): Promise<string> {
  const state = deps.state
  const keyHash = keyHashOf(apiKey)
  const cached = state.persisted.get(keyHash) ?? state.unpersisted.get(keyHash)
  if (cached !== undefined) return cached
  const failedUntil = state.failedUntilMs.get(keyHash)
  if (failedUntil !== undefined && failedUntil > state.nowMs()) return deps.fallbackUrl

  const flight = `${deps.flightScope ?? ""}\0${keyHash}`
  const existing = state.inflight.get(flight)
  if (existing !== undefined) return existing

  const run = (async (): Promise<string> => {
    const detected = await detectZaiEndpoint(fetcher, apiKey)
    if (detected === null) {
      state.failedUntilMs.set(keyHash, state.nowMs() + ZAI_PROBE_FAILURE_TTL_SECONDS * 1000)
      return deps.fallbackUrl
    }
    state.failedUntilMs.delete(keyHash)
    if (deps.persist !== undefined) {
      try {
        deps.persist({ ...detected, keyHash, probeOrder: ZAI_PROBE_ORDER })
        state.persisted.set(keyHash, detected.baseUrl)
      } catch {
        state.unpersisted.set(keyHash, detected.baseUrl)
      }
    } else {
      state.unpersisted.set(keyHash, detected.baseUrl)
    }
    return detected.baseUrl
  })()
  state.inflight.set(flight, run)
  try {
    return await run
  } finally {
    state.inflight.delete(flight)
  }
}

// ---------------------------------------------------------------------------
// Azure Foundry detection (hermes_cli/azure_detect.py)
// ---------------------------------------------------------------------------

export const AZURE_OPENAI_PROBE_API_VERSIONS = ["2025-04-01-preview", "2024-10-21"] as const
export const AZURE_ANTHROPIC_API_VERSION = "2025-04-15" as const
export const AZURE_DETECT_JSON_BODY_MAX_BYTES = 1024 * 1024
export const AZURE_DETECT_ERROR_BODY_MAX_BYTES = 64 * 1024
export const AZURE_DETECT_USER_AGENT = "hermes-agent/azure-detect" as const

export type AzureApiMode = "chat_completions" | "anthropic_messages"

export interface AzureDetectionResult {
  apiMode: AzureApiMode | undefined
  models: string[]
  hostname: string
  reason: string
  modelsProbeOk: boolean
  isAnthropic: boolean
}

export type AzureCredentialMode = "entra_id" | "api_key"

export interface AzureCredentialInput {
  /** Static API key string (sends both api-key and Bearer), when no token provider is given. */
  apiKey?: string
  /** Entra token provider (Bearer ONLY, never the api-key slot), wins over apiKey. */
  tokenProvider?: () => string | null | undefined
  /** A callable in the apiKey slot is also treated as an Entra provider (Hermes parity). */
}

function resolveAzureCredential(input: AzureCredentialInput): { token: string | null; mode: AzureCredentialMode } {
  const provider = input.tokenProvider
  if (typeof provider === "function") {
    try {
      const token = provider()
      return { token: token ? String(token) : null, mode: "entra_id" }
    } catch {
      return { token: null, mode: "entra_id" }
    }
  }
  if (typeof input.apiKey === "string" && input.apiKey !== "") {
    return { token: input.apiKey, mode: "api_key" }
  }
  return { token: null, mode: "api_key" }
}

/** Auth headers for an Azure probe: Entra sends Bearer only; api-key sends both; always the detect UA. */
export function azureDetectHeaders(input: AzureCredentialInput): Record<string, string> {
  const { token, mode } = resolveAzureCredential(input)
  const headers: Record<string, string> = { "User-Agent": AZURE_DETECT_USER_AGENT }
  if (token !== null) {
    if (mode !== "entra_id") headers["api-key"] = token
    headers["Authorization"] = `Bearer ${token}`
  }
  return headers
}

function hostnameOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).hostname.toLowerCase()
  } catch {
    return ""
  }
}

function stripTrailingV1(url: string): string {
  return url.replace(/\/+$/, "").replace(/\/v1$/, "")
}

/** True when the path ends in /anthropic or contains an /anthropic/ segment. */
export function azureLooksLikeAnthropicPath(baseUrl: string): boolean {
  try {
    const path = `${new URL(baseUrl).pathname.toLowerCase()}/`
    return path.endsWith("/anthropic/") || path.includes("/anthropic/")
  } catch {
    return false
  }
}

function extractModelIds(payload: unknown): string[] {
  if (!isRecord(payload)) return []
  const data = payload["data"]
  if (!Array.isArray(data)) return []
  const ids: string[] = []
  for (const item of data) {
    if (!isRecord(item)) continue
    const mid = item["id"] ?? item["model"] ?? item["name"]
    if (typeof mid === "string" && mid !== "") ids.push(mid)
  }
  return ids
}

/** Cap a text body at `limit` bytes (UTF-8); over-cap bodies read as empty, never thrown. */
function capBodyBytes(text: string | undefined, limit: number): string {
  if (text === undefined) return ""
  if (new TextEncoder().encode(text).length <= limit) return text
  return ""
}

/** Probe /models for an OpenAI-shaped response: no api-version first, then the fallbacks. */
async function probeAzureOpenAiModels(
  fetcher: HermesProbeFetcher,
  baseUrl: string,
  credential: AzureCredentialInput,
): Promise<{ ok: boolean; models: string[] }> {
  const base = baseUrl.replace(/\/+$/, "")
  const candidates = [`${base}/models`, ...AZURE_OPENAI_PROBE_API_VERSIONS.map((v) => `${base}/models?api-version=${v}`)]
  for (const url of candidates) {
    let resp: HermesProbeResponse
    try {
      resp = await fetcher({ url, method: "GET", headers: azureDetectHeaders(credential) })
    } catch {
      continue
    }
    if (resp.status !== 200) continue
    const bodyText = capBodyBytes(resp.text ?? (resp.body !== undefined ? JSON.stringify(resp.body) : undefined), AZURE_DETECT_JSON_BODY_MAX_BYTES)
    if (bodyText === "" && resp.body === undefined) continue
    const ids = extractModelIds(resp.body)
    if (ids.length > 0) return { ok: true, models: ids }
    if (isRecord(resp.body) && "data" in resp.body) return { ok: true, models: [] }
  }
  return { ok: false, models: [] }
}

/** Zero-token POST to /v1/messages: does the endpoint recognise the Anthropic shape? */
async function probeAzureAnthropicMessages(
  fetcher: HermesProbeFetcher,
  baseUrl: string,
  credential: AzureCredentialInput,
): Promise<boolean> {
  const url = `${stripTrailingV1(baseUrl)}/v1/messages?api-version=${AZURE_ANTHROPIC_API_VERSION}`
  let resp: HermesProbeResponse
  try {
    resp = await fetcher({
      url,
      method: "POST",
      headers: { ...azureDetectHeaders(credential), "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: "probe", max_tokens: 1, messages: [{ role: "user", content: "ping" }] }),
    })
  } catch {
    return false
  }
  if (resp.status < 500 && resp.status >= 400) {
    const lowered = capBodyBytes(resp.text, AZURE_DETECT_ERROR_BODY_MAX_BYTES).toLowerCase()
    if (lowered.includes("anthropic") || (lowered.includes('"type"') && lowered.includes('"error"'))) return true
    return resp.status === 400 && (lowered.includes("messages") || lowered.includes("model"))
  }
  // A sub-400 answer (even a 200, which should never happen for model "probe") speaks Anthropic.
  return resp.status < 500
}

/**
 * Inspect an Azure endpoint and describe its transport + models. Never
 * throws: any fetcher failure degrades to the manual-selection verdict.
 */
export async function detectAzureEndpoint(
  fetcher: HermesProbeFetcher,
  baseUrl: string,
  credential: AzureCredentialInput = {},
): Promise<AzureDetectionResult> {
  const result: AzureDetectionResult = {
    apiMode: undefined,
    models: [],
    hostname: hostnameOf(baseUrl),
    reason: "",
    modelsProbeOk: false,
    isAnthropic: false,
  }
  try {
    if (azureLooksLikeAnthropicPath(baseUrl)) {
      result.isAnthropic = true
      result.apiMode = "anthropic_messages"
      result.reason = "URL path ends in /anthropic: Anthropic Messages API"
      return result
    }
    const openai = await probeAzureOpenAiModels(fetcher, baseUrl, credential)
    if (openai.ok) {
      result.modelsProbeOk = true
      result.models = openai.models
      result.apiMode = "chat_completions"
      result.reason =
        openai.models.length > 0
          ? `GET /models returned ${openai.models.length} model(s): OpenAI-style endpoint`
          : "GET /models returned an OpenAI-shaped empty list: OpenAI-style endpoint"
      return result
    }
    const anthropic = await probeAzureAnthropicMessages(fetcher, baseUrl, credential)
    if (anthropic) {
      result.isAnthropic = true
      result.apiMode = "anthropic_messages"
      result.reason = "Endpoint accepts Anthropic Messages shape"
      return result
    }
  } catch {
    // Detection never throws; fall through to the manual verdict.
  }
  result.reason =
    "Could not probe endpoint (private network, missing model list, or non-standard path): falling back to manual API-mode selection"
  return result
}

export function parseHermesEndpointDetectConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    return input as Record<string, unknown>
  }
  return {}
}

/**
 * hermes-endpoint-detect microlith (services-only, zero tools this wave).
 * Provides `hermes-endpoint-detect`: Z.AI and Azure detection over an
 * injected fetcher dep. No fetch runs at import or construction.
 */
export function createHermesEndpointDetectFeature(): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-endpoint-detect",
    apiVersion: 1,
    provides: ["hermes-endpoint-detect"],
    configSchema: { parse: parseHermesEndpointDetectConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const service = {
        zaiEndpoints: ZAI_ENDPOINTS,
        zaiProbeIsTransient,
        probeSingleZaiEndpoint,
        detectZaiEndpoint,
        createZaiDetectorState,
        detectCachedZaiBaseUrl,
        detectAzureEndpoint,
        azureDetectHeaders,
        azureLooksLikeAnthropicPath,
      }
      ctx.services.set("hermes-endpoint-detect", service)
      ctx.log("hermes-endpoint-detect ready", {})
      return {}
    },
  })
}
