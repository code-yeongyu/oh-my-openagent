// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` agent/browser_provider.py
// (BrowserProvider.create_session/close_session/emergency_cleanup ->
// {session_name, bb_session_id, cdp_url, expires_at, features},
// release_method/release_path one-request release),
// agent/browser_registry.py, plugins/browser/_common.py
// (CloudBrowserProvider POST-create + release),
// plugins/browser/browserbase/provider.py (BROWSERBASE_API_KEY +
// BROWSERBASE_PROJECT_ID, BROWSERBASE_BASE_URL/PROXIES/ADVANCED_STEALTH/
// KEEP_ALIVE/SESSION_TIMEOUT max 21600, 402 paid-feature fallbacks: drop
// keepAlive then proxies),
// plugins/browser/browser_use/provider.py (dual auth: direct
// BROWSER_USE_API_KEY at https://api.browser-use.com/api/v3 first, managed
// Nous tool-gateway second unless browser tool_gateway flips; managed
// create forwards idempotency key, cleared on success/terminal failure),
// plugins/browser/firecrawl/provider.py (/v2/browser only at
// api.firecrawl.dev, FIRECRAWL_BROWSER_TTL default 300, DELETE release,
// explicit-only selection).
// W9 rows H790-H794 (S7-B01..B05 cloud half). Cloud providers only create
// sessions; driving goes over the returned CDP endpoint through the
// injected CDP transport dep. Session resolution precedence helpers (B05)
// live here for the cloud rungs; local rungs belong to the supervisor.

import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import type { HermesHttpFetcher, HermesHttpResponse, HermesSecretResolver } from "./hermes-image-gen.ts"

export type { HermesHttpFetcher, HermesHttpResponse, HermesSecretResolver }

export interface HermesBrowserCloudDeps {
  fetcher?: HermesHttpFetcher
  resolveSecret?: HermesSecretResolver
  secretRefs?: Record<string, string>
  baseUrls?: Record<string, string>
  /** Managed Nous tool-gateway origin for browser-use (B03). */
  managedGatewayUrl?: string
  managedSecretRef?: string
  browserUseViaGateway?: boolean
  /** Injected CDP transport for navigate/screenshot over a cloud session endpoint. */
  cdpSend?: (cdpUrl: string, method: string, params: Record<string, unknown>) => Promise<unknown>
  nowMs?: () => number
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

export interface HermesCloudBrowserSession {
  provider: string
  session_name: string
  /** Legacy key: holds any provider's session id verbatim. */
  bb_session_id: string
  cdp_url: string
  expires_at?: string
  features: string[]
  task_id: string
}

export interface HermesBrowserCloudResult {
  success: boolean
  ok?: boolean
  session?: HermesCloudBrowserSession
  error?: string
  code?: string
  [key: string]: unknown
}

function refusal(code: string, error: string, extra: Record<string, unknown> = {}): HermesBrowserCloudResult {
  return { success: false, ok: false, code, error, ...extra }
}

export const HERMES_CLOUD_BROWSER_PROVIDERS = ["browserbase", "browser-use", "firecrawl"] as const
export type HermesCloudBrowserProviderName = (typeof HERMES_CLOUD_BROWSER_PROVIDERS)[number]

const MAX_BROWSERBASE_TIMEOUT_S = 21600

export function clampBrowserbaseTimeout(value: unknown, fallback = 300): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback
  return Math.min(Math.max(n, 1), MAX_BROWSERBASE_TIMEOUT_S)
}

/**
 * Session resolution precedence (B05, cloud rungs only):
 * operator CDP env > CDP override > hybrid local sidecar > cloud provider
 * (failure marks a LOCAL session fallback_from_cloud, never a silent
 * same-name substitution) > local.
 */
export type HermesBrowserSessionResolution =
  | { kind: "cdp-override"; cdpUrl: string }
  | { kind: "cloud"; provider: string }
  | { kind: "local"; fallbackFromCloud?: string }

export function resolveHermesCloudSession(input: {
  cdpOverrideUrl?: string
  cloudProvider?: string
  cloudAvailable?: boolean
  cloudFailedProvider?: string
}): HermesBrowserSessionResolution {
  if (input.cdpOverrideUrl !== undefined && input.cdpOverrideUrl !== "") return { kind: "cdp-override", cdpUrl: input.cdpOverrideUrl }
  if (input.cloudProvider !== undefined && input.cloudProvider !== "" && input.cloudAvailable === true) {
    return { kind: "cloud", provider: input.cloudProvider }
  }
  return { kind: "local", ...(input.cloudFailedProvider !== undefined ? { fallbackFromCloud: input.cloudFailedProvider } : {}) }
}

