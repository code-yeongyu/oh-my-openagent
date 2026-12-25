// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` agent/anthropic_endpoints.py (endpoint-family
// predicates for Anthropic-compatible base URLs: MiniMax, Kimi/Moonshot,
// DeepSeek, OpenCode, Azure AI Foundry, Nous Portal, Bedrock, Vertex),
// agent/anthropic_thinking_policy.py (thinking-replay route selection and
// Claude prior-thinking retention policy), and utils/urls.py
// (`_parse_base_url`, `base_url_hostname`, `base_url_host_matches`).
// No Hermes code copied. Pure functions: no I/O, SDK, env reads, or
// credentials. `NOUS_INFERENCE_BASE_URL` is an injected parameter here
// (Hermes reads the env in `hermes_cli.auth._nous_inference_env_override`).

export interface HermesEndpointOptions {
  /** Operator base-URL override for the Nous Portal (Hermes: NOUS_INFERENCE_BASE_URL). */
  nousOverrideBaseUrl?: string
}

const MINIMAX_ANTHROPIC_PREFIXES = ["https://api.minimax.io/anthropic", "https://api.minimaxi.com/anthropic"] as const

const KIMI_FAMILY_MODEL_PREFIXES = [
  "kimi-",
  "kimi_",
  "moonshot-",
  "moonshot_",
  "k1.",
  "k1-",
  "k2.",
  "k2-",
  "k25",
  "k2.5",
  "k3.",
  "k3-",
] as const
const KIMI_FAMILY_EXACT_SLUGS: ReadonlySet<string> = new Set(["k3"])

const DEEPSEEK_THINKING_MODEL_PREFIXES = [
  "deepseek-r",
  "deepseek-v4",
  "deepseek_v4",
  "deepseek-pro",
  "deepseek_pro",
  "deepseek-flash",
  "deepseek_flash",
] as const

interface ParsedBaseUrl {
  hostname: string
  path: string
}

function parseBaseUrl(raw: string): ParsedBaseUrl | null {
  const trimmed = raw.trim()
  if (trimmed === "") return null
  const candidate = trimmed.includes("://") ? trimmed : `//${trimmed}`
  try {
    const parsed = new URL(candidate, "http://placeholder.invalid")
    return {
      hostname: parsed.hostname.toLowerCase().replace(/\.+$/, ""),
      path: parsed.pathname,
    }
  } catch {
    return null
  }
}

/** Lowercased hostname for a base URL, or "" if absent (tolerant of a bare host[:port][/path]). */
export function baseUrlHostname(baseUrl: unknown): string {
  if (baseUrl === null || baseUrl === undefined) return ""
  const parsed = parseBaseUrl(String(baseUrl))
  return parsed === null ? "" : parsed.hostname
}

/** True when the base URL hostname is `domain` or a subdomain of `domain` (hostname match only). */
export function baseUrlHostMatches(baseUrl: unknown, domain: unknown): boolean {
  const hostname = baseUrlHostname(baseUrl)
  const domainText = typeof domain === "string" ? domain.trim().toLowerCase().replace(/\.+$/, "") : ""
  return hostname !== "" && domainText !== "" && (hostname === domainText || hostname.endsWith(`.${domainText}`))
}

function normalizeBaseUrlText(baseUrl: unknown): string {
  return baseUrl ? String(baseUrl).trim() : ""
}

function normalizedLower(baseUrl: unknown): string {
  return normalizeBaseUrlText(baseUrl).replace(/\/+$/, "").toLowerCase()
}

function startsWithAny(text: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => text.startsWith(prefix))
}

/** Any non-anthropic.com endpoint (own x-api-key keys; skip OAuth detection). No base URL = direct API. */
export function isThirdPartyAnthropicEndpoint(baseUrl: unknown): boolean {
  const normalized = normalizedLower(baseUrl)
  return normalized !== "" && !normalized.includes("anthropic.com")
}

/** Kimi's /coding endpoint, which requires a claude-code User-Agent. */
export function isKimiCodingEndpoint(baseUrl: unknown): boolean {
  return normalizedLower(baseUrl).startsWith("https://api.kimi.com/coding")
}

/** OpenCode's Zen/Go relay (opencode.ai). */
export function isOpencodeEndpoint(baseUrl: unknown): boolean {
  return baseUrlHostMatches(typeof baseUrl === "string" ? baseUrl : baseUrl ? String(baseUrl) : "", "opencode.ai")
}

