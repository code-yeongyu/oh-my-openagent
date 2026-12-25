// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` agent/web_search_provider.py
// (is_available cheap check, is_keyless_available never makes is_available
// true, secret-scope env lookup), agent/web_search_registry.py (precedence
// web.search_backend/extract_backend > web.backend > single eligible >
// legacy walk, keyless tier strictly last), tools/web_tools.py +
// tools/web_tools_extract.py (secret-URL refusal -> SSRF filter -> strict
// resolution -> website policy -> cache -> vendor call -> keyless rescue,
// redirect re-check), plugins/web/_common.py (search_ok/document/
// page_error shapes, SEARCH_LIMIT_CAP=20, origin-HTTP-error detection),
// plugins/web/{brave_free,ddgs,exa,firecrawl,keenable,keyless_mcp,
// openai_native,parallel,perplexity,searxng,tavily,xai}/provider.py +
// plugin.yaml, plugins/web/xai/x_search.py (Responses web_search, default
// model grok-build-0.1, allowed/excluded domains max 5 mutually exclusive).
// W9 rows H777-H789 (S7-W01..W13). Backs W5 deps
// "hermes-web-search-service" (search), "hermes-web-extract-service"
// (extract), "hermes-x-search-service" (search).
//
// SSRF floor for extract targets (ordered, slice H829/H802 shape): secret-
// bearing URLs refused first; cloud metadata/IMDS refused unconditionally;
// private/loopback targets refused unless allowLoopback config is set.
// Rate-limit backoff is a pure state function: no timers, no sleeping, no
// global fetch (injected fetcher only). Credentials resolve at use-time
// through the injected W1 resolver by ref; keyless providers never resolve.

import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import type { HermesHttpFetcher, HermesHttpRequest, HermesHttpResponse, HermesSecretResolver } from "./hermes-image-gen.ts"

export type { HermesHttpFetcher, HermesHttpRequest, HermesHttpResponse, HermesSecretResolver }

export interface HermesWebSearchDeps {
  fetcher?: HermesHttpFetcher
  resolveSecret?: HermesSecretResolver
  secretRefs?: Record<string, string>
  /** Non-secret provider URL config (searxng instance, tavily base override...). */
  providerUrls?: Record<string, string>
  /** SSRF: allow loopback extract targets (local dev servers). Default false. */
  allowLoopbackExtract?: boolean
  allowPrivateExtract?: boolean
  /** Website allow/deny policy for extract (exact host or *.suffix globs). */
  websiteAllow?: readonly string[]
  websiteDeny?: readonly string[]
  /** web.keyless_fallback (default true). False disables the keyless MCP tier. */
  keylessFallback?: boolean
  /** Tavily opt-in keyless header (selecting Tavily in `hermes tools`); Tavily is NOT in the zero-config ring. */
  tavilyKeylessOptIn?: boolean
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

export const SEARCH_LIMIT_CAP = 20

// ---------------------------------------------------------------------------
// Provider table (11 registered + keyless mechanism)
// ---------------------------------------------------------------------------

export interface HermesWebProviderRow {
  name: string
  supportsSearch: boolean
  supportsExtract: boolean
  keyless: "never" | "native" | "ring" | "opt-in" | "oauth-native"
  envName?: string
  baseUrl: string
}

export const HERMES_WEB_PROVIDERS: readonly HermesWebProviderRow[] = [
  { name: "brave-free", supportsSearch: true, supportsExtract: false, keyless: "never", envName: "BRAVE_SEARCH_API_KEY", baseUrl: "https://api.search.brave.com/res/v1/web/search" },
  { name: "ddgs", supportsSearch: true, supportsExtract: false, keyless: "native", baseUrl: "https://html.duckduckgo.com/html/" },
  { name: "exa", supportsSearch: true, supportsExtract: true, keyless: "ring", envName: "EXA_API_KEY", baseUrl: "https://api.exa.ai" },
  { name: "firecrawl", supportsSearch: true, supportsExtract: true, keyless: "ring", envName: "FIRECRAWL_API_KEY", baseUrl: "https://api.firecrawl.dev" },
  { name: "keenable", supportsSearch: true, supportsExtract: true, keyless: "ring", envName: "KEENABLE_API_KEY", baseUrl: "https://api.keenable.ai" },
  { name: "openai-native", supportsSearch: true, supportsExtract: false, keyless: "oauth-native", baseUrl: "" },
  { name: "parallel", supportsSearch: true, supportsExtract: true, keyless: "ring", envName: "PARALLEL_API_KEY", baseUrl: "https://api.parallel.ai" },
  { name: "perplexity", supportsSearch: true, supportsExtract: true, keyless: "never", envName: "PERPLEXITY_API_KEY", baseUrl: "https://api.perplexity.ai" },
  { name: "searxng", supportsSearch: true, supportsExtract: false, keyless: "native", baseUrl: "" },
  { name: "tavily", supportsSearch: true, supportsExtract: true, keyless: "opt-in", envName: "TAVILY_API_KEY", baseUrl: "https://api.tavily.com" },
  { name: "xai", supportsSearch: true, supportsExtract: false, keyless: "oauth-native", envName: "XAI_API_KEY", baseUrl: "https://api.x.ai/v1" },
]

export function hermesWebProvider(name: string): HermesWebProviderRow | undefined {
  return HERMES_WEB_PROVIDERS.find((row) => row.name === name)
}

/** Keyless MCP endpoints (W07): public free-tier JSON-RPC tools/call surfaces. */
export const KEYLESS_MCP_ENDPOINTS: Record<string, string> = {
  exa: "https://mcp.exa.ai/mcp",
  parallel: "https://mcp.parallel.ai/mcp",
  firecrawl: "https://mcp.firecrawl.dev/mcp",
  keenable: "https://api.keenable.ai/mcp",
}

// ---------------------------------------------------------------------------
// SSRF floors + secret-URL + website policy (W01 pipeline gates, in order)
// ---------------------------------------------------------------------------

const METADATA_HOSTS = new Set(["169.254.169.254", "metadata.google.internal", "100.100.100.200", "fd00:ec2::254"])

function hostOf(raw: string): string | undefined {
  try {
    return new URL(raw).hostname.toLowerCase()
  } catch {
    return undefined
  }
}

export function isPrivateOrLoopbackHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[/, "").replace(/\]$/, "")
  if (h === "localhost" || h === "127.0.0.1" || h === "::1" || h.endsWith(".local") || h.endsWith(".internal")) return true
  if (h.startsWith("10.")) return true
  if (h.startsWith("192.168.")) return true
  if (/^172\.(1[6-9]|2[0-9]|3[01])\./.test(h)) return true
  if (h.startsWith("127.")) return true
  if (h.startsWith("0.")) return true
  if (h.startsWith("fe80:") || h.startsWith("fc") && h.includes(":") || h.startsWith("fd")) return true
  return false
}