export function createHermesBrowserCloudService(deps: HermesBrowserCloudDeps = {}) {
  const sessions = new Map<string, HermesCloudBrowserSession>()
  const idempotencyKeys = new Map<string, string>()
  let seq = 0

  async function resolveCred(provider: string, envName: string): Promise<{ value: string } | HermesBrowserCloudResult> {
    const ref = deps.secretRefs?.[provider] ?? `env:${envName}`
    if (deps.resolveSecret === undefined) {
      return refusal("missing_credential_ref", `missing credential ref '${ref}' resolver for cloud browser provider '${provider}'`, { provider, missingRef: ref })
    }
    const got = await deps.resolveSecret(ref)
    const value = typeof got === "string" ? got : isRecord(got) && got["ok"] === true ? str(got["value"]) : undefined
    if (value === undefined || value === "") {
      return refusal("missing_credential_ref", `credential ref '${ref}' for cloud browser provider '${provider}' did not resolve to a value`, { provider, missingRef: ref })
    }
    return { value }
  }

  async function post(provider: string, url: string, headers: Record<string, string>, body: unknown): Promise<HermesHttpResponse | HermesBrowserCloudResult> {
    if (deps.fetcher === undefined) {
      return refusal("hermes_browser_cloud_fetcher_missing", "cloud browser lifecycle requires the injected fetcher dep 'hermes-browser-cloud-fetcher'; none was provided", { provider, missingDep: "hermes-browser-cloud-fetcher" })
    }
    try {
      return await deps.fetcher({ url, method: "POST", headers: { "Content-Type": "application/json", ...headers }, body })
    } catch (err) {
      return refusal("browser_cloud_transport_error", `cloud browser provider '${provider}' transport failed: ${errText(err)}`, { provider })
    }
  }

  async function del(provider: string, url: string, headers: Record<string, string>): Promise<HermesHttpResponse | HermesBrowserCloudResult> {
    if (deps.fetcher === undefined) {
      return refusal("hermes_browser_cloud_fetcher_missing", "cloud browser release requires the injected fetcher dep 'hermes-browser-cloud-fetcher'", { provider, missingDep: "hermes-browser-cloud-fetcher" })
    }
    try {
      return await deps.fetcher({ url, method: "DELETE", headers })
    } catch (err) {
      return refusal("browser_cloud_transport_error", `cloud browser provider '${provider}' release transport failed: ${errText(err)}`, { provider })
    }
  }

  function normalize(provider: string, taskId: string, json: unknown): HermesBrowserCloudResult {
    if (!isRecord(json)) return refusal("browser_cloud_bad_response", `cloud browser provider '${provider}' returned a non-object session payload`, { provider })
    const sessionId = str(json["id"]) ?? str(json["session_id"]) ?? str(json["bb_session_id"]) ?? str(json["sessionId"])
    const cdpUrl = str(json["cdp_url"]) ?? str(json["connectUrl"]) ?? str(json["debugger_url"]) ?? str(json["wsEndpoint"])
    if (sessionId === undefined || cdpUrl === undefined) {
      return refusal("browser_cloud_bad_response", `cloud browser provider '${provider}' session payload lacks an id or CDP url`, { provider })
    }
    const featuresRaw = json["features"]
    const features = Array.isArray(featuresRaw) ? featuresRaw.filter((f): f is string => typeof f === "string") : ["navigate", "screenshot"]
    const session: HermesCloudBrowserSession = {
      provider,
      session_name: str(json["session_name"]) ?? taskId,
      bb_session_id: sessionId,
      cdp_url: cdpUrl,
      ...(str(json["expires_at"]) !== undefined ? { expires_at: str(json["expires_at"]) } : {}),
      features,
      task_id: taskId,
    }
    sessions.set(taskId, session)
    return { success: true, session }
  }

  async function createSession(args: Record<string, unknown>): Promise<HermesBrowserCloudResult> {
    const provider = str(args["provider"]) ?? str(args["cloud_provider"]) ?? "browser-use"
    const taskId = str(args["task_id"]) ?? str(args["session"]) ?? `task-${++seq}`
    if (!(HERMES_CLOUD_BROWSER_PROVIDERS as readonly string[]).includes(provider)) {
      return refusal("browser_cloud_provider_unknown", `unknown cloud browser provider '${provider}' (Hermes registers: ${HERMES_CLOUD_BROWSER_PROVIDERS.join(", ")})`, { provider })
    }

    if (provider === "browserbase") {
      const key = await resolveCred(provider, "BROWSERBASE_API_KEY")
      if (!("value" in key)) return key
      const project = await resolveCred("browserbase-project", "BROWSERBASE_PROJECT_ID")
      if (!("value" in project)) return project
      const base = deps.baseUrls?.["browserbase"] ?? "https://api.browserbase.com"
      const timeout = clampBrowserbaseTimeout(args["timeout"] ?? args["session_timeout"])
      const stealth = args["advanced_stealth"] === true
      const body: Record<string, unknown> = { projectId: project.value, timeout, browserSettings: { viewport: { width: 1280, height: 800 } } }
      if (stealth) body["advancedStealth"] = true
      let res = await post(provider, `${base}/v1/sessions`, { Authorization: `Bearer ${key.value}` }, body)
      if (!isRecord(res) || res["success"] === false) return res as unknown as HermesBrowserCloudResult
      let http = res as unknown as HermesHttpResponse
      // 402 paid-feature fallbacks in retry order: drop keepAlive, then proxies.
      if (http.status === 402) {
        body["keepAlive"] = false
        res = await post(provider, `${base}/v1/sessions`, { Authorization: `Bearer ${key.value}` }, body)
        if (!isRecord(res) || res["success"] === false) return res as unknown as HermesBrowserCloudResult
        http = res as unknown as HermesHttpResponse
      }
      if (http.status === 402) {
        delete body["browserSettings"]
        res = await post(provider, `${base}/v1/sessions`, { Authorization: `Bearer ${key.value}` }, body)
        if (!isRecord(res) || res["success"] === false) return res as unknown as HermesBrowserCloudResult
        http = res as unknown as HermesHttpResponse
      }
      if (http.status >= 400) return refusal("browser_cloud_http_error", `browserbase create returned HTTP ${http.status}`, { provider, status: http.status })
      return normalize(provider, taskId, http.json)
    }

    if (provider === "browser-use") {
      const viaGateway = deps.browserUseViaGateway === true
      let base = deps.baseUrls?.["browser-use"] ?? "https://api.browser-use.com/api/v3"
      let headers: Record<string, string>
      if (viaGateway) {
        if (deps.managedGatewayUrl === undefined || deps.managedGatewayUrl === "") {
          return refusal("missing_credential_ref", "browser-use managed gateway routing requires the injected managedGatewayUrl origin", { provider, missingRef: "config:BROWSER_USE_GATEWAY_URL", missingDep: "managedGatewayUrl" })
        }
        const ref = deps.managedSecretRef ?? "env:NOUS_MANAGED_TOKEN"
        if (deps.resolveSecret === undefined) {
          return refusal("missing_credential_ref", `missing credential ref '${ref}' resolver for managed browser-use`, { provider, missingRef: ref })
        }
        const got = await deps.resolveSecret(ref)
        const value = typeof got === "string" ? got : isRecord(got) && got["ok"] === true ? str(got["value"]) : undefined
        if (value === undefined || value === "") return refusal("missing_credential_ref", `credential ref '${ref}' for managed browser-use did not resolve`, { provider, missingRef: ref })
        base = deps.managedGatewayUrl
        const idem = `hermes-${taskId}-${++seq}`
        idempotencyKeys.set(taskId, idem)
        headers = { Authorization: `Bearer ${value}`, "Idempotency-Key": idem }
      } else {
        const key = await resolveCred(provider, "BROWSER_USE_API_KEY")
        if (!("value" in key)) return key
        headers = { Authorization: `Bearer ${key.value}` }
      }
      let res = await post(provider, `${base}/sessions`, headers, { taskId })
      if (!isRecord(res) || res["success"] === false) {
        idempotencyKeys.delete(taskId)
        return res as unknown as HermesBrowserCloudResult
      }
      let http = res as unknown as HermesHttpResponse
      // Managed gateway 409s retried POSTs: retry once with the same key.
      if (http.status === 409 && viaGateway) {
        res = await post(provider, `${base}/sessions`, headers, { taskId })
        if (!isRecord(res) || res["success"] === false) {
          idempotencyKeys.delete(taskId)
          return res as unknown as HermesBrowserCloudResult
        }
        http = res as unknown as HermesHttpResponse
      }
      if (http.status >= 400) {
        idempotencyKeys.delete(taskId)
        return refusal("browser_cloud_http_error", `browser-use create returned HTTP ${http.status}`, { provider, status: http.status })
      }
      idempotencyKeys.delete(taskId)
      return normalize(provider, taskId, http.json)
    }

    // firecrawl explicit-only (B04)
    const key = await resolveCred(provider, "FIRECRAWL_API_KEY")
    if (!("value" in key)) return key
    const base = deps.baseUrls?.["firecrawl"] ?? "https://api.firecrawl.dev"
    const ttl = typeof args["ttl"] === "number" ? args["ttl"] : 300
    const res = await post(provider, `${base}/v2/browser`, { Authorization: `Bearer ${key.value}` }, { ttl })
    if (!isRecord(res) || res["success"] === false) return res as unknown as HermesBrowserCloudResult
    const http = res as unknown as HermesHttpResponse
    if (http.status >= 400) return refusal("browser_cloud_http_error", `firecrawl browser create returned HTTP ${http.status}`, { provider, status: http.status })
    const data = isRecord(http.json) && isRecord(http.json["data"]) ? http.json["data"] : http.json
    return normalize(provider, taskId, data)
  }

  async function closeSession(args: Record<string, unknown>): Promise<HermesBrowserCloudResult> {
    const taskId = str(args["task_id"]) ?? str(args["session"])
    const session = taskId !== undefined ? sessions.get(taskId) : undefined
    if (session === undefined) return refusal("browser_cloud_session_unknown", `no cloud browser session recorded for task '${taskId ?? ""}'`, {})
    if (session.provider === "firecrawl") {
      const key = await resolveCred(session.provider, "FIRECRAWL_API_KEY")
      if (!("value" in key)) return key
      const base = deps.baseUrls?.["firecrawl"] ?? "https://api.firecrawl.dev"
      const res = await del(session.provider, `${base}/v2/browser/${session.bb_session_id}`, { Authorization: `Bearer ${key.value}` })
      if (!isRecord(res) || res["success"] === false) return res as unknown as HermesBrowserCloudResult
    }
    sessions.delete(taskId!)
    idempotencyKeys.delete(taskId!)
    return { success: true, closed: session.bb_session_id, provider: session.provider }
  }

  async function drive(args: Record<string, unknown>, method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const taskId = str(args["task_id"]) ?? str(args["session"])
    const session = taskId !== undefined ? sessions.get(taskId) : undefined
    if (session === undefined) return { ok: false, code: "browser_cloud_session_unknown", error: `no cloud browser session recorded for task '${taskId ?? ""}'` }
    if (deps.cdpSend === undefined) {
      return { ok: false, code: "hermes_browser_cdp_transport_missing", error: "cloud browser driving requires the injected CDP transport dep 'hermes-browser-cdp-transport'; none was provided", missingDep: "hermes-browser-cdp-transport" }
    }
    const want = method === "Page.captureScreenshot" ? "screenshot" : "navigate"
    if (!session.features.includes(want)) {
      return { ok: false, code: "browser_cloud_capability_degraded", error: `cloud browser provider '${session.provider}' session degraded: feature '${want}' not advertised by this session`, provider: session.provider }
    }
    try {
      const result = await deps.cdpSend(session.cdp_url, method, params)
      return { ok: true, provider: session.provider, result }
    } catch (err) {
      return { ok: false, code: "browser_cloud_cdp_error", error: `CDP ${method} over cloud session failed: ${errText(err)}`, provider: session.provider }
    }
  }

  return {
    createSession,
    closeSession,
    emergencyCleanup: async (args: Record<string, unknown>) => closeSession(args),
    navigate: async (args: Record<string, unknown>) => {
      const url = str(args["url"])
      if (url === undefined) return { ok: false, code: "browser_cloud_url_required", error: "navigate requires a url string" }
      return drive(args, "Page.navigate", { url })
    },
    screenshot: async (args: Record<string, unknown>) => drive(args, "Page.captureScreenshot", { format: "png" }),
    sessions: () => [...sessions.values()],
    execute: async (args: Record<string, unknown>) => {
      const action = str(args["action"]) ?? "create"
      if (action === "create") return createSession(args)
      if (action === "close") return closeSession(args)
      if (action === "navigate") return drive(args, "Page.navigate", { url: str(args["url"]) ?? "" })
      if (action === "screenshot") return drive(args, "Page.captureScreenshot", { format: "png" })
      return refusal("browser_cloud_action_unknown", `unknown cloud browser action '${action}'`, {})
    },
  }
}

export type HermesBrowserCloudService = ReturnType<typeof createHermesBrowserCloudService>

export function parseHermesBrowserCloudConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) return input as Record<string, unknown>
  return {}
}

/** Services-only microlith: claims zero tools. */
export function createHermesBrowserCloudFeature(deps: HermesBrowserCloudDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-browser-cloud",
    apiVersion: 1,
    provides: ["hermes-browser-cloud"],
    configSchema: { parse: parseHermesBrowserCloudConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      ctx.services.set("hermes-browser-cloud-service", createHermesBrowserCloudService(deps))
      ctx.log("hermes-browser-cloud ready", { providers: HERMES_CLOUD_BROWSER_PROVIDERS.length })
      return {}
    },
  })
}