/** Kimi / Moonshot family model-name match (vendor prefix stripped, case-insensitive). */
export function modelNameIsKimiFamily(model: unknown): boolean {
  if (typeof model !== "string") return false
  const name = model.trim().toLowerCase().split("/").pop() ?? ""
  return name !== "" && (KIMI_FAMILY_EXACT_SLUGS.has(name) || startsWithAny(name, KIMI_FAMILY_MODEL_PREFIXES))
}

/** Any Kimi / Moonshot Anthropic-Messages endpoint: /coding, Kimi/Moonshot host, or Kimi-family model. */
export function isKimiFamilyEndpoint(baseUrl: unknown, model: unknown = null): boolean {
  const url = typeof baseUrl === "string" ? baseUrl : baseUrl ? String(baseUrl) : ""
  return (
    isKimiCodingEndpoint(baseUrl) ||
    ["api.kimi.com", "moonshot.ai", "moonshot.cn"].some((domain) => baseUrlHostMatches(url, domain)) ||
    modelNameIsKimiFamily(model)
  )
}

/** Known DeepSeek thinking families behind an Anthropic-compatible relay. */
export function modelNameIsDeepseekThinking(model: unknown): boolean {
  if (typeof model !== "string") return false
  const name = model.trim().toLowerCase().split("/").pop() ?? ""
  return name !== "" && startsWithAny(name, DEEPSEEK_THINKING_MODEL_PREFIXES)
}

/** DeepSeek's /anthropic route (pinned to the path so the OpenAI-compatible base URL is not misclassified). */
export function isDeepseekAnthropicEndpoint(baseUrl: unknown): boolean {
  const url = typeof baseUrl === "string" ? baseUrl : baseUrl ? String(baseUrl) : ""
  return baseUrlHostMatches(url, "api.deepseek.com") && normalizedLower(baseUrl).includes("/anthropic")
}

/** Nous Portal's Anthropic Messages route (Bearer JWT, native thinking-signature replay). */
export function isNousPortalEndpoint(baseUrl: unknown, opts: HermesEndpointOptions = {}): boolean {
  const url = typeof baseUrl === "string" ? baseUrl : baseUrl ? String(baseUrl) : ""
  if (baseUrlHostMatches(url, "inference-api.nousresearch.com")) return true
  const override = opts.nousOverrideBaseUrl
  const overrideHost = override ? baseUrlHostname(override) : ""
  return overrideHost !== "" && baseUrlHostname(url) === overrideHost
}

/** Providers needing `Authorization: Bearer` instead of `x-api-key`. */
export function requiresBearerAuth(baseUrl: unknown, opts: HermesEndpointOptions = {}): boolean {
  const normalized = normalizedLower(baseUrl)
  return (
    isNousPortalEndpoint(baseUrl, opts) ||
    startsWithAny(normalized, MINIMAX_ANTHROPIC_PREFIXES) ||
    normalized.includes("azure.com") ||
    baseUrlHostMatches(normalized, "palantirfoundry.com") ||
    baseUrlHostMatches(normalized, "api.commandcode.ai")
  )
}

/** Endpoints that still gate 1M context behind a beta (Azure). */
export function baseUrlNeedsContext1mBeta(baseUrl: unknown): boolean {
  return normalizeBaseUrlText(baseUrl).toLowerCase().includes("azure.com")
}

/** MiniMax's Anthropic-compatible endpoints (reject fine-grained-tool-streaming and context-1m betas). */
export function isMinimaxAnthropicEndpoint(baseUrl: unknown): boolean {
  return startsWithAny(normalizedLower(baseUrl), MINIMAX_ANTHROPIC_PREFIXES)
}

/** Azure-hosted Anthropic Messages endpoints serving `/anthropic` (Foundry and legacy OpenAI hosts). */
export function isAzureAnthropicEndpoint(baseUrl: unknown): boolean {
  const normalized = normalizeBaseUrlText(baseUrl)
  if (normalized === "") return false
  const parsed = parseBaseUrl(normalized)
  if (parsed === null) return false
  const hostPadded = `.${parsed.hostname}.`
  const isAzureHost = hostPadded.includes(".services.ai.azure.") || hostPadded.includes(".openai.azure.")
  return isAzureHost && parsed.path.toLowerCase().includes("/anthropic")
}

/** Amazon Bedrock's runtime host (`bedrock-runtime[-fips].<region>.amazonaws.com[.cn]`, VPC endpoints). */
export function isBedrockRuntimeEndpoint(baseUrl: unknown): boolean {
  const host = baseUrlHostname(typeof baseUrl === "string" ? baseUrl : baseUrl ? String(baseUrl) : "")
  return (
    host.split(".").some((label) => label.startsWith("bedrock-runtime")) &&
    (baseUrlHostMatches(host, "amazonaws.com") || baseUrlHostMatches(host, "amazonaws.com.cn"))
  )
}

