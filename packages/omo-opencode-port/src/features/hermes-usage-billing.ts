// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` agent/usage_pricing.py (S2-R07:
// canonical usage normalization, cache-write TTL buckets at 1h = 2x,
// served-tier pricing, Decimal money math), usage_gauges.py (S2-R08),
// billing_links.py (S2-R10), nous_rate_guard.py (S2-R17) in
// .omo/plans/omo-opencode-port/research/hermes/02-providers-auth.md
// section 7. No Hermes code copied. No account network calls anywhere
// in this module: pricing reads the injected catalog, never a wire.
//
// Money math is integer microdollars (USD x 1e6) via BigInt decimal
// parsing, so no float rounding ever touches a price. Subscription-
// included usage is costed as included, not invoiced.

import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import { catalogPricingFor, type HermesModelCatalog, type HermesModelPricing } from "./hermes-model-catalog.ts"

export interface HermesUsageRecord {
  profileId: string
  modelId: string
  accountRef?: string
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  /** Cache-write tokens at the 5-minute TTL (1x) and 1-hour TTL (2x) buckets. */
  cacheWrite5mTokens: number
  cacheWrite1hTokens: number
  /** Service tier as served (fast/flex), when the provider reported one. */
  serviceTier?: string
  atMs?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function tokenCount(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value)
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value)
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed)
  }
  return 0
}

/**
 * Canonical usage normalization (S2-R07) across the Anthropic, Codex,
 * and chat-completions shapes. Account identity rides as a ref/label
 * only; raw provider payloads are never retained.
 */
export function normalizeHermesUsageRecord(
  raw: unknown,
  context: { profileId: string; modelId: string; accountRef?: string; atMs?: number; serviceTier?: string },
): HermesUsageRecord {
  const record: Record<string, unknown> = isRecord(raw) ? raw : {}
  const usage = isRecord(record["usage"]) ? record["usage"] : record
  const promptDetails = isRecord(usage["prompt_tokens_details"]) ? usage["prompt_tokens_details"] : {}
  const cacheCreation = isRecord(usage["cache_creation"]) ? usage["cache_creation"] : {}
  const cacheWriteTotal =
    tokenCount(usage["cache_creation_input_tokens"]) || tokenCount(cacheCreation["ephemeral_5m_input_tokens"]) + tokenCount(cacheCreation["ephemeral_1h_input_tokens"])
  const write1h = tokenCount(cacheCreation["ephemeral_1h_input_tokens"])
  const write5m = tokenCount(cacheCreation["ephemeral_5m_input_tokens"]) ||
    (cacheWriteTotal > write1h ? cacheWriteTotal - write1h : 0)
  const result: HermesUsageRecord = {
    profileId: context.profileId,
    modelId: context.modelId,
    inputTokens: tokenCount(usage["input_tokens"]) || tokenCount(usage["prompt_tokens"]),
    outputTokens: tokenCount(usage["output_tokens"]) || tokenCount(usage["completion_tokens"]),
    cacheReadTokens: tokenCount(usage["cache_read_input_tokens"]) || tokenCount(promptDetails["cached_tokens"]),
    cacheWrite5mTokens: write5m,
    cacheWrite1hTokens: write1h,
  }
  if (context.accountRef !== undefined) result.accountRef = context.accountRef
  const tier = context.serviceTier ?? (typeof usage["service_tier"] === "string" ? usage["service_tier"] : undefined)
  if (tier !== undefined && tier !== "") result.serviceTier = tier
  if (context.atMs !== undefined) result.atMs = context.atMs
  return result
}

// ---------------------------------------------------------------------------
// Decimal money (S2-R07)
// ---------------------------------------------------------------------------

