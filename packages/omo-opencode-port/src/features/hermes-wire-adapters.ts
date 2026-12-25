// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` agent/anthropic_adapter.py +
// anthropic_{credentials,endpoints,message_convert,thinking_policy,
// thinking_replay}.py (S2-W01..W05), bedrock_adapter.py +
// bedrock_service_tiers.py (S2-W06/W07), vertex_adapter.py (S2-W08),
// azure_identity_adapter.py (S2-W09), gemini_model_family.py +
// gemini_urls.py (S2-W10), codex_responses_adapter.py (S2-W11, headers
// and service tiers live inside that adapter file per the S2 drift
// note). No Hermes code copied; every function here is pure and
// deterministic, and no function accepts or returns a credential value.

import { createHash } from "node:crypto"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import {
  convertMessagesToAnthropic,
  convertToolsToAnthropic,
  normalizeModelName,
} from "./hermes-anthropic-convert.ts"
import {
  anthropicThinkingRoute,
  routeReplaysPriorThinking,
} from "./hermes-anthropic-endpoints.ts"
import {
  outboundImageBlockLimit,
  outboundImageRetireCount,
} from "./hermes-image-eviction.ts"

// ---------------------------------------------------------------------------
// Anthropic thinking replay (S2-W04/W05)
// ---------------------------------------------------------------------------

export interface AnthropicThinkingBlock {
  type: "thinking"
  thinking: string
  signature?: string
}

export interface AnthropicRedactedThinkingBlock {
  type: "redacted_thinking"
  data: string
}

export interface AnthropicTextBlock {
  type: "text"
  text: string
  [key: string]: unknown
}

export type AnthropicContentBlock = AnthropicThinkingBlock | AnthropicRedactedThinkingBlock | AnthropicTextBlock | Record<string, unknown>

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function blockType(block: unknown): string | undefined {
  return isRecord(block) && typeof block["type"] === "string" ? block["type"] : undefined
}

/** Fingerprint of a thinking block for durable signature-rejection suppression (S2-W05). Never contains the block text. */
export function thinkingBlockFingerprint(block: unknown): string | undefined {
  if (blockType(block) !== "thinking" || !isRecord(block)) return undefined
  const thinking = typeof block["thinking"] === "string" ? block["thinking"] : ""
  const signature = typeof block["signature"] === "string" ? block["signature"] : ""
  if (thinking === "" && signature === "") return undefined
  return createHash("sha256").update(`${signature}\n${thinking}`).digest("hex").slice(0, 16)
}

/**
 * Request-side conversion: signed thinking blocks round-trip byte for
 * byte (signature preserved), redacted_thinking stays opaque, and
 * UNSIGNED thinking blocks are stripped (the Messages API rejects
 * replayed thinking without a signature). Blocks whose fingerprint is
 * in `suppress` are dropped even when signed (durable rejection
 * suppression; the canonical history is never mutated, this returns a
 * new array). Non-thinking blocks pass through untouched (shallow
 * copied so the input cannot be mutated through the output).
 */
export function toAnthropicWireBlocks(
  blocks: readonly unknown[],
  opts: { suppress?: ReadonlySet<string> } = {},
): { blocks: AnthropicContentBlock[]; strippedUnsigned: number; suppressed: number } {
  const out: AnthropicContentBlock[] = []
  let strippedUnsigned = 0
  let suppressed = 0
  for (const block of blocks) {
    if (blockType(block) === "thinking") {
      const fingerprint = thinkingBlockFingerprint(block)
      if (fingerprint !== undefined && opts.suppress?.has(fingerprint) === true) {
        suppressed += 1
        continue
      }
      const signature = isRecord(block) && typeof block["signature"] === "string" ? block["signature"] : ""
      if (signature === "") {
        strippedUnsigned += 1
        continue
      }
      out.push({ ...(block as AnthropicThinkingBlock) })
      continue
    }
    if (isRecord(block)) out.push({ ...block } as AnthropicContentBlock)
  }
  return { blocks: out, strippedUnsigned, suppressed }
}