export interface HermesExtractPolicy {
  allowLoopback?: boolean
  allowPrivate?: boolean
  websiteAllow?: readonly string[]
  websiteDeny?: readonly string[]
}

export type HermesExtractFloorResult =
  | { ok: true }
  | { ok: false; code: string; error: string; host?: string }

const SECRET_QUERY_RE = /password|passwd|secret|token|api[_-]?key|apikey|auth|session|cookie/i

function globHost(pattern: string, host: string): boolean {
  const p = pattern.toLowerCase()
  if (p.startsWith("*.")) return host === p.slice(2) || host.endsWith(p.slice(1))
  return host === p
}

/** Ordered floors for one extract/redirect target URL. */
export function checkHermesExtractTarget(rawUrl: string, policy: HermesExtractPolicy = {}): HermesExtractFloorResult {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return { ok: false, code: "extract_url_invalid", error: "extract target is not a valid URL" }
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, code: "extract_url_scheme_refused", error: `extract target scheme '${url.protocol}' refused: only http/https` }
  }
  // 1. Secret-URL refusal: credentials in userinfo or secret-shaped query keys.
  if (url.username !== "" || url.password !== "") {
    return { ok: false, code: "extract_secret_url_refused", error: "extract target URL carries userinfo credentials; refused (secret-URL floor)" }
  }
  for (const key of url.searchParams.keys()) {
    if (SECRET_QUERY_RE.test(key)) {
      return { ok: false, code: "extract_secret_url_refused", error: `extract target URL carries secret-shaped query parameter '${key}'; refused (secret-URL floor)` }
    }
  }
  const host = url.hostname.toLowerCase()
  // 2. Cloud metadata / IMDS: unconditional, even when loopback is allowed.
  if (METADATA_HOSTS.has(host)) {
    return { ok: false, code: "extract_metadata_refused", error: `extract target '${host}' is a cloud metadata endpoint; refused unconditionally`, host }
  }
  // 3. Private/loopback floor.
  if (isPrivateOrLoopbackHost(host)) {
    const loopback = host === "localhost" || host === "127.0.0.1" || host === "::1" || host.startsWith("127.")
    if (loopback && policy.allowLoopback === true) {
      // allowed loopback rung
    } else if (!loopback && policy.allowPrivate === true) {
      // allowed private rung
    } else {
      return { ok: false, code: loopback ? "extract_loopback_refused" : "extract_private_refused", error: `extract target '${host}' is ${loopback ? "loopback" : "private-range"}; refused by the SSRF floor (set allowLoopback/allowPrivate extract config to permit)`, host }
    }
  }
  // 4. Website policy.
  for (const pattern of policy.websiteDeny ?? []) {
    if (globHost(pattern, host)) return { ok: false, code: "extract_website_policy_refused", error: `extract target '${host}' matches website deny policy '${pattern}'`, host }
  }
  if (policy.websiteAllow !== undefined && policy.websiteAllow.length > 0) {
    if (!policy.websiteAllow.some((pattern) => globHost(pattern, host))) {
      return { ok: false, code: "extract_website_policy_refused", error: `extract target '${host}' is outside the website allow policy`, host }
    }
  }
  return { ok: true }
}