/** Vertex AI hosts: global aiplatform.googleapis.com and regional <region>-aiplatform.googleapis.com. */
export function isVertexAiEndpoint(baseUrl: unknown): boolean {
  const host = baseUrlHostname(typeof baseUrl === "string" ? baseUrl : baseUrl ? String(baseUrl) : "")
  return host === "aiplatform.googleapis.com" || host.endsWith("-aiplatform.googleapis.com")
}

/** Cloud platforms serving Claude under Anthropic's own thinking signatures: Bedrock, Vertex, Azure Foundry. */
export function isClaudePlatformEndpoint(baseUrl: unknown): boolean {
  return isBedrockRuntimeEndpoint(baseUrl) || isVertexAiEndpoint(baseUrl) || isAzureAnthropicEndpoint(baseUrl)
}

function isOffAnthropic(baseUrl: unknown, opts: HermesEndpointOptions): boolean {
  return isThirdPartyAnthropicEndpoint(baseUrl) && !isNousPortalEndpoint(baseUrl, opts)
}

/** Routes whose thinking blocks carry signatures the upstream verifies. */
export const SIGNED_REPLAY_ROUTES: ReadonlySet<string> = new Set(["native", "minimax"])

export type AnthropicThinkingRoute = "kimi" | "minimax" | "deepseek" | "native" | "third_party"

/**
 * Which thinking-replay contract an Anthropic Messages request follows. First match wins;
 * an unmatched relay host is `third_party`.
 */
export function anthropicThinkingRoute(baseUrl: unknown, model: unknown, opts: HermesEndpointOptions = {}): AnthropicThinkingRoute {
  if (isKimiFamilyEndpoint(baseUrl, model)) return "kimi"
  if (isMinimaxAnthropicEndpoint(baseUrl)) return "minimax"
  if (isDeepseekAnthropicEndpoint(baseUrl) || (isOffAnthropic(baseUrl, opts) && modelNameIsDeepseekThinking(model))) {
    return "deepseek"
  }
  if (!isOffAnthropic(baseUrl, opts) || isClaudePlatformEndpoint(baseUrl)) return "native"
  return "third_party"
}

const CLAUDE_VERSION_RE = /claude[-_.](opus|sonnet|haiku|fable|mythos)[-_.](\d+)(?:[-_.](\d{1,2})(?=$|[-_.]))?/i
const LAST_TURN_ONLY_RE = /claude[-_.]?3(?!\d)/i
const KEEP_ALL_FROM: Readonly<Record<string, readonly [number, number]>> = {
  opus: [4, 5],
  sonnet: [4, 6],
  haiku: [5, 5],
}

export interface ClaudeFamilyVersion {
  family: string
  major: number
  minor: number
}

/** Parsed (family, major, minor) from a Claude model id, or null when the id names none. */
export function claudeFamilyVersion(model: unknown): ClaudeFamilyVersion | null {
  if (typeof model !== "string") return null
  const match = CLAUDE_VERSION_RE.exec(model.trim())
  if (match === null) return null
  return {
    family: (match[1] ?? "").toLowerCase(),
    major: Number.parseInt(match[2] ?? "0", 10),
    minor: match[3] !== undefined ? Number.parseInt(match[3], 10) : 0,
  }
}

/** Whether Anthropic keeps prior assistant thinking in model-visible context. */
export function modelPreservesPriorThinking(model: unknown): boolean {
  if (typeof model !== "string" || !model.toLowerCase().includes("claude") || LAST_TURN_ONLY_RE.test(model)) return false
  const parsed = claudeFamilyVersion(model)
  if (parsed === null) return true
  const threshold = KEEP_ALL_FROM[parsed.family] ?? [5, 0]
  return parsed.major > threshold[0] || (parsed.major === threshold[0] && parsed.minor >= threshold[1])
}

/** Whether `route` replays signed thinking on assistant turns before the in-flight tool loop. */
export function routeReplaysPriorThinking(route: string, model: unknown): boolean {
  return route === "minimax" || (route === "native" && modelPreservesPriorThinking(model))
}

/** True when the route replays (and the model keeps) signed thinking from earlier turns. */
export function nativeAnthropicPreservesPriorThinking(baseUrl: unknown, model: unknown, opts: HermesEndpointOptions = {}): boolean {
  return routeReplaysPriorThinking(anthropicThinkingRoute(baseUrl, model, opts), model)
}