/** Response-side conversion: signed thinking and redacted_thinking are preserved exactly as received. */
export function fromAnthropicWireBlocks(blocks: readonly unknown[]): AnthropicContentBlock[] {
  const out: AnthropicContentBlock[] = []
  for (const block of blocks) {
    if (!isRecord(block)) continue
    if (blockType(block) === "thinking") {
      const signature = typeof block["signature"] === "string" ? block["signature"] : ""
      if (signature === "") continue
    }
    out.push({ ...block } as AnthropicContentBlock)
  }
  return out
}

export interface ClaudeModelVersion {
  family: "opus" | "sonnet" | "haiku" | "fable" | "mythos" | "unknown"
  major?: number
  minor?: number
}

/** Parses a Claude model id into family + version (e.g. claude-opus-4-5, claude-sonnet-4-6, claude-haiku-5-5). */
export function parseClaudeModelVersion(modelId: string): ClaudeModelVersion {
  const lower = modelId.toLowerCase()
  const familyMatch = /claude-(opus|sonnet|haiku|fable|mythos)/.exec(lower)
  if (familyMatch === null) return { family: "unknown" }
  const family = familyMatch[1] as ClaudeModelVersion["family"]
  const rest = lower.slice((familyMatch.index ?? 0) + familyMatch[0].length)
  const versionMatch = /(\d+)(?:[-.](\d+))?/.exec(rest)
  if (versionMatch === null) return { family }
  return {
    family,
    major: Number(versionMatch[1]),
    ...(versionMatch[2] !== undefined ? { minor: Number(versionMatch[2]) } : {}),
  }
}

/**
 * Prior-turn thinking retention (S2-W05): preserved (and billed) on
 * Opus 4.5+, Sonnet 4.6+, Haiku 5.5+, Fable, Mythos; older models strip
 * server-side; unknown ids default to keep so routing never silently
 * drops signed blocks it does not understand.
 */
export function thinkingRetentionForModel(modelId: string): "keep" | "strip" {
  const version = parseClaudeModelVersion(modelId)
  switch (version.family) {
    case "fable":
    case "mythos":
    case "unknown":
      return "keep"
    case "opus":
      return versionAtLeast(version, 4, 5) ? "keep" : "strip"
    case "sonnet":
      return versionAtLeast(version, 4, 6) ? "keep" : "strip"
    case "haiku":
      return versionAtLeast(version, 5, 5) ? "keep" : "strip"
  }
}

function versionAtLeast(version: ClaudeModelVersion, major: number, minor: number): boolean {
  if (version.major === undefined) return false
  if (version.major !== major) return version.major > major
  return (version.minor ?? 0) >= minor
}

// ---------------------------------------------------------------------------
// Anthropic endpoint families + auth style (S2-W01/W03)
// ---------------------------------------------------------------------------

export type AnthropicEndpointFamily =
  | "anthropic"
  | "kimi-coding"
  | "opencode-zen"
  | "deepseek-anthropic"
  | "nous-portal"
  | "minimax"
  | "azure"
  | "bedrock-runtime"
  | "vertex"
  | "unknown"

/** Pure host predicates over a configured base URL (S2-W03). No I/O. */
export function anthropicEndpointFamilyFor(baseUrl: string): AnthropicEndpointFamily {
  let host = ""
  try {
    host = new URL(baseUrl).hostname.toLowerCase()
  } catch {
    return "unknown"
  }
  if (host === "api.anthropic.com" || host.endsWith(".anthropic.com")) return "anthropic"
  if (host.includes("kimi.com") || host.includes("moonshot")) return "kimi-coding"
  if (host === "opencode.ai" || host.endsWith(".opencode.ai")) return "opencode-zen"
  if (host.includes("deepseek")) return "deepseek-anthropic"
  if (host.includes("nousresearch") || host.includes("nous")) return "nous-portal"
  if (host.includes("minimax") || host.includes("minimaxi")) return "minimax"
  if (host.endsWith(".openai.azure.com") || host.includes("azure")) return "azure"
  if (host.startsWith("bedrock-runtime")) return "bedrock-runtime"
  if (host === "aiplatform.googleapis.com" || host.includes("aiplatform")) return "vertex"
  return "unknown"
}