/** Redirect re-check: every hop passes the same floors. */
export function checkHermesExtractRedirectChain(urls: readonly string[], policy: HermesExtractPolicy = {}): HermesExtractFloorResult {
  for (const url of urls) {
    const verdict = checkHermesExtractTarget(url, policy)
    if (!verdict.ok) return verdict
  }
  return { ok: true }
}

// ---------------------------------------------------------------------------
// Result normalization + merge/ranking (search_ok shape, RRF-ish merge)
// ---------------------------------------------------------------------------

export interface HermesWebSearchHit {
  title: string
  url: string
  description: string
  position: number
}

export function searchOk(hits: HermesWebSearchHit[]): { success: true; data: { web: HermesWebSearchHit[] } } {
  return { success: true, data: { web: hits } }
}

export function mergeHermesSearchResults(lists: readonly HermesWebSearchHit[][], limit = SEARCH_LIMIT_CAP): HermesWebSearchHit[] {
  const byUrl = new Map<string, { hit: HermesWebSearchHit; score: number }>()
  for (const list of lists) {
    for (const hit of list) {
      const key = hit.url
      const score = 1 / (60 + Math.max(1, hit.position))
      const existing = byUrl.get(key)
      if (existing === undefined) byUrl.set(key, { hit: { ...hit }, score })
      else {
        existing.score += score
        if (existing.hit.description === "" && hit.description !== "") existing.hit.description = hit.description
        existing.hit.position = Math.min(existing.hit.position, hit.position)
      }
    }
  }
  const merged = [...byUrl.values()].sort((a, b) => b.score - a.score || a.hit.position - b.hit.position)
  return merged.slice(0, Math.min(limit, SEARCH_LIMIT_CAP)).map((entry, i) => ({ ...entry.hit, position: i + 1 }))
}

/** Pure rate-limit backoff: attempt 0,1,2... doubles from base, capped; Retry-After wins. */
export function hermesBackoffMs(attempt: number, opts: { baseMs?: number; capMs?: number; retryAfterMs?: number } = {}): number {
  if (opts.retryAfterMs !== undefined && Number.isFinite(opts.retryAfterMs) && opts.retryAfterMs > 0) return Math.floor(opts.retryAfterMs)
  const base = opts.baseMs ?? 250
  const cap = opts.capMs ?? 8000
  return Math.min(cap, base * 2 ** Math.max(0, attempt))
}

// ---------------------------------------------------------------------------
// Registry selection (W01 precedence, keyless last)
// ---------------------------------------------------------------------------

export interface HermesWebSelectionInput {
  capability: "search" | "extract"
  searchBackend?: string
  extractBackend?: string
  backend?: string
  /** Credential presence per provider (ref probe results); keyless-native providers are usable without entries. */
  credentialed?: ReadonlySet<string> | readonly string[]
  keylessFallback?: boolean
}

export function selectHermesWebProvider(input: HermesWebSelectionInput): { provider: string; tier: "configured" | "available" | "keyless" } | { ok: false; code: string; error: string } {
  const configured = (input.capability === "search" ? input.searchBackend : input.extractBackend) ?? input.backend
  const capable = (row: HermesWebProviderRow): boolean => (input.capability === "search" ? row.supportsSearch : row.supportsExtract)
  const credentialed = new Set(input.credentialed ?? [])
  if (configured !== undefined && configured !== "") {
    const row = hermesWebProvider(configured)
    if (row === undefined) return { ok: false, code: "web_provider_unknown", error: `configured web provider '${configured}' is not registered` }
    if (!capable(row)) return { ok: false, code: "web_provider_capability_refused", error: `web provider '${configured}' does not support ${input.capability}` }
    return { provider: row.name, tier: "configured" }
  }
  const eligible = HERMES_WEB_PROVIDERS.filter((row) => capable(row) && (credentialed.has(row.name) || row.keyless === "native"))
  if (eligible.length === 1) return { provider: eligible[0]!.name, tier: "available" }
  if (eligible.length > 1) return { provider: eligible.find((r) => r.keyless !== "native")?.name ?? eligible[0]!.name, tier: "available" }
  if (input.keylessFallback !== false) {
    const keyless = HERMES_WEB_PROVIDERS.find((row) => capable(row) && row.keyless === "ring")
    if (keyless !== undefined) return { provider: keyless.name, tier: "keyless" }
  }
  return { ok: false, code: "web_provider_unavailable", error: `no eligible web ${input.capability} provider: none credentialed, no keyless ring member for this capability` }
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export type HermesWebResult =
  | { success: true; data: { web: HermesWebSearchHit[] }; provider: string; [key: string]: unknown }
  | { success: true; results: Array<Record<string, unknown>>; provider: string; [key: string]: unknown }
  | { success: true; nativeSearch: { type: string }; executed: false; provider: string }
  | { success: false; ok: false; code: string; error: string; provider?: string; missingRef?: string; missingDep?: string; retryAfterMs?: number; [key: string]: unknown }

function refusal(code: string, error: string, extra: Record<string, unknown> = {}): HermesWebResult {
  return { success: false, ok: false, code, error, ...extra }
}

function decodeHtmlText(value: string): string {
  return value.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/<[^>]+>/g, "").trim()
}