/** Parses a decimal price (number or string, USD per 1M tokens) into integer microdollars-per-1M. Invalid input is 0n. */
export function priceToMicroPer1M(price: number | string | undefined): bigint {
  if (price === undefined) return 0n
  const text = typeof price === "number" ? String(price) : price.trim()
  const match = /^(-?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(text)
  if (match === null) return 0n
  const sign = match[1] === "-" ? -1n : 1n
  const intPart = match[2] ?? ""
  const fracPart = match[3] ?? ""
  const exponent = match[4] !== undefined ? BigInt(match[4]) : 0n
  if (intPart === "" && fracPart === "") return 0n
  const digits = BigInt(`${intPart}${fracPart}` || "0")
  // value = digits x 10^(exponent - fracLen); micro = value x 1e6
  const shift = exponent - BigInt(fracPart.length) + 6n
  let micro: bigint
  if (shift >= 0n) {
    micro = digits * 10n ** shift
  } else {
    micro = digits / 10n ** (-shift)
  }
  return sign * micro
}

function costMicrosForTokens(tokens: number, microPer1M: bigint): bigint {
  if (tokens <= 0 || microPer1M === 0n) return 0n
  return (BigInt(tokens) * microPer1M) / 1_000_000n
}

export interface HermesPricedUsage extends HermesUsageRecord {
  pricing: HermesModelPricing | undefined
  costMicros: bigint
  /** True when the route is subscription-included: costed, but not invoiced (S2-R07). */
  included: boolean
}

/**
 * Prices one record from the catalog. Cache-write 1h tokens price at
 * 2x the write rate; 5m at 1x. A served tier prices as served when
 * the catalog carries tier keys; otherwise the base entry applies.
 */
export function priceHermesUsage(
  record: HermesUsageRecord,
  catalog: HermesModelCatalog | undefined,
  opts: { included?: boolean; tierPricing?: Readonly<Record<string, HermesModelPricing>> } = {},
): HermesPricedUsage {
  const tierPricing = record.serviceTier !== undefined ? opts.tierPricing?.[record.serviceTier] : undefined
  const pricing = tierPricing ?? catalogPricingFor(catalog, record.profileId, record.modelId)
  if (pricing === undefined) {
    return { ...record, pricing: undefined, costMicros: 0n, included: opts.included === true }
  }
  const inputMicro = priceToMicroPer1M(pricing.input)
  const outputMicro = priceToMicroPer1M(pricing.output)
  const cacheReadMicro = priceToMicroPer1M(pricing.cacheRead)
  const cacheWriteMicro = priceToMicroPer1M(pricing.cacheWrite)
  const cost =
    costMicrosForTokens(record.inputTokens, inputMicro) +
    costMicrosForTokens(record.outputTokens, outputMicro) +
    costMicrosForTokens(record.cacheReadTokens, cacheReadMicro) +
    costMicrosForTokens(record.cacheWrite5mTokens, cacheWriteMicro) +
    costMicrosForTokens(record.cacheWrite1hTokens, cacheWriteMicro * 2n)
  return { ...record, pricing, costMicros: cost, included: opts.included === true }
}

/** Formats microdollars as a USD string with a sub-cent threshold: below one cent renders as <$0.01 (S2-R07 formatting rule). */
export function formatHermesUsd(microdollars: bigint): string {
  const negative = microdollars < 0n
  const abs = negative ? -microdollars : microdollars
  if (abs < 10_000n) return negative ? "-<$0.01" : "<$0.01"
  const dollars = abs / 1_000_000n
  const cents = (abs % 1_000_000n) / 10_000n
  return `${negative ? "-" : ""}$${dollars.toString()}.${cents.toString().padStart(2, "0")}`
}

// ---------------------------------------------------------------------------
// Aggregation (per profile/account)
// ---------------------------------------------------------------------------

export interface HermesUsageAggregate {
  key: string
  profileId: string
  accountRef?: string
  records: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  costMicros: bigint
  invoicedMicros: bigint
}

/** Per-(profile, account) aggregation; included usage counts toward cost but never toward invoiced. Pure. */
export function aggregateHermesUsage(priced: readonly HermesPricedUsage[]): HermesUsageAggregate[] {
  const byKey = new Map<string, HermesUsageAggregate>()
  for (const record of priced) {
    const key = `${record.profileId}|${record.accountRef ?? ""}`
    let aggregate = byKey.get(key)
    if (aggregate === undefined) {
      aggregate = {
        key,
        profileId: record.profileId,
        ...(record.accountRef !== undefined ? { accountRef: record.accountRef } : {}),
        records: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costMicros: 0n,
        invoicedMicros: 0n,
      }
      byKey.set(key, aggregate)
    }
    aggregate.records += 1
    aggregate.inputTokens += record.inputTokens
    aggregate.outputTokens += record.outputTokens
    aggregate.cacheReadTokens += record.cacheReadTokens
    aggregate.cacheWriteTokens += record.cacheWrite5mTokens + record.cacheWrite1hTokens
    aggregate.costMicros += record.costMicros
    if (!record.included) aggregate.invoicedMicros += record.costMicros
  }
  return [...byKey.values()].sort((a, b) => a.key.localeCompare(b.key))
}

// ---------------------------------------------------------------------------
// Billing links metadata (S2-R10)
// ---------------------------------------------------------------------------

export interface HermesBillingLink {
  profileId: string
  label: string
  url?: string
  note: string
}

/**
 * Billing recovery links (S2-R10): the Nous route resolves against
 * the configured portal base; other providers resolve per-provider
 * when a link is configured. No URL is invented without a base.
 */
export function hermesBillingLinkFor(profileId: string, opts: { portalBaseUrl?: string; configuredLinks?: Readonly<Record<string, string>> } = {}): HermesBillingLink {
  const configured = opts.configuredLinks?.[profileId]
  if (configured !== undefined && configured !== "") {
    return { profileId, label: "billing", url: configured, note: "provider-configured billing link" }
  }
  if (profileId === "nous") {
    if (opts.portalBaseUrl !== undefined && opts.portalBaseUrl !== "") {
      return { profileId, label: "Nous billing", url: `${opts.portalBaseUrl.replace(/\/+$/, "")}/billing`, note: "Nous Portal billing over the configured portal base" }
    }
    return { profileId, label: "Nous billing", note: "configure the Nous portal base url to resolve the billing link" }
  }
  return { profileId, label: "billing", note: "no billing link configured for this provider" }
}

// ---------------------------------------------------------------------------
// Usage gauges (S2-R08)
// ---------------------------------------------------------------------------

export interface HermesUsageGauge {
  scope: "all" | "top_tier" | string
  remainingPercent?: number
  label?: string
}

/** Binding gauge (S2-R08): the tightest `all`-scope gauge binds every model; top_tier only binds top-tier models. Pure. */
export function bindingHermesGauge(
  gauges: readonly HermesUsageGauge[],
  opts: { topTierModel?: boolean } = {},
): HermesUsageGauge | undefined {
  const applicable = gauges.filter((gauge) => {
    if (gauge.remainingPercent === undefined) return false
    if (gauge.scope === "all") return true
    if (gauge.scope === "top_tier") return opts.topTierModel === true
    return true
  })
  if (applicable.length === 0) return undefined
  return applicable.reduce((tightest, gauge) => ((gauge.remainingPercent ?? 100) < (tightest.remainingPercent ?? 100) ? gauge : tightest))
}

// ---------------------------------------------------------------------------
// Nous rate guard (S2-R17)
// ---------------------------------------------------------------------------

export type NousRateGuardReason = "genuine" | "welcome"

export interface NousRateGuardState {
  blockedUntilMs?: number
  reason?: NousRateGuardReason
  updatedAtMs?: number
}

/** Parses a persisted rate-guard record tolerantly; anything malformed is an empty (unblocked) state. */
export function parseNousRateGuardState(raw: unknown): NousRateGuardState {
  if (!isRecord(raw)) return {}
  const state: NousRateGuardState = {}
  if (typeof raw["blockedUntilMs"] === "number" && Number.isFinite(raw["blockedUntilMs"])) state.blockedUntilMs = raw["blockedUntilMs"]
  if (raw["reason"] === "genuine" || raw["reason"] === "welcome") state.reason = raw["reason"]
  if (typeof raw["updatedAtMs"] === "number" && Number.isFinite(raw["updatedAtMs"])) state.updatedAtMs = raw["updatedAtMs"]
  return state
}

/**
 * Rate-guard update after a 429 (S2-R17): genuine waits parse the
 * provider reset; welcome-trial waits keep their own reason so
 * surfaces can render upgrade copy instead of a generic block. Pure.
 */
export function nousRateGuardAfter429(
  _state: NousRateGuardState,
  input: { resetAtMs?: number; welcomeTrial?: boolean; nowMs: number },
): NousRateGuardState {
  const reason: NousRateGuardReason = input.welcomeTrial === true ? "welcome" : "genuine"
  return {
    ...(input.resetAtMs !== undefined ? { blockedUntilMs: input.resetAtMs } : {}),
    reason,
    updatedAtMs: input.nowMs,
  }
}

export function nousRateGuardAllows(state: NousRateGuardState, nowMs: number): boolean {
  return state.blockedUntilMs === undefined || state.blockedUntilMs <= nowMs
}

/** Free-plan upgrade clearing (S2-R17): an upgraded account's guard lifts immediately. */
export function clearNousRateGuardOnUpgrade(state: NousRateGuardState, input: { upgraded: boolean; nowMs: number }): NousRateGuardState {
  if (!input.upgraded) return { ...state }
  return { updatedAtMs: input.nowMs }
}

// ---------------------------------------------------------------------------
// Account-usage fetchers (R11-R15)
// Source behavior: `hermes-agent` agent/account_usage.py (Codex wham
// usage windows labeled by published duration, Anthropic OAuth usage
// windows with fraction scaling and model-scoped weeks, OpenRouter
// credits + key quota), agent/account_usage_nous.py (portal account:
// subscription gauge, top-up credits, usage_window gauges in basis
// points), agent/account_usage_cache.py (REFRESH_AFTER_S=120 reuse
// window, per-account slots, single-flight refresh). All network runs
// over the injected fetcher; the bearer travels only in headers.
// ---------------------------------------------------------------------------

export interface HermesUsageFetchRequest {
  url: string
  method: "GET" | "POST"
  headers: Record<string, string>
  body?: string
}

export type HermesUsageFetcher = (
  req: HermesUsageFetchRequest,
) => Promise<{ status: number; body?: unknown; text?: string }>

export interface HermesAccountUsageWindow {
  label: string
  usedPercent?: number
  resetAtMs?: number
  detail?: string
  scope: "account" | "model"
}

export interface HermesAccountCredits {
  balance?: number
  unlimited?: boolean
  remaining?: number
  limit?: number
}

export interface HermesAccountUsage {
  provider: string
  plan?: string
  windows: HermesAccountUsageWindow[]
  credits?: HermesAccountCredits
  details: string[]
  raw: unknown
  fetchedAtMs: number
  identity?: string
  unavailableReason?: string
}

export type HermesAccountUsageResult =
  | { ok: true; usage: HermesAccountUsage }
  | { ok: false; code: "missing_credential" | "http_error" | "network_error" | "malformed_response" | "unknown_provider"; error: string; hint: string }

function usageRefuse(code: Extract<HermesAccountUsageResult, { ok: false }>["code"], error: string, hint: string): HermesAccountUsageResult {
  return { ok: false, code, error, hint }
}

function numValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function resetAtMsOf(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value > 10_000_000_000 ? value : value * 1000
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
    const asNum = Number(value)
    if (Number.isFinite(asNum) && asNum > 0) return asNum > 10_000_000_000 ? asNum : asNum * 1000
  }
  return undefined
}