export type AnthropicAuthStyle = "x-api-key" | "bearer"

/**
 * Auth style by credential SHAPE (prefix class only, S2-W01): Console
 * keys (sk-ant-api/-usr/-svc/-admin families) go as x-api-key; OAuth
 * setup tokens (sk-ant-oat) and Claude Code credentials go as Bearer.
 * The input is a shape tag or a key prefix, never a full credential;
 * the return value never echoes the input.
 */
export function anthropicAuthStyleForKeyShape(shape: string): AnthropicAuthStyle {
  const lower = shape.toLowerCase()
  if (lower.startsWith("sk-ant-oat") || lower.includes("oauth")) return "bearer"
  return "x-api-key"
}

// ---------------------------------------------------------------------------
// Credential-file-as-api-key refusal (S2-W08 hardest-row rule)
// ---------------------------------------------------------------------------

export type CredentialFileRefusal =
  | { ok: true }
  | { ok: false; code: "credential_file_as_api_key_refused"; error: string; hint: string }

/**
 * A credentials-file PATH (service-account JSON, ADC file, ~/.aws style
 * paths, file:<path> refs to such files) must never be mistaken for an
 * API key. Refuses path-shaped and file-ref-shaped inputs; plain key
 * prefixes pass. Pure string logic; the input is never echoed.
 */
export function refuseCredentialFileAsApiKey(value: unknown): CredentialFileRefusal {
  if (typeof value !== "string" || value.trim() === "") {
    return { ok: false, code: "credential_file_as_api_key_refused", error: "credential value is empty", hint: "Resolve a bearer through the credential chain instead of passing a file path as a key." }
  }
  const candidate = value.trim()
  const looksLikePath =
    candidate.startsWith("file:") ||
    candidate.startsWith("/") ||
    candidate.startsWith("~/") ||
    candidate.startsWith("~\\") ||
    /^[A-Za-z]:[\\/]/.test(candidate) ||
    candidate.toLowerCase().endsWith(".json") ||
    candidate.toLowerCase().includes("credentials")
  if (looksLikePath) {
    return {
      ok: false,
      code: "credential_file_as_api_key_refused",
      error: "credential file path refused in api-key position",
      hint: "Point the chain at the file (env or config), then mint a short-lived bearer; never send the path itself as a key.",
    }
  }
  return { ok: true }
}

// ---------------------------------------------------------------------------
// Bedrock credential chain + service tiers (S2-W06/W07)
// ---------------------------------------------------------------------------

export type BedrockCredentialSource = "env" | "profile" | "sso" | "instance-metadata"

export interface BedrockChainDeps {
  envPresent?: boolean
  profilePresent?: boolean
  ssoPresent?: boolean
  instanceMetadataPresent?: boolean
}

/**
 * Bedrock credential resolution order (S8): env > profile > SSO >
 * instance metadata. Instance metadata is the floor (IMDS): it is
 * reached only when nothing higher is present, and the chosen source
 * is reported so callers never print ambient credential material.
 */
export function resolveBedrockCredentialChain(deps: BedrockChainDeps): { source: BedrockCredentialSource | "none"; chain: BedrockCredentialSource[] } {
  const chain: BedrockCredentialSource[] = ["env", "profile", "sso", "instance-metadata"]
  if (deps.envPresent === true) return { source: "env", chain }
  if (deps.profilePresent === true) return { source: "profile", chain }
  if (deps.ssoPresent === true) return { source: "sso", chain }
  if (deps.instanceMetadataPresent === true) return { source: "instance-metadata", chain }
  return { source: "none", chain }
}

export type BedrockWire = "converse" | "responses"