export function createHermesWebSearchService(deps: HermesWebSearchDeps = {}) {
  const keylessFallback = deps.keylessFallback !== false

  async function resolveCred(row: HermesWebProviderRow): Promise<{ value?: string; configs?: string } | { refusal: HermesWebResult }> {
    if (row.envName === undefined) return {}
    const ref = deps.secretRefs?.[row.name] ?? `env:${row.envName}`
    if (deps.resolveSecret === undefined) return { refusal: refusal("missing_credential_ref", `missing credential ref '${ref}' resolver for web provider '${row.name}'`, { provider: row.name, missingRef: ref }) }
    const got = await deps.resolveSecret(ref)
    const value = typeof got === "string" ? got : isRecord(got) && got["ok"] === true ? str(got["value"]) : undefined
    if (value === undefined || value === "") return { value: undefined, configs: ref }
    return { value }
  }

  async function call(row: HermesWebProviderRow, req: HermesHttpRequest): Promise<HermesHttpResponse | HermesWebResult> {
    if (deps.fetcher === undefined) {
      return refusal("hermes_web_fetcher_missing", "web search/extract requires the injected fetcher dep 'hermes-web-fetcher'; none was provided", { provider: row.name, missingDep: "hermes-web-fetcher" })
    }
    try {
      const res = await deps.fetcher(req)
      if (res.status === 429) {
        const retryAfter = res.headers?.["retry-after"] ?? res.headers?.["Retry-After"]
        const retryAfterMs = retryAfter !== undefined && Number.isFinite(Number(retryAfter)) ? Number(retryAfter) * 1000 : undefined
        return refusal("web_provider_rate_limited", `web provider '${row.name}' rate-limited (HTTP 429); backoff ${hermesBackoffMs(0, retryAfterMs !== undefined ? { retryAfterMs } : {})}ms`, {
          provider: row.name,
          ...(retryAfterMs !== undefined ? { retryAfterMs, backoffMs: hermesBackoffMs(0, { retryAfterMs }) } : { backoffMs: hermesBackoffMs(0) }),
        })
      }
      if (res.status >= 400) {
        return refusal("web_provider_http_error", `web provider '${row.name}' returned HTTP ${res.status}`, { provider: row.name })
      }
      return res
    } catch (err) {
      return refusal("web_provider_transport_error", `web provider '${row.name}' transport failed: ${errText(err)}`, { provider: row.name })
    }
  }

  function hitsFromRows(rows: unknown[], limit: number): HermesWebSearchHit[] {
    const hits: HermesWebSearchHit[] = []
    for (const row of rows) {
      if (!isRecord(row)) continue
      const url = str(row["url"]) ?? str(row["link"])
      if (url === undefined) continue
      hits.push({
        title: str(row["title"]) ?? "",
        url,
        description: str(row["description"]) ?? str(row["snippet"]) ?? str(row["content"]) ?? "",
        position: typeof row["position"] === "number" ? row["position"] : hits.length + 1,
      })
      if (hits.length >= limit) break
    }
    return hits
  }

  /** Keyless MCP tools/call over the injected fetcher (W07 mechanism). */
  async function keylessMcpCall(provider: string, tool: string, args: Record<string, unknown>): Promise<unknown> {
    const url = KEYLESS_MCP_ENDPOINTS[provider] ?? provider
    if (deps.fetcher === undefined) return refusal("hermes_web_fetcher_missing", "keyless MCP requires the injected fetcher dep 'hermes-web-fetcher'", { provider, missingDep: "hermes-web-fetcher" })
    try {
      const res = await deps.fetcher({
        url,
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } },
      })
      if (res.status >= 400) return refusal("web_keyless_http_error", `keyless MCP for '${provider}' returned HTTP ${res.status}`, { provider })
      return res.json
    } catch (err) {
      return refusal("web_keyless_transport_error", `keyless MCP for '${provider}' transport failed: ${errText(err)}`, { provider })
    }
  }

  async function search(args: Record<string, unknown>): Promise<HermesWebResult> {
    const query = str(args["query"])
    if (query === undefined) return refusal("web_search_query_required", "web_search requires a non-empty query string")
    const limitRaw = typeof args["limit"] === "number" ? args["limit"] : SEARCH_LIMIT_CAP
    const limit = Math.max(1, Math.min(Math.floor(limitRaw), SEARCH_LIMIT_CAP))
    const configured = str(args["provider"]) ?? str(args["backend"])
    const row = configured !== undefined ? hermesWebProvider(configured) : hermesWebProvider("ddgs")
    if (row === undefined) return refusal("web_provider_unknown", `unknown web provider '${configured}'`, { provider: configured })
    if (!row.supportsSearch) return refusal("web_provider_capability_refused", `web provider '${row.name}' does not support search`, { provider: row.name })

    // openai-native (W08): never executes client-side; declares the server built-in.
    if (row.name === "openai-native") {
      const ref = deps.secretRefs?.["openai-native"] ?? "env:OPENAI_CODEX_ACCESS_TOKEN"
      if (deps.resolveSecret === undefined) {
        return refusal("missing_credential_ref", `missing credential ref '${ref}' for openai-native search (Codex OAuth sign-in); its search() exists only to return this sign-in error`, { provider: row.name, missingRef: ref })
      }
      const got = await deps.resolveSecret(ref)
      const value = typeof got === "string" ? got : isRecord(got) && got["ok"] === true ? str(got["value"]) : undefined
      if (value === undefined || value === "") {
        return refusal("missing_credential_ref", `credential ref '${ref}' for openai-native search did not resolve (sign in with hermes auth add openai-codex)`, { provider: row.name, missingRef: ref })
      }
      return { success: true, nativeSearch: { type: "web_search" }, executed: false, provider: row.name }
    }

    // ddgs (W03): keyless, no credentials ever. HTML endpoint over the fetcher.
    if (row.name === "ddgs") {
      const base = deps.providerUrls?.["ddgs"] ?? row.baseUrl
      const res = await call(row, { url: `${base}?q=${encodeURIComponent(query)}&kl=us-en`, method: "GET", headers: {} })
      if (!isRecord(res) || res["success"] === false) return res as unknown as HermesWebResult
      const text = (res as unknown as HermesHttpResponse).text ?? ""
      const hits: HermesWebSearchHit[] = []
      const re = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>(.*?)<\/a>/g
      let match: RegExpExecArray | null
      while ((match = re.exec(text)) !== null && hits.length < limit) {
        hits.push({ title: decodeHtmlText(match[2] ?? ""), url: decodeHtmlText(match[1] ?? ""), description: "", position: hits.length + 1 })
      }
      const snippets = [...text.matchAll(/<a[^>]+class="result__snippet"[^>]*>(.*?)<\/a>/g)]
      hits.forEach((hit, i) => {
        hit.description = snippets[i] !== undefined ? decodeHtmlText(snippets[i]![1] ?? "") : ""
      })
      return { ...searchOk(hits), provider: row.name }
    }

    // searxng (W11): URL is the config; no key concept.
    if (row.name === "searxng") {
      const base = deps.providerUrls?.["searxng"] ?? deps.secretRefs?.["searxng:url"]
      if (base === undefined || base === "") {
        return refusal("missing_credential_ref", "searxng search requires its instance URL config (providerUrls.searxng / SEARXNG_URL); no key exists to resolve", { provider: row.name, missingRef: "config:SEARXNG_URL" })
      }
      const res = await call(row, { url: `${base.replace(/\/$/, "")}/search?format=json&q=${encodeURIComponent(query)}`, method: "GET", headers: {} })
      if (!isRecord(res) || res["success"] === false) return res as unknown as HermesWebResult
      const json = (res as unknown as HermesHttpResponse).json
      const rows = isRecord(json) && Array.isArray(json["results"]) ? json["results"] : []
      return { ...searchOk(hitsFromRows(rows, limit)), provider: row.name }
    }

    const cred = await resolveCred(row)
    if ("refusal" in cred) {
      // Keyless ring rescue applies only when the resolver itself is absent
      // AND the provider is a ring member? No: a missing resolver is a wiring
      // refusal by exact ref, never a silent keyless downgrade.
      return cred.refusal
    }

    // Keyless paths when uncredentialed.
    if (cred.value === undefined) {
      if (row.keyless === "ring" && keylessFallback) {
        const keyless = await keylessMcpCall(row.name, "web_search", { query, limit })
        if (isRecord(keyless) && keyless["success"] === false) return keyless as unknown as HermesWebResult
        const payload = isRecord(keyless) && isRecord(keyless["result"]) ? keyless["result"] : keyless
        const rows = isRecord(payload) && Array.isArray(payload["results"]) ? payload["results"] : isRecord(payload) && isRecord(payload["structuredContent"]) && Array.isArray(payload["structuredContent"]["results"]) ? payload["structuredContent"]["results"] : []
        return { ...searchOk(hitsFromRows(rows as unknown[], limit)), provider: row.name, keyless: true }
      }
      if (row.name === "tavily" && deps.tavilyKeylessOptIn === true) {
        const res = await call(row, {
          url: `${deps.providerUrls?.["tavily"] ?? row.baseUrl}/search`,
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Tavily-Access-Mode": "keyless" },
          body: { query, max_results: limit },
        })
        if (!isRecord(res) || res["success"] === false) return res as unknown as HermesWebResult
        const json = (res as unknown as HermesHttpResponse).json
        const rows = isRecord(json) && Array.isArray(json["results"]) ? json["results"] : []
        return { ...searchOk(hitsFromRows(rows, limit)), provider: row.name, keyless: true }
      }
      return refusal(
        "missing_credential_ref",
        `web provider '${row.name}' has no resolved credential (ref '${cred.configs ?? `env:${row.envName}`}' did not resolve) and no keyless path applies`,
        { provider: row.name, missingRef: cred.configs ?? `env:${row.envName ?? ""}` },
      )
    }

    const secret = cred.value
    if (row.name === "brave-free") {
      const res = await call(row, {
        url: `${row.baseUrl}?q=${encodeURIComponent(query)}&count=${limit}`,
        method: "GET",
        headers: { "X-Subscription-Token": secret, Accept: "application/json" },
      })
      if (!isRecord(res) || res["success"] === false) return res as unknown as HermesWebResult
      const json = (res as unknown as HermesHttpResponse).json
      const web = isRecord(json) && isRecord(json["web"]) && Array.isArray(json["web"]["results"]) ? json["web"]["results"] : []
      return { ...searchOk(hitsFromRows(web, limit)), provider: row.name }
    }
    if (row.name === "exa") {
      const res = await call(row, { url: `${row.baseUrl}/search`, method: "POST", headers: { "x-api-key": secret, "Content-Type": "application/json" }, body: { query, numResults: limit } })
      if (!isRecord(res) || res["success"] === false) return res as unknown as HermesWebResult
      const json = (res as unknown as HermesHttpResponse).json
      const rows = isRecord(json) && Array.isArray(json["results"]) ? json["results"] : []
      return { ...searchOk(hitsFromRows(rows, limit)), provider: row.name }
    }
    if (row.name === "firecrawl") {
      const res = await call(row, { url: `${row.baseUrl}/v2/search`, method: "POST", headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" }, body: { query, limit } })
      if (!isRecord(res) || res["success"] === false) return res as unknown as HermesWebResult
      const json = (res as unknown as HermesHttpResponse).json
      const data = isRecord(json) && isRecord(json["data"]) ? json["data"] : undefined
      const rows = data !== undefined && Array.isArray(data["web"]) ? data["web"] : []
      return { ...searchOk(hitsFromRows(rows, limit)), provider: row.name }
    }
    if (row.name === "keenable") {
      const res = await call(row, { url: `${row.baseUrl}/search`, method: "POST", headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" }, body: { query, limit } })
      if (!isRecord(res) || res["success"] === false) return res as unknown as HermesWebResult
      const json = (res as unknown as HermesHttpResponse).json
      const rows = isRecord(json) && Array.isArray(json["results"]) ? json["results"] : isRecord(json) && Array.isArray(json["hits"]) ? json["hits"] : []
      return { ...searchOk(hitsFromRows(rows, limit)), provider: row.name }
    }
    if (row.name === "parallel") {
      const res = await call(row, { url: `${row.baseUrl}/v1beta/search`, method: "POST", headers: { "x-api-key": secret, "Content-Type": "application/json" }, body: { objective: query, max_results: limit } })
      if (!isRecord(res) || res["success"] === false) return res as unknown as HermesWebResult
      const json = (res as unknown as HermesHttpResponse).json
      const rows = isRecord(json) && Array.isArray(json["results"]) ? json["results"] : []
      return { ...searchOk(hitsFromRows(rows, limit)), provider: row.name }
    }
    if (row.name === "perplexity") {
      const res = await call(row, { url: `${row.baseUrl}/search`, method: "POST", headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" }, body: { query, max_results: limit } })
      if (!isRecord(res) || res["success"] === false) return res as unknown as HermesWebResult
      const json = (res as unknown as HermesHttpResponse).json
      const rows = isRecord(json) && Array.isArray(json["results"]) ? json["results"] : []
      return { ...searchOk(hitsFromRows(rows, limit)), provider: row.name }
    }
    if (row.name === "tavily") {
      const res = await call(row, { url: `${deps.providerUrls?.["tavily"] ?? row.baseUrl}/search`, method: "POST", headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" }, body: { query, max_results: limit } })
      if (!isRecord(res) || res["success"] === false) return res as unknown as HermesWebResult
      const json = (res as unknown as HermesHttpResponse).json
      const rows = isRecord(json) && Array.isArray(json["results"]) ? json["results"] : []
      return { ...searchOk(hitsFromRows(rows, limit)), provider: row.name }
    }
    // xai (W13): Grok Responses web_search asked for structured JSON rows.
    const allowed = Array.isArray(args["allowed_domains"]) ? args["allowed_domains"] : undefined
    const excluded = Array.isArray(args["excluded_domains"]) ? args["excluded_domains"] : undefined
    if (allowed !== undefined && excluded !== undefined) {
      return refusal("xai_domain_filters_conflict", "xai web search allowed_domains and excluded_domains are mutually exclusive (max 5 each)", { provider: row.name })
    }
    const searchTool: Record<string, unknown> = { type: "web_search" }
    if (allowed !== undefined) searchTool["allowed_domains"] = allowed.slice(0, 5)
    if (excluded !== undefined) searchTool["excluded_domains"] = excluded.slice(0, 5)
    const res = await call(row, {
      url: `${row.baseUrl}/responses`,
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
      body: {
        model: str(args["model"]) ?? "grok-build-0.1",
        input: `Search the web for: ${query}. Reply with JSON only: {"results":[{"title":...,"url":...,"description":...}]}.`,
        tools: [searchTool],
      },
    })
    if (!isRecord(res) || res["success"] === false) return res as unknown as HermesWebResult
    const json = (res as unknown as HermesHttpResponse).json
    const text = extractResponseText(json)
    let rows: unknown[] = []
    if (text !== undefined) {
      try {
        const parsed: unknown = JSON.parse(text)
        if (isRecord(parsed) && Array.isArray(parsed["results"])) rows = parsed["results"]
      } catch {
        rows = []
      }
    }
    void limit
    return { ...searchOk(hitsFromRows(rows, limit)), provider: row.name }
  }

  function extractResponseText(json: unknown): string | undefined {
    if (!isRecord(json)) return undefined
    const output = json["output_text"]
    if (typeof output === "string") return output
    const choices = Array.isArray(json["choices"]) ? json["choices"][0] : undefined
    if (isRecord(choices) && isRecord(choices["message"]) && typeof choices["message"]["content"] === "string") return choices["message"]["content"]
    return undefined
  }

  async function extract(args: Record<string, unknown>): Promise<HermesWebResult> {
    const urlsRaw = args["urls"]
    const urls = Array.isArray(urlsRaw) ? urlsRaw.filter((v): v is string => typeof v === "string" && v !== "") : []
    if (urls.length === 0) return refusal("web_extract_urls_required", "web_extract requires a non-empty urls array")
    const policy: HermesExtractPolicy = {
      allowLoopback: deps.allowLoopbackExtract === true,
      allowPrivate: deps.allowPrivateExtract === true,
      ...(deps.websiteAllow !== undefined ? { websiteAllow: deps.websiteAllow } : {}),
      ...(deps.websiteDeny !== undefined ? { websiteDeny: deps.websiteDeny } : {}),
    }
    for (const url of urls) {
      const verdict = checkHermesExtractTarget(url, policy)
      if (!verdict.ok) return refusal(verdict.code, verdict.error, { url })
    }
    const configured = str(args["provider"]) ?? str(args["backend"]) ?? "firecrawl"
    const row = hermesWebProvider(configured)
    if (row === undefined) return refusal("web_provider_unknown", `unknown web provider '${configured}'`, { provider: configured })
    if (!row.supportsExtract) return refusal("web_provider_capability_refused", `web provider '${row.name}' does not support extract; pair it with an extract backend`, { provider: row.name })
    const cred = await resolveCred(row)
    if ("refusal" in cred) return cred.refusal
    const credValue = cred.value
    const credRefName = cred.configs
    const charLimit = typeof args["char_limit"] === "number" ? args["char_limit"] : 20000
    const results: Array<Record<string, unknown>> = []

    async function extractOne(url: string): Promise<Record<string, unknown> | HermesWebResult> {
      if (credValue === undefined) {
        if (row!.keyless === "ring" && keylessFallback) {
          const keyless = await keylessMcpCall(row!.name, "web_extract", { urls: [url] })
          if (isRecord(keyless) && keyless["success"] === false) return keyless as unknown as HermesWebResult
          const payload = isRecord(keyless) && isRecord(keyless["result"]) ? keyless["result"] : keyless
          const rows = isRecord(payload) && Array.isArray(payload["results"]) ? payload["results"] : []
          const first = rows.find((r) => isRecord(r) && r["url"] === url) ?? rows[0]
          if (isRecord(first)) return normalizeDocument(first, url)
          return refusal("extract_empty_result", `keyless extract for '${row!.name}' returned no document for ${url}`, { provider: row!.name, url })
        }
        return refusal("missing_credential_ref", `web provider '${row!.name}' has no resolved credential (ref '${credRefName ?? `env:${row!.envName}`}') and no keyless extract path applies`, { provider: row!.name, missingRef: `env:${row!.envName ?? ""}` })
      }
      const secret = credValue
      let res: HermesHttpResponse | HermesWebResult
      if (row!.name === "exa") {
        res = await call(row!, { url: `${row!.baseUrl}/contents`, method: "POST", headers: { "x-api-key": secret, "Content-Type": "application/json" }, body: { urls: [url], text: true } })
        const doc = docFrom(res, ["results"])
        return doc === null ? (res as unknown as HermesWebResult) : normalizeDocument(doc, url)
      }
      if (row!.name === "firecrawl") {
        res = await call(row!, { url: `${row!.baseUrl}/v2/scrape`, method: "POST", headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" }, body: { url, formats: ["markdown"] } })
        const doc = docFrom(res, ["data"])
        return doc === null ? (res as unknown as HermesWebResult) : normalizeDocument(doc, url)
      }
      if (row!.name === "keenable") {
        res = await call(row!, { url: `${row!.baseUrl}/fetch`, method: "POST", headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" }, body: { url } })
        const doc = docFrom(res, ["results", "document", "data"])
        return doc === null ? (res as unknown as HermesWebResult) : normalizeDocument(doc, url)
      }
      if (row!.name === "parallel") {
        res = await call(row!, { url: `${row!.baseUrl}/v1beta/extract`, method: "POST", headers: { "x-api-key": secret, "Content-Type": "application/json" }, body: { urls: [url] } })
        const doc = docFrom(res, ["results"])
        return doc === null ? (res as unknown as HermesWebResult) : normalizeDocument(doc, url)
      }
      if (row!.name === "perplexity") {
        res = await call(row!, { url: `${row!.baseUrl}/sdk/content/snippets`, method: "POST", headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" }, body: { urls: [url] } })
        const doc = docFrom(res, ["results", "snippets"])
        return doc === null ? (res as unknown as HermesWebResult) : normalizeDocument(doc, url)
      }
      // tavily
      res = await call(row!, { url: `${deps.providerUrls?.["tavily"] ?? row!.baseUrl}/extract`, method: "POST", headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" }, body: { urls: [url] } })
      const doc = docFrom(res, ["results"])
      return doc === null ? (res as unknown as HermesWebResult) : normalizeDocument(doc, url)
    }

    function docFrom(res: HermesHttpResponse | HermesWebResult, keys: readonly string[]): Record<string, unknown> | null {
      if (!isRecord(res) || res["success"] === false) return null
      const json = (res as unknown as HermesHttpResponse).json
      if (!isRecord(json)) return null
      for (const key of keys) {
        const value = json[key]
        if (Array.isArray(value) && isRecord(value[0])) return value[0]
        if (isRecord(value)) return value
      }
      return isRecord(json) && (str(json["url"]) !== undefined || str(json["content"]) !== undefined || str(json["markdown"]) !== undefined) ? json : null
    }

    function normalizeDocument(doc: Record<string, unknown>, url: string): Record<string, unknown> {
      const contentRaw = str(doc["content"]) ?? str(doc["markdown"]) ?? str(doc["text"]) ?? str(doc["raw_content"]) ?? ""
      const content = contentRaw.slice(0, charLimit)
      return {
        url: str(doc["url"]) ?? url,
        title: str(doc["title"]) ?? "",
        content,
        raw_content: content,
        metadata: isRecord(doc["metadata"]) ? doc["metadata"] : {},
      }
    }

    for (const url of urls) {
      const doc = await extractOne(url)
      if (isRecord(doc) && doc["success"] === false) return doc as unknown as HermesWebResult
      // Redirect re-check: a final URL different from the request re-passes floors.
      const finalUrl = isRecord(doc) ? str((doc as Record<string, unknown>)["url"]) : undefined
      if (finalUrl !== undefined && finalUrl !== url) {
        const verdict = checkHermesExtractTarget(finalUrl, policy)
        if (!verdict.ok) return refusal(verdict.code, verdict.error, { url: finalUrl })
      }
      if (isRecord(doc)) results.push(doc as Record<string, unknown>)
    }
    return { success: true, results, provider: row.name }
  }

  async function xSearch(args: Record<string, unknown>): Promise<HermesWebResult> {
    const query = str(args["query"])
    if (query === undefined) return refusal("x_search_query_required", "x_search requires a non-empty query string", { provider: "xai" })
    const merged: Record<string, unknown> = { ...args, provider: "xai" }
    const allowedHandles = Array.isArray(args["allowed_x_handles"]) ? args["allowed_x_handles"] : undefined
    const excludedHandles = Array.isArray(args["excluded_x_handles"]) ? args["excluded_x_handles"] : undefined
    if (allowedHandles !== undefined && excludedHandles !== undefined) {
      return refusal("x_search_handles_conflict", "allowed_x_handles and excluded_x_handles are mutually exclusive", { provider: "xai" })
    }
    if (allowedHandles !== undefined) merged["allowed_domains"] = (allowedHandles as unknown[]).slice(0, 5)
    if (excludedHandles !== undefined) merged["excluded_domains"] = (excludedHandles as unknown[]).slice(0, 5)
    return search(merged)
  }

  return { search, extract, xSearch, execute: search, keylessMcpCall }
}

export type HermesWebSearchService = ReturnType<typeof createHermesWebSearchService>

export function parseHermesWebSearchConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) return input as Record<string, unknown>
  return {}
}

/** Services-only microlith: claims zero tools. Backs W5 webSearch/webExtract/xSearch deps. */
export function createHermesWebSearchFeature(deps: HermesWebSearchDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-web-search",
    apiVersion: 1,
    provides: ["hermes-web-search"],
    configSchema: { parse: parseHermesWebSearchConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const service = createHermesWebSearchService(deps)
      ctx.services.set("hermes-web-search-service", service)
      ctx.services.set("hermes-web-extract-service", service)
      ctx.services.set("hermes-x-search-service", service)
      ctx.log("hermes-web-search ready", { providers: HERMES_WEB_PROVIDERS.length })
      return {}
    },
  })
}