function titleCaseSlug(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim() === "") return undefined
  return value
    .trim()
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1).toLowerCase()}`)
    .join(" ")
}

const CODEX_LABELS_BY_SECONDS: Readonly<Record<number, string>> = { 18000: "Session", 604800: "Weekly" }

function codexWindowRows(rateLimit: Record<string, unknown>): HermesAccountUsageWindow[] {
  const positional: Array<[string, string]> = [
    ["primary_window", "Session"],
    ["secondary_window", "Weekly"],
  ]
  const windows: HermesAccountUsageWindow[] = []
  for (const [key, fallback] of positional) {
    const win = isRecord(rateLimit[key]) ? rateLimit[key] : {}
    const used = numValue(win["used_percent"])
    if (used === undefined) continue
    const seconds = numValue(win["limit_window_seconds"])
    const label = seconds !== undefined ? (CODEX_LABELS_BY_SECONDS[seconds] ?? fallback) : fallback
    const reset = resetAtMsOf(win["reset_at"])
    windows.push({ label, usedPercent: used, ...(reset !== undefined ? { resetAtMs: reset } : {}), scope: "account" })
  }
  return windows
}

/** Codex usage endpoint split: /backend-api bases use /wham/usage, everything else /api/codex/usage. */
export function codexAccountUsageUrl(baseUrl: string | undefined): string {
  const normalized = (baseUrl ?? "").replace(/\/+$/, "") || "https://chatgpt.com/backend-api"
  return normalized.includes("/backend-api") ? `${normalized}/wham/usage` : `${normalized}/api/codex/usage`
}

export interface HermesAccountUsageDeps {
  token?: string
  baseUrl?: string
  /** ChatGPT account id header for Codex-shaped usage endpoints. */
  accountId?: string
  nowMs?: () => number
}

async function fetchCodexAccountUsage(
  fetcher: HermesUsageFetcher,
  deps: HermesAccountUsageDeps,
): Promise<HermesAccountUsageResult> {
  const token = (deps.token ?? "").trim()
  if (token === "") {
    return usageRefuse("missing_credential", "codex account usage refused: no bearer resolved", "Resolve the openai-codex credential ref and pass the value in deps.token; it is sent only as a header.")
  }
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: "application/json" }
  if (deps.accountId !== undefined && deps.accountId !== "") headers["ChatGPT-Account-Id"] = deps.accountId
  let resp: Awaited<ReturnType<HermesUsageFetcher>>
  try {
    resp = await fetcher({ url: codexAccountUsageUrl(deps.baseUrl), method: "GET", headers })
  } catch {
    return usageRefuse("network_error", "codex account usage fetch failed: network error", "Check connectivity and retry; the last reading stays available from the cache.")
  }
  if (resp.status !== 200) {
    return usageRefuse("http_error", `codex account usage fetch failed: http_${resp.status}`, "A 401 means the grant rotated; refresh once and retry. Other statuses keep the cached reading.")
  }
  if (!isRecord(resp.body)) {
    return usageRefuse("malformed_response", "codex account usage refused: response is malformed", "Retry later; a malformed body proves nothing about the windows.")
  }
  const payload = resp.body
  const rateLimit = isRecord(payload["rate_limit"]) ? payload["rate_limit"] : {}
  const details: string[] = []
  const resets = payload["rate_limit_reset_credits"]
  const banked = isRecord(resets) && typeof resets["available_count"] === "number" ? resets["available_count"] : 0
  if (banked > 0) details.push(`You have ${banked} reset${banked === 1 ? "" : "s"} banked - use /usage reset to activate`)
  const creditsRaw = isRecord(payload["credits"]) ? payload["credits"] : {}
  const credits: HermesAccountCredits = {}
  const balance = numValue(creditsRaw["balance"])
  if (balance !== undefined) {
    credits.balance = balance
    details.push(`Credits balance: $${balance.toFixed(2)}`)
  } else if (creditsRaw["has_credits"] === true && creditsRaw["unlimited"] === true) {
    credits.unlimited = true
    details.push("Credits balance: unlimited")
  }
  const plan = titleCaseSlug(payload["plan_type"])
  const usage: HermesAccountUsage = {
    provider: "openai-codex",
    ...(plan !== undefined ? { plan } : {}),
    windows: codexWindowRows(rateLimit),
    ...(Object.keys(credits).length > 0 ? { credits } : {}),
    details,
    raw: payload,
    fetchedAtMs: (deps.nowMs ?? Date.now)(),
  }
  return { ok: true, usage }
}

const ANTHROPIC_USAGE_WINDOWS: Array<[string, string, "account" | "model"]> = [
  ["five_hour", "Current session", "account"],
  ["seven_day", "Current week", "account"],
  ["seven_day_opus", "Opus week", "model"],
  ["seven_day_sonnet", "Sonnet week", "model"],
]

async function fetchAnthropicAccountUsage(
  fetcher: HermesUsageFetcher,
  deps: HermesAccountUsageDeps,
): Promise<HermesAccountUsageResult> {
  const token = (deps.token ?? "").trim()
  if (token === "") {
    return usageRefuse("missing_credential", "anthropic account usage refused: no bearer resolved", "Resolve the anthropic credential ref and pass the value in deps.token.")
  }
  const fetchedAtMs = (deps.nowMs ?? Date.now)()
  if (!token.startsWith("sk-ant-oat")) {
    return {
      ok: true,
      usage: {
        provider: "anthropic",
        windows: [],
        details: [],
        raw: undefined,
        fetchedAtMs,
        unavailableReason: "Anthropic account limits are only available for OAuth-backed Claude accounts.",
      },
    }
  }
  let resp: Awaited<ReturnType<HermesUsageFetcher>>
  try {
    resp = await fetcher({
      url: "https://api.anthropic.com/api/oauth/usage",
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "Content-Type": "application/json",
        "anthropic-beta": "oauth-2025-04-20",
        "User-Agent": "claude-code/2.1.0",
      },
    })
  } catch {
    return usageRefuse("network_error", "anthropic account usage fetch failed: network error", "Check connectivity and retry.")
  }
  if (resp.status !== 200) {
    return usageRefuse("http_error", `anthropic account usage fetch failed: http_${resp.status}`, "A 401 means the OAuth grant rotated; refresh once and retry.")
  }
  if (!isRecord(resp.body)) {
    return usageRefuse("malformed_response", "anthropic account usage refused: response is malformed", "Retry later.")
  }
  const payload = resp.body
  const windows: HermesAccountUsageWindow[] = []
  for (const [key, label, scope] of ANTHROPIC_USAGE_WINDOWS) {
    const win = isRecord(payload[key]) ? payload[key] : {}
    const usedRaw = numValue(win["utilization"])
    if (usedRaw === undefined) continue
    const usedPercent = usedRaw <= 1 ? usedRaw * 100 : usedRaw
    const reset = resetAtMsOf(win["resets_at"])
    windows.push({ label, usedPercent, ...(reset !== undefined ? { resetAtMs: reset } : {}), scope })
  }
  const details: string[] = []
  const extra = isRecord(payload["extra_usage"]) ? payload["extra_usage"] : {}
  const usedCredits = numValue(extra["used_credits"])
  const monthlyLimit = numValue(extra["monthly_limit"])
  if (extra["is_enabled"] === true && usedCredits !== undefined && monthlyLimit !== undefined) {
    details.push(`Extra usage: ${usedCredits.toFixed(2)} / ${monthlyLimit.toFixed(2)} ${String(extra["currency"] ?? "USD")}`)
  }
  return { ok: true, usage: { provider: "anthropic", windows, details, raw: payload, fetchedAtMs } }
}

async function fetchOpenRouterAccountUsage(
  fetcher: HermesUsageFetcher,
  deps: HermesAccountUsageDeps,
): Promise<HermesAccountUsageResult> {
  const token = (deps.token ?? "").trim()
  if (token === "") {
    return usageRefuse("missing_credential", "openrouter account usage refused: no bearer resolved", "Resolve the openrouter credential ref and pass the value in deps.token.")
  }
  const base = (deps.baseUrl ?? "https://openrouter.ai/api/v1").replace(/\/+$/, "")
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" }
  const fetchedAtMs = (deps.nowMs ?? Date.now)()
  let creditsResp: Awaited<ReturnType<HermesUsageFetcher>>
  try {
    creditsResp = await fetcher({ url: `${base}/credits`, method: "GET", headers })
  } catch {
    return usageRefuse("network_error", "openrouter account usage fetch failed: network error", "Check connectivity and retry.")
  }
  if (creditsResp.status !== 200 || !isRecord(creditsResp.body)) {
    return usageRefuse("http_error", `openrouter account usage fetch failed: http_${creditsResp.status}`, "Check the credential and retry.")
  }
  const creditsData = isRecord(creditsResp.body["data"]) ? creditsResp.body["data"] : {}
  const balance = (numValue(creditsData["total_credits"]) ?? 0) - (numValue(creditsData["total_usage"]) ?? 0)
  const details = [`Credits balance: $${Math.max(0, balance).toFixed(2)}`]
  let keyData: Record<string, unknown> = {}
  try {
    const keyResp = await fetcher({ url: `${base}/key`, method: "GET", headers })
    if (keyResp.status === 200 && isRecord(keyResp.body) && isRecord(keyResp.body["data"])) keyData = keyResp.body["data"]
  } catch {
    keyData = {}
  }
  const windows: HermesAccountUsageWindow[] = []
  const limit = numValue(keyData["limit"])
  const remaining = numValue(keyData["limit_remaining"])
  if (limit !== undefined && limit > 0 && remaining !== undefined && remaining >= 0 && remaining <= limit) {
    const percent = ((limit - remaining) / limit) * 100
    const parts = [`$${remaining.toFixed(2)} of $${limit.toFixed(2)} remaining`]
    const resetText = typeof keyData["limit_reset"] === "string" ? keyData["limit_reset"] : ""
    if (resetText !== "") parts.push(`resets ${resetText}`)
    windows.push({ label: "API key quota", usedPercent: percent, detail: parts.join(" - "), scope: "account" })
  }
  return {
    ok: true,
    usage: { provider: "openrouter", windows, credits: { balance: Math.max(0, balance) }, details, raw: creditsResp.body, fetchedAtMs },
  }
}

/**
 * Nous portal account usage (R15): GET /api/oauth/account on the portal
 * base with the stored bearer. The subscription gauge (cap vs remaining)
 * becomes a Subscription window; usage_window gauges arrive in basis
 * points and become percent windows. Failures refuse with sanitized
 * codes; the bearer never appears in the result.
 */
export async function nousAccountUsage(
  fetcher: HermesUsageFetcher,
  deps: HermesAccountUsageDeps & { portalBaseUrl?: string },
): Promise<HermesAccountUsageResult> {
  const token = (deps.token ?? "").trim()
  if (token === "") {
    return usageRefuse("missing_credential", "nous account usage refused: no bearer resolved for the nous portal", "Sign in (hermes login nous) and resolve the stored token ref; it is sent only as a header.")
  }
  const portal = deps.portalBaseUrl ?? deps.baseUrl
  if (portal === undefined || portal === "") {
    return usageRefuse("missing_credential", "nous account usage refused: no portal base URL configured", "Configure the Nous portal base URL (nous.portal_base_url or NOUS_PORTAL_BASE_URL) and retry.")
  }
  const base = portal.replace(/\/+$/, "")
  let resp: Awaited<ReturnType<HermesUsageFetcher>>
  try {
    resp = await fetcher({ url: `${base}/api/oauth/account`, method: "GET", headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } })
  } catch {
    return usageRefuse("network_error", "nous account usage fetch failed: network error", "Check connectivity and retry; the cached reading stays available.")
  }
  if (resp.status !== 200) {
    return usageRefuse("http_error", `nous account usage fetch failed: http_${resp.status}`, "A 401 means the stored login expired; sign in again with hermes login nous.")
  }
  if (!isRecord(resp.body)) {
    return usageRefuse("malformed_response", "nous account usage refused: response is malformed", "Retry later.")
  }
  const payload = resp.body
  const windows: HermesAccountUsageWindow[] = []
  const details: string[] = []
  const credits: HermesAccountCredits = {}
  const sub = isRecord(payload["subscription"]) ? payload["subscription"] : {}
  const access = isRecord(payload["paid_service_access_info"]) ? payload["paid_service_access_info"] : {}
  const uw = isRecord(payload["usage_window"]) ? payload["usage_window"] : undefined
  if (uw !== undefined && Array.isArray(uw["gauges"])) {
    for (const gauge of uw["gauges"]) {
      if (!isRecord(gauge)) continue
      const bp = gauge["used_bp"]
      if (typeof bp !== "number" || !Number.isFinite(bp)) continue
      const percent = Math.max(0, Math.min(100, (bp / 10_000) * 100))
      const label = typeof gauge["title"] === "string" && gauge["title"] !== "" ? gauge["title"] : typeof gauge["label"] === "string" ? gauge["label"] : "Usage"
      const reset = resetAtMsOf(gauge["resets_at_ms"] ?? gauge["reset_at"])
      windows.push({ label, usedPercent: percent, ...(reset !== undefined ? { resetAtMs: reset } : {}), scope: gauge["scope"] === "top_tier" ? "model" : "account" })
    }
  }
  if (windows.length === 0) {
    const cap = numValue(sub["monthly_credits"])
    const remaining = numValue(sub["credits_remaining"])
    if (cap !== undefined && cap > 0 && remaining !== undefined && remaining <= cap) {
      const percent = Math.max(0, Math.min(100, ((cap - remaining) / cap) * 100))
      windows.push({ label: "Subscription", usedPercent: percent, detail: `$${remaining.toFixed(2)} of $${cap.toFixed(2)} left`, scope: "account" })
      credits.remaining = remaining
      credits.limit = cap
    }
  }
  for (const [field, label] of [
    ["subscription_credits_remaining", "Subscription credits"],
    ["purchased_credits_remaining", "Top-up credits"],
    ["total_usable_credits", "Total usable"],
  ] as const) {
    const value = numValue(access[field])
    if (value !== undefined) details.push(`${label}: $${value.toFixed(2)}`)
  }
  const topup = numValue(access["purchased_credits_remaining"])
  if (topup !== undefined && credits.balance === undefined) credits.balance = topup
  const plan = typeof sub["plan"] === "string" && sub["plan"] !== "" ? sub["plan"] : titleCaseSlug(payload["plan"])
  const usage: HermesAccountUsage = {
    provider: "nous",
    ...(plan !== undefined ? { plan } : {}),
    windows,
    ...(Object.keys(credits).length > 0 ? { credits } : {}),
    details,
    raw: payload,
    fetchedAtMs: (deps.nowMs ?? Date.now)(),
  }
  return { ok: true, usage }
}

/**
 * Normalized account-usage fetch (R11-R14): dispatches per provider
 * profile over the injected fetcher. Unknown profiles refuse honestly
 * instead of guessing an endpoint.
 */
export async function fetchAccountUsage(
  fetcher: HermesUsageFetcher,
  profileId: string,
  deps: HermesAccountUsageDeps = {},
): Promise<HermesAccountUsageResult> {
  switch (profileId) {
    case "openai-codex":
      return fetchCodexAccountUsage(fetcher, deps)
    case "anthropic":
      return fetchAnthropicAccountUsage(fetcher, deps)
    case "openrouter":
      return fetchOpenRouterAccountUsage(fetcher, deps)
    case "nous":
      return nousAccountUsage(fetcher, deps)
    default:
      return usageRefuse("unknown_provider", `account usage refused: no fetcher for profile ${profileId}`, "This profile has no account-usage endpoint; usage stays unknown instead of guessed.")
  }
}

export interface HermesBillingView {
  plan: string | undefined
  links: { manage?: string; upgrade?: string }
  windows: HermesAccountUsageWindow[]
}

/** Billing view (R13): plan, manage/upgrade links against the portal base, and the windows as fetched. */
export function billingView(usage: HermesAccountUsage, opts: { portalBaseUrl?: string } = {}): HermesBillingView {
  const view: HermesBillingView = { plan: usage.plan, links: {}, windows: usage.windows }
  const portal = opts.portalBaseUrl
  if (portal !== undefined && portal !== "") {
    const base = portal.replace(/\/+$/, "")
    view.links.manage = `${base}/billing`
    view.links.upgrade = `${base}/billing`
  }
  return view
}

export interface HermesUsageBar {
  label: string
  used: number
  limit: number
  percent: number
  resetAtMs?: number
}

/** Ordered usage bars: one per window (percent of a 100-point window), preserving server order. */
export function usageBars(usage: HermesAccountUsage): HermesUsageBar[] {
  const bars: HermesUsageBar[] = []
  for (const win of usage.windows) {
    if (win.usedPercent === undefined) continue
    bars.push({
      label: win.label,
      used: win.usedPercent,
      limit: 100,
      percent: win.usedPercent,
      ...(win.resetAtMs !== undefined ? { resetAtMs: win.resetAtMs } : {}),
    })
  }
  if (usage.credits?.remaining !== undefined && usage.credits.limit !== undefined && usage.credits.limit > 0) {
    const used = Math.max(0, usage.credits.limit - usage.credits.remaining)
    bars.push({ label: "Subscription credits", used, limit: usage.credits.limit, percent: (used / usage.credits.limit) * 100 })
  }
  return bars
}

// ---------------------------------------------------------------------------
// Account-usage cache (R14): TTL reuse + single-flight per slot key
// ---------------------------------------------------------------------------

export const ACCOUNT_USAGE_REFRESH_AFTER_MS = 120_000

export interface HermesAccountUsageCache {
  /** Fresh cached reading within the TTL, else load (concurrent callers share one in-flight load). */
  fetch<T>(key: string, loader: () => Promise<T>): Promise<T>
  cached<T>(key: string): T | undefined
  remember<T>(key: string, value: T): void
  clear(key?: string): void
}

export function createHermesAccountUsageCache(
  deps: { nowMs?: () => number; ttlMs?: number } = {},
): HermesAccountUsageCache {
  const now = deps.nowMs ?? Date.now
  const ttlMs = deps.ttlMs ?? ACCOUNT_USAGE_REFRESH_AFTER_MS
  const fresh = new Map<string, { value: unknown; atMs: number }>()
  const inflight = new Map<string, Promise<unknown>>()
  return {
    async fetch(key, loader) {
      const hit = fresh.get(key)
      if (hit !== undefined && now() - hit.atMs < ttlMs) return hit.value as never
      const pending = inflight.get(key)
      if (pending !== undefined) return pending as Promise<never>
      const run = (async () => {
        const value = await loader()
        fresh.set(key, { value, atMs: now() })
        return value
      })()
      inflight.set(key, run)
      try {
        return (await run) as never
      } finally {
        inflight.delete(key)
      }
    },
    cached(key) {
      const hit = fresh.get(key)
      if (hit === undefined) return undefined
      return now() - hit.atMs < ttlMs ? (hit.value as never) : undefined
    },
    remember(key, value) {
      fresh.set(key, { value, atMs: now() })
    },
    clear(key) {
      if (key === undefined) fresh.clear()
      else fresh.delete(key)
    },
  }
}

/** Shared default cache instance (120s reuse window, single-flight per key). */
export const hermesAccountUsageCache: HermesAccountUsageCache = createHermesAccountUsageCache()

export function parseHermesUsageBillingConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    return input as Record<string, unknown>
  }
  return {}
}

/**
 * hermes-usage-billing microlith (services-only, zero tools this
 * wave). Provides `hermes-usage-billing`: the pure usage/pricing/
 * aggregation core, billing-link metadata, gauges, and the Nous
 * rate-guard state semantics. No account network calls.
 */
export function createHermesUsageBillingFeature(): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-usage-billing",
    apiVersion: 1,
    provides: ["hermes-usage-billing"],
    configSchema: { parse: parseHermesUsageBillingConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const service = {
        normalizeUsage: normalizeHermesUsageRecord,
        priceUsage: priceHermesUsage,
        aggregate: aggregateHermesUsage,
        formatUsd: formatHermesUsd,
        billingLinkFor: hermesBillingLinkFor,
        bindingGauge: bindingHermesGauge,
        parseRateGuard: parseNousRateGuardState,
        rateGuardAfter429: nousRateGuardAfter429,
        rateGuardAllows: nousRateGuardAllows,
        clearRateGuardOnUpgrade: clearNousRateGuardOnUpgrade,
        fetchAccountUsage,
        nousAccountUsage,
        billingView,
        usageBars,
        accountUsageCache: hermesAccountUsageCache,
        createAccountUsageCache: createHermesAccountUsageCache,
      }
      ctx.services.set("hermes-usage-billing", service)
      ctx.log("hermes-usage-billing ready", {})
      return {}
    },
  })
}