/** Documented Bedrock Responses speed tiers (Mantle Sol Ultrafast, us-east-1), kept strictly separate from Converse (S2-W07). */
export const BEDROCK_RESPONSES_SERVICE_TIERS = ["ultrafast"] as const
export const BEDROCK_CONVERSE_SERVICE_TIERS = ["default", "flex", "priority"] as const

/**
 * Resolves a Bedrock service tier for exactly one wire. Support is
 * never inferred from an OpenAI family name or the other wire's enum;
 * an unknown tier for the wire refuses instead of silently rerouting.
 */
export function resolveBedrockServiceTier(
  input: { wire: BedrockWire; requested?: string; modelId?: string; region?: string },
): { ok: true; tier?: string } | { ok: false; code: "unknown_bedrock_service_tier"; error: string; hint: string } {
  if (input.requested === undefined || input.requested === "") return { ok: true }
  const requested = input.requested.toLowerCase()
  const allowed: readonly string[] = input.wire === "responses" ? BEDROCK_RESPONSES_SERVICE_TIERS : BEDROCK_CONVERSE_SERVICE_TIERS
  if (!allowed.includes(requested)) {
    return {
      ok: false,
      code: "unknown_bedrock_service_tier",
      error: `service tier refused for the bedrock ${input.wire} wire`,
      hint: `Use a tier documented for this wire (${allowed.join(", ")}); tiers are never inferred across wires.`,
    }
  }
  return { ok: true, tier: requested }
}

// ---------------------------------------------------------------------------
// Vertex ADC chain (S2-W08)
// ---------------------------------------------------------------------------

export type VertexCredentialSource = "vertex-credentials-env" | "google-application-credentials" | "adc" | "none"

export interface VertexChainDeps {
  /** VERTEX_CREDENTIALS_PATH present (wins). */
  vertexCredentialsPresent?: boolean
  /** GOOGLE_APPLICATION_CREDENTIALS present. */
  googleApplicationCredentialsPresent?: boolean
  adcPresent?: boolean
}

/** Vertex chain: VERTEX_CREDENTIALS_PATH > GOOGLE_APPLICATION_CREDENTIALS > ADC (S2-W08). Paths are configuration; contents are never read here. */
export function resolveVertexCredentialChain(deps: VertexChainDeps): { source: VertexCredentialSource; chain: Exclude<VertexCredentialSource, "none">[] } {
  const chain: Exclude<VertexCredentialSource, "none">[] = ["vertex-credentials-env", "google-application-credentials", "adc"]
  if (deps.vertexCredentialsPresent === true) return { source: "vertex-credentials-env", chain }
  if (deps.googleApplicationCredentialsPresent === true) return { source: "google-application-credentials", chain }
  if (deps.adcPresent === true) return { source: "adc", chain }
  return { source: "none", chain }
}

// ---------------------------------------------------------------------------
// Azure / Entra identity chain (S2-W09)
// ---------------------------------------------------------------------------

export const AZURE_ENTRA_CHAIN = [
  "env-service-principal",
  "workload-identity",
  "managed-identity",
  "vscode",
  "azure-cli",
  "azd",
  "powershell",
  "broker",
] as const

export type AzureEntraStep = (typeof AZURE_ENTRA_CHAIN)[number]

/**
 * DefaultAzureCredential chain order (S2-W09). Returns the selected
 * step plus the full chain; the bearer itself comes from a caller-held
 * zero-arg token-provider callable and is never persisted or returned
 * here.
 */
export function resolveAzureCredentialChain(present: Partial<Record<AzureEntraStep, boolean>>): { source: AzureEntraStep | "none"; chain: readonly AzureEntraStep[] } {
  for (const step of AZURE_ENTRA_CHAIN) {
    if (present[step] === true) return { source: step, chain: AZURE_ENTRA_CHAIN }
  }
  return { source: "none", chain: AZURE_ENTRA_CHAIN }
}

// ---------------------------------------------------------------------------
// Codex Responses headers + service tiers, inside the adapter (S2-W11)
// ---------------------------------------------------------------------------

export const CODEX_RESPONSES_SERVICE_TIERS = ["auto", "default", "flex", "priority"] as const

export type CodexServiceTierResult =
  | { ok: true; tier?: string; headers: Record<string, string> }
  | { ok: false; code: "unknown_codex_service_tier"; error: string; hint: string }
  | { ok: false; code: "cross_origin_redirect_refused"; error: string; hint: string }

/**
 * Codex Responses request shaping (S2-W11): service-tier validation
 * and headers live in the adapter, and credentialed requests never
 * follow a cross-origin redirect (S2-W01 rule applied to Responses
 * hosts). Pure; no credential material is accepted or returned.
 */
export function buildCodexResponsesRequest(input: {
  serviceTier?: string
  redirectToHost?: string
  originHost?: string
}): CodexServiceTierResult {
  if (
    input.redirectToHost !== undefined &&
    input.originHost !== undefined &&
    input.redirectToHost.toLowerCase() !== input.originHost.toLowerCase()
  ) {
    return {
      ok: false,
      code: "cross_origin_redirect_refused",
      error: "cross-origin redirect refused for a credentialed request",
      hint: "Retry against the origin host; credentials never follow a host change.",
    }
  }
  const headers: Record<string, string> = {}
  if (input.serviceTier !== undefined && input.serviceTier !== "") {
    const tier = input.serviceTier.toLowerCase()
    if (!(CODEX_RESPONSES_SERVICE_TIERS as readonly string[]).includes(tier)) {
      return {
        ok: false,
        code: "unknown_codex_service_tier",
        error: "service tier refused for codex responses",
        hint: `Use one of: ${CODEX_RESPONSES_SERVICE_TIERS.join(", ")}.`,
      }
    }
    headers["service-tier"] = tier
    return { ok: true, tier, headers }
  }
  return { ok: true, headers }
}

// ---------------------------------------------------------------------------
// Gemini family + URL helpers (S2-W10)
// ---------------------------------------------------------------------------

export interface GeminiFamilyInfo {
  family: "gemini"
  version?: string
  tier?: string
  modelId: string
}

/** Parses a Gemini model id (gemini-2.5-pro, gemini-2.0-flash-001, ...). Pure. */
export function geminiModelFamily(modelId: string): GeminiFamilyInfo {
  const lower = modelId.toLowerCase()
  const match = /gemini-(\d+(?:\.\d+)?)(?:-([a-z]+))?/.exec(lower)
  if (match === null) return { family: "gemini", modelId }
  return {
    family: "gemini",
    version: match[1],
    ...(match[2] !== undefined ? { tier: match[2] } : {}),
    modelId,
  }
}

/** Thinking-config builder with snake_case keys (S2-W10). Reasoning effort maps to a thinking budget; unknown efforts omit the budget. */
export function geminiThinkingConfig(effort: string | undefined): Record<string, unknown> | undefined {
  if (effort === undefined || effort === "") return undefined
  const budgets: Record<string, number> = { minimal: 128, low: 1024, medium: 4096, high: 16384 }
  const budget = budgets[effort.toLowerCase()]
  if (budget === undefined) return undefined
  return { thinking_budget: budget, include_thoughts: true }
}

export function isGeminiStudioUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase()
    return host.includes("generativelanguage.googleapis.com")
  } catch {
    return false
  }
}

export function isVertexExpressUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase()
    return host.includes("aiplatform-express") || host.includes("aiplatform.googleapis.com")
  } catch {
    return false
  }
}

/**
 * Normalizes a Gemini base URL to the native or OpenAI-compatible
 * shape. Native ends at the version root; OpenAI-compat appends
 * /openai/. Pure URL math; unparseable input refuses.
 */
export function normalizeGeminiBaseUrl(
  baseUrl: string,
  shape: "native" | "openai-compat",
): { ok: true; url: string } | { ok: false; code: "invalid_url"; error: string; hint: string } {
  let url: URL
  try {
    url = new URL(baseUrl)
  } catch {
    return { ok: false, code: "invalid_url", error: "base URL is not a valid URL", hint: "Pass an absolute https base URL." }
  }
  let path = url.pathname.replace(/\/+$/, "")
  path = path.replace(/\/openai$/, "")
  if (shape === "openai-compat") path = `${path}/openai`
  url.pathname = path === "" ? "/" : path
  url.search = ""
  url.hash = ""
  return { ok: true, url: url.toString().replace(/\/$/, shape === "openai-compat" ? "" : "") }
}

// ---------------------------------------------------------------------------
// Nous wire selection + served model (R16/R18)
// Source behavior: `hermes-agent` agent/nous_wire.py (classify_upstream,
// wire_for_upstream, GMI_NATIVE_WIRE_CLEARED=false, one decision per
// session at api_call_count===1) and agent/served_model.py
// (served_model_from_headers, result_model_fields, 2xx-only capture).
// Pure transitions on a plain state record; no agent object is mutated
// beyond the state handed in.
// ---------------------------------------------------------------------------

/** Flip only after a clean GMI concurrency probe; until then auto is chat everywhere (nous_wire.py). */
export const GMI_NATIVE_WIRE_CLEARED = false

export type NousUpstream = "openrouter" | "gmi"
export type NousWireMode = "chat_completions" | "anthropic_messages"

const OPENROUTER_ID_RE = /^gen-\d{9,}-[A-Za-z0-9_-]{8,}$/

/**
 * Upstream classification from a Portal response: a non-empty string
 * `provider` or an OpenRouter-minted gen- id is openrouter; a msg_ id
 * with no provider stamp is gmi; anything else is unknown (undefined),
 * and unknown never triggers a switch.
 */
export function classifyUpstream(response: unknown): NousUpstream | undefined {
  if (!isRecord(response)) return undefined
  const provider = response["provider"]
  if (typeof provider === "string" && provider !== "") return "openrouter"
  const rid = response["id"]
  if (typeof rid === "string") {
    if (OPENROUTER_ID_RE.test(rid)) return "openrouter"
    if (rid.startsWith("msg_")) return "gmi"
  }
  return undefined
}

/** The wire `auto` wants once the upstream is known: chat unless GMI and cleared. */
export function wireForUpstream(upstream: NousUpstream | undefined): NousWireMode {
  if (upstream === "gmi" && GMI_NATIVE_WIRE_CLEARED) return "anthropic_messages"
  return "chat_completions"
}

export interface NousWireState {
  provider: string
  model: string
  apiMode: NousWireMode
  decided: boolean
  pending: [NousWireMode, NousUpstream | undefined] | undefined
  anthropicWire: string
}

/**
 * Decide the session wire from its first response. Pure transition:
 * fires only for provider nous + anthropic/* model + anthropicWire
 * "auto" + apiCallCount === 1 + not yet decided; exactly one decision
 * per session whatever it is. Returns a NEW state plus whether a switch
 * was scheduled (the switch itself applies at the next iteration).
 */
export function maybeSwitchWireAfterFirstResponse(
  state: NousWireState,
  response: unknown,
  apiCallCount: number,
): { state: NousWireState; scheduled: boolean } {
  if (apiCallCount !== 1 || state.decided) return { state, scheduled: false }
  if (state.provider.toLowerCase() !== "nous") return { state, scheduled: false }
  if (!state.model.toLowerCase().startsWith("anthropic/")) return { state, scheduled: false }
  if (state.anthropicWire !== "auto") return { state, scheduled: false }
  const decided: NousWireState = { ...state, decided: true }
  const upstream = classifyUpstream(response)
  const want = wireForUpstream(upstream)
  if (want === state.apiMode) return { state: decided, scheduled: false }
  return { state: { ...decided, pending: [want, upstream] }, scheduled: true }
}

/** Apply a scheduled switch: returns the new state with apiMode flipped and pending cleared. */
export function applyPendingWireSwitch(state: NousWireState): { state: NousWireState; applied: boolean } {
  if (state.pending === undefined) return { state, applied: false }
  const [want] = state.pending
  return { state: { ...state, apiMode: want, pending: undefined }, applied: true }
}

export const SERVED_MODEL_HEADERS = ["x-litellm-model-id", "x-litellm-model-api-base"] as const

/** First non-empty served-model header, trimmed, or undefined. */
export function servedModelFromHeaders(headers: unknown): string | undefined {
  if (headers === null || headers === undefined || typeof headers !== "object") return undefined
  const get = (headers as { get?: unknown })["get"]
  if (typeof get !== "function") return undefined
  for (const name of SERVED_MODEL_HEADERS) {
    const value = (get as (n: string) => unknown).call(headers, name)
    if (value !== undefined && value !== null && String(value) !== "") return String(value).trim()
  }
  return undefined
}

/**
 * Turn-result model fields: the proxy-served model when the last
 * response carried one; else, when a fallback route activated and the
 * primary differs from the active model, requested=primary and
 * served=active. Served is null when empty.
 */
export function resultModelFields(input: {
  lastServedModel?: string | null
  model: string
  fallbackActivated?: boolean
  primaryModel?: string
}): { requestedModel: string; servedModel: string | null } {
  let requested = input.model
  let served: string | null = input.lastServedModel ? input.lastServedModel : null
  if (!served && input.fallbackActivated === true) {
    const primary = (input.primaryModel ?? "").trim()
    if (primary !== "" && primary !== input.model) {
      requested = primary
      served = input.model
    }
  }
  return { requestedModel: requested, servedModel: served === null || served === "" ? null : served }
}

export interface ServedModelState {
  lastServedModel?: string | null
}

/** Capture the served model onto agent state, on 2xx responses only (headers carry it; bodies never do). */
export function captureServedModel(state: ServedModelState, statusCode: number, headers: unknown): ServedModelState {
  if (statusCode < 200 || statusCode >= 300) return { ...state, lastServedModel: undefined }
  return { ...state, lastServedModel: servedModelFromHeaders(headers) }
}

export function parseHermesWireAdaptersConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    return input as Record<string, unknown>
  }
  return {}
}

/**
 * hermes-wire-adapters microlith (services-only, zero tools this wave).
 * Provides `hermes-wire-adapters`: the pure translation functions above
 * for later waves to route through. No transport lives here.
 */
export function createHermesWireAdaptersFeature(): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-wire-adapters",
    apiVersion: 1,
    provides: ["hermes-wire-adapters"],
    configSchema: { parse: parseHermesWireAdaptersConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const service = {
        toAnthropicWireBlocks,
        fromAnthropicWireBlocks,
        thinkingFingerprint: thinkingBlockFingerprint,
        parseClaudeModelVersion,
        thinkingRetentionForModel,
        anthropicEndpointFamilyFor,
        anthropicAuthStyleForKeyShape,
        refuseCredentialFileAsApiKey,
        resolveBedrockCredentialChain,
        resolveBedrockServiceTier,
        resolveVertexCredentialChain,
        resolveAzureCredentialChain,
        buildCodexResponsesRequest,
        geminiModelFamily,
        geminiThinkingConfig,
        isGeminiStudioUrl,
        isVertexExpressUrl,
        normalizeGeminiBaseUrl,
        classifyUpstream,
        wireForUpstream,
        gmiNativeWireCleared: GMI_NATIVE_WIRE_CLEARED,
        maybeSwitchWireAfterFirstResponse,
        applyPendingWireSwitch,
        servedModelFromHeaders,
        resultModelFields,
        captureServedModel,
        convertMessagesToAnthropic,
        convertToolsToAnthropic,
        normalizeModelName,
        anthropicThinkingRoute,
        routeReplaysPriorThinking,
        outboundImageBlockLimit,
        outboundImageRetireCount,
      }
      ctx.services.set("hermes-wire-adapters", service)
      ctx.log("hermes-wire-adapters ready", {})
      return {}
    },
  })
}
