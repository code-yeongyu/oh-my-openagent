// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` agent/anthropic_message_convert.py
// (OpenAI-style -> Anthropic Messages API request conversion: model-id
// normalization, tool schemas, content blocks, thinking blocks and their
// signatures, tool_use/tool_result pairing, cache_control placement,
// screenshot eviction, blank-block scrubbing, system extraction),
// tools/schema_sanitizer.py (`strip_nullable_unions`, `_rewrite`,
// `_carry_union_meta`), tools/vision_tools_image_prep.py
// (`unsupported_inline_image_media_type`), agent/bedrock_adapter.py
// (`reasoning_minted_outside_claude`, `_issuer`, `_converse_replay_policy`),
// agent/anthropic_thinking_policy.py (re-exported via the endpoints
// module). No Hermes code copied.
//
// Port notes (deliberate deviations, see report):
// - `rasterize_svg_data_url` (soft-dependency SVG -> PNG rasterizer) and the
//   bedrock `_resolve_inference_profile_model_id` boto3 lookup take injected
//   dependencies here; defaults behave as Hermes does when the optional
//   rasterizer / `bedrock:GetInferenceProfile` grant is absent.
// - `json.dumps` is replicated (`pythonJsonDumps`: default separators and
//   ensure_ascii rules) where the Hermes code emits JSON text.
// - `str()` of a cycle / depth-overflowed object uses JS String(); plain
//   message data never reaches that branch.

import { anthropicThinkingRoute, routeReplaysPriorThinking, type HermesEndpointOptions } from "./hermes-anthropic-endpoints.ts"
import { imagesAllWithinManyImageLimit, outboundImageRetireCount } from "./hermes-image-eviction.ts"

export type WireBlock = Record<string, unknown>
export type WireMessage = Record<string, unknown>

export interface HermesConvertDeps {
  /** Replaces tools.vision_tools_image_prep.rasterize_svg_data_url. Default: none installed -> null. */
  rasterizeSvgDataUrl?: (dataUrl: string) => string | null
  /** Replaces bedrock_adapter._resolve_inference_profile_model_id (bedrock:GetInferenceProfile). Default: identity (unresolved). */
  resolveInferenceProfileModelId?: (profileArn: string) => string
  /** Operator override for the Nous Portal base URL (Hermes NOUS_INFERENCE_BASE_URL). */
  nousOverrideBaseUrl?: string
}

export interface ConvertMessagesResult {
  system: unknown
  messages: WireMessage[]
}

const THINKING_TYPES: ReadonlySet<string> = new Set(["thinking", "redacted_thinking"])
const CACHEABLE_TYPES: ReadonlySet<string> = new Set(["text", "tool_use"])
const EMPTY_TEXT_PLACEHOLDER = "(empty)"
const EMPTY_SCHEMA: Readonly<WireBlock> = { type: "object", properties: {} }
const BEDROCK_REGION_PREFIXES = ["global.", "us.", "eu.", "apac.", "ap.", "au.", "jp.", "ca.", "sa.", "me.", "af."] as const
const SUPPORTED_INLINE_IMAGE_TYPES: ReadonlySet<string> = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
])
const UNION_KEYS = ["anyOf", "oneOf"] as const
const UNION_META_KEYS = ["title", "description", "default", "examples"] as const
const CONVERSE_ISSUER_TYPE = "bedrock.native_assistant"
const APPLICATION_PROFILE_ARN_RE = /:application-inference-profile\//

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** Python truthiness for the values message payloads carry ({} and [] are falsy there). */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false
  if (typeof value === "string") return value.length > 0
  if (typeof value === "number") return value !== 0 && !Number.isNaN(value)
  if (Array.isArray(value)) return value.length > 0
  if (isRecord(value)) return Object.keys(value).length > 0
  return true
}

/** Python `str()` of scalar values (bool -> "True"/"False"); JSON for containers. */
function pyScalarString(value: unknown): string {
  if (typeof value === "string") return value
  if (typeof value === "boolean") return value ? "True" : "False"
  if (typeof value === "number") return String(value)
  if (value === null || value === undefined) return "None"
  return JSON.stringify(value) ?? String(value)
}

function getField(obj: Record<string, unknown>, key: string, fallback: unknown): unknown {
  return key in obj ? obj[key] : fallback
}

function deepCopyPlain<T>(value: T, memo: Map<object, unknown> = new Map()): T {
  if (value === null || typeof value !== "object") return value
  const holder = value as unknown as object
  const existing = memo.get(holder)
  if (existing !== undefined) return existing as T
  if (Array.isArray(value)) {
    const out: unknown[] = []
    memo.set(holder, out)
    for (const item of value) out.push(deepCopyPlain(item, memo))
    return out as T
  }
  const out: Record<string, unknown> = {}
  memo.set(holder, out)
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = deepCopyPlain(item, memo)
  return out as T
}

function escapeJsonString(text: string, ensureAscii: boolean): string {
  let out = '"'
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0
    if (ch === '"') out += '\\"'
    else if (ch === "\\") out += "\\\\"
    else if (ch === "\b") out += "\\b"
    else if (ch === "\f") out += "\\f"
    else if (ch === "\n") out += "\\n"
    else if (ch === "\r") out += "\\r"
    else if (ch === "\t") out += "\\t"
    else if (cp < 0x20) out += `\\u${cp.toString(16).padStart(4, "0")}`
    else if (ensureAscii && cp > 0x7f) {
      if (cp <= 0xffff) {
        out += `\\u${cp.toString(16).padStart(4, "0")}`
      } else {
        const v = cp - 0x10000
        out += `\\u${(0xd800 + (v >> 10)).toString(16).padStart(4, "0")}`
        out += `\\u${(0xdc00 + (v & 0x3ff)).toString(16).padStart(4, "0")}`
      }
    } else {
      out += ch
    }
  }
  return `${out}"`
}

/**
 * Python `json.dumps(value, ensure_ascii=...)` defaults: item separator `", "`,
 * key separator `": "`, named escapes, `\uXXXX` for the rest when ensure_ascii.
 */
export function pythonJsonDumps(value: unknown, opts: { ensureAscii?: boolean } = {}): string {
  const ensureAscii = opts.ensureAscii !== false
  const encode = (current: unknown): string => {
    if (current === null || current === undefined) return "null"
    if (typeof current === "boolean") return current ? "true" : "false"
    if (typeof current === "number") {
      if (Number.isNaN(current)) return "NaN"
      if (current === Infinity) return "Infinity"
      if (current === -Infinity) return "-Infinity"
      return String(current)
    }
    if (typeof current === "string") return escapeJsonString(current, ensureAscii)
    if (Array.isArray(current)) return `[${current.map((item) => encode(item)).join(", ")}]`
    if (typeof current === "object") {
      const entries = Object.entries(current as Record<string, unknown>)
      const body = entries.map(([key, item]) => `${escapeJsonString(key, ensureAscii)}: ${encode(item)}`).join(", ")
      return `{${body}}`
    }
    return escapeJsonString(String(current), ensureAscii)
  }
  return encode(value)
}

// ---------------------------------------------------------------------------
// Block predicates
// ---------------------------------------------------------------------------

function blockType(block: unknown): unknown {
  return isRecord(block) ? block["type"] : undefined
}

function hasBlockType(blocks: readonly unknown[], types: ReadonlySet<string>): boolean {
  return blocks.some((block) => {
    const type = blockType(block)
    return typeof type === "string" && types.has(type)
  })
}

function isBlankTextBlock(block: unknown): boolean {
  return (
    blockType(block) === "text" &&
    isRecord(block) &&
    !(typeof block["text"] === "string" && block["text"].trim() !== "")
  )
}

function cacheControlOf(block: unknown): WireBlock | null {
  if (!isRecord(block)) return null
  const cc = block["cache_control"]
  return isRecord(cc) ? cc : null
}

function textBlock(text: unknown): WireBlock {
  return { type: "text", text }
}

function textBlockWithCitations(text: unknown, citations: unknown): WireBlock {
  const block: WireBlock = textBlock(text)
  if (Array.isArray(citations) && citations.length > 0) block["citations"] = citations
  return block
}

function parseToolArgs(raw: unknown): unknown {
  if (typeof raw !== "string") return raw
  try {
    return JSON.parse(raw)
  } catch {
    return {}
  }
}

function stripThinking(blocks: readonly WireBlock[]): WireBlock[] {
  return blocks.filter((block) => {
    const type = blockType(block)
    return !(typeof type === "string" && THINKING_TYPES.has(type))
  })
}

function blockIds(blocks: readonly unknown[], btype: string, key: string): Set<unknown> {
  const ids = new Set<unknown>()
  for (const block of blocks) {
    if (blockType(block) === btype && isRecord(block)) ids.add(block[key])
  }
  return ids
}

function assistantBlockLists(result: readonly WireMessage[]): Array<[number, WireMessage]> {
  const out: Array<[number, WireMessage]> = []
  for (let i = 0; i < result.length; i += 1) {
    const message = result[i]
    if (message !== undefined && message["role"] === "assistant" && Array.isArray(message["content"])) {
      out.push([i, message])
    }
  }
  return out
}

function carryCacheControl(out: WireBlock, source: unknown, copy = false): WireBlock {
  const cc = cacheControlOf(source)
  if (cc !== null) out["cache_control"] = copy ? { ...cc } : cc
  return out
}

type SplitBlankResult = [kept: unknown[], relocated: WireBlock | null, dropped: number[]]

function splitBlankTextBlocks(blocks: readonly unknown[]): SplitBlankResult {
  const dropped: number[] = []
  for (let i = 0; i < blocks.length; i += 1) {
    if (isBlankTextBlock(blocks[i])) dropped.push(i)
  }
  const droppedSet = new Set(dropped)
  const kept = blocks.filter((_, index) => !droppedSet.has(index))
  let relocated: WireBlock | null = null
  for (const index of dropped) {
    const cc = cacheControlOf(blocks[index])
    if (cc !== null) relocated = cc
  }
  return [kept, relocated, dropped]
}

// ---------------------------------------------------------------------------
// Model ids + tool schemas
// ---------------------------------------------------------------------------

function isBedrockModelId(model: string): boolean {
  const lowered = model.toLowerCase()
  return [...BEDROCK_REGION_PREFIXES, "anthropic."].some((prefix) => lowered.startsWith(prefix))
}

/** Strip the `anthropic/` prefix (case-insensitive); dots become hyphens for Claude ids unless `preserveDots`. */
export function normalizeModelName(model: string, preserveDots = false): string {
  let value = model
  if (value.toLowerCase().startsWith("anthropic/")) value = value.slice("anthropic/".length)
  const lowered = value.toLowerCase()
  if (!preserveDots && !isBedrockModelId(value) && (lowered.startsWith("claude-") || lowered.startsWith("anthropic/"))) {
    value = value.replaceAll(".", "-")
  }
  return value
}

/** Anthropic requires ids matching [a-zA-Z0-9_-]; replace the rest, never empty. */
export function sanitizeToolId(toolId: unknown): string {
  if (!pyTruthy(toolId)) return "tool_0"
  const sanitized = String(toolId).replace(/[^a-zA-Z0-9_-]/g, "_")
  return sanitized === "" ? "tool_0" : sanitized
}

function toolUseBlock(toolId: unknown, name: unknown, input: unknown): WireBlock {
  return { type: "tool_use", id: sanitizeToolId(toolId), name, input }
}

function isNullBranch(item: unknown): boolean {
  return isRecord(item) && item["type"] === "null"
}

function carryUnionMeta(outer: WireBlock, replacement: WireBlock, skipDefaultOnRef: boolean): void {
  for (const metaKey of UNION_META_KEYS) {
    if (
      metaKey in outer &&
      !(metaKey in replacement) &&
      !(skipDefaultOnRef && metaKey === "default" && "$ref" in replacement)
    ) {
      replacement[metaKey] = outer[metaKey]
    }
  }
}

function rewriteSchema(schema: unknown, fn: (stripped: WireBlock) => unknown): unknown {
  if (Array.isArray(schema)) return schema.map((item) => rewriteSchema(item, fn))
  if (!isRecord(schema)) return schema
  const stripped: WireBlock = {}
  for (const [key, value] of Object.entries(schema)) stripped[key] = rewriteSchema(value, fn)
  return fn(stripped)
}

/**
 * Collapse `anyOf`/`oneOf` nullable unions to the single non-null branch (only when a null
 * branch was dropped AND exactly one non-null branch survives). Bottom-up; input never mutated.
 */
export function stripNullableUnions(schema: unknown, opts: { keepNullableHint?: boolean } = {}): unknown {
  const keepNullableHint = opts.keepNullableHint !== false
  const collapse = (stripped: WireBlock): unknown => {
    for (const key of UNION_KEYS) {
      const variants = stripped[key]
      if (!Array.isArray(variants)) continue
      const nonNull = variants.filter((item) => !isNullBranch(item))
      if (nonNull.length === 1 && nonNull.length !== variants.length) {
        const branch = nonNull[0]
        const replacement: WireBlock = isRecord(branch) ? { ...branch } : {}
        if (keepNullableHint && !("nullable" in replacement)) replacement["nullable"] = true
        carryUnionMeta(stripped, replacement, true)
        return rewriteSchema(replacement, collapse)
      }
    }
    return stripped
  }
  return rewriteSchema(schema, collapse)
}

/** Normalize a tool schema for Anthropic's validator (nullable unions collapsed, top-level combinators dropped). */
export function normalizeToolInputSchema(schema: unknown): WireBlock {
  const normalized = pyTruthy(schema) ? stripNullableUnions(schema, { keepNullableHint: false }) : null
  if (!isRecord(normalized)) return { ...EMPTY_SCHEMA }
  let result: WireBlock = normalized
  const banned = ["oneOf", "allOf", "anyOf"]
  if (banned.some((key) => key in result)) {
    const next: WireBlock = {}
    for (const [key, value] of Object.entries(result)) {
      if (!banned.includes(key)) next[key] = value
    }
    if (!("type" in next)) next["type"] = "object"
    result = next
  }
  if (result["type"] === "object" && !isRecord(result["properties"])) {
    result = { ...result, properties: {} }
  }
  return result
}

/** Convert OpenAI tool definitions to Anthropic format (duplicate names dropped; cache_control forwarded). */
export function convertToolsToAnthropic(tools: readonly unknown[] | null | undefined): WireBlock[] {
  const result: WireBlock[] = []
  const seenNames = new Set<string>()
  for (const tool of tools ?? []) {
    const fn = isRecord(tool) && isRecord(tool["function"]) ? tool["function"] : {}
    const name = getField(fn, "name", "")
    if (typeof name === "string" && name !== "") {
      if (seenNames.has(name)) continue
      seenNames.add(name)
    }
    const anthropicTool: WireBlock = {
      name,
      description: getField(fn, "description", ""),
      input_schema: normalizeToolInputSchema(pyTruthy(getField(fn, "parameters", null)) ? fn["parameters"] : {}),
    }
    result.push(carryCacheControl(anthropicTool, tool, true))
  }
  return result
}

// ---------------------------------------------------------------------------
// Content parts
// ---------------------------------------------------------------------------

/** `image/<subtype>` of a `data:image/...` URL the inline-image wire rejects (image/jpg counts as JPEG). */
export function unsupportedInlineImageMediaType(url: string): string | null {
  const comma = url.indexOf(",")
  const header = (comma < 0 ? url : url.slice(0, comma)).toLowerCase()
  if (!header.startsWith("data:image/")) return null
  const rest = header.slice("data:image/".length)
  const subtype = rest.split(";", 1)[0]?.trim() || "unknown"
  const mediaType = subtype === "jpg" ? "image/jpeg" : `image/${subtype}`
  return SUPPORTED_INLINE_IMAGE_TYPES.has(mediaType) ? null : mediaType
}

function imageBlockFromOpenAIUrl(urlValue: unknown, deps: HermesConvertDeps): WireBlock {
  let url = pyTruthy(urlValue) ? String(urlValue).trim() : ""
  if (!url.startsWith("data:")) {
    return { type: "image", source: { type: "url", url } }
  }
  let unsupported = unsupportedInlineImageMediaType(url)
  if (unsupported === "image/svg+xml" && deps.rasterizeSvgDataUrl !== undefined) {
    const pngUrl = deps.rasterizeSvgDataUrl(url)
    if (pngUrl !== null) {
      url = pngUrl
      unsupported = null
    }
  }
  if (unsupported !== null) {
    return textBlock(`[image omitted: ${unsupported} is not a supported image format]`)
  }
  const comma = url.indexOf(",")
  const header = comma < 0 ? url : url.slice(0, comma)
  const data = comma < 0 ? "" : url.slice(comma + 1)
  const mimePart = (header.slice("data:".length).split(";", 1)[0] ?? "").trim()
  let mediaType = mimePart.startsWith("image/") ? mimePart : "image/jpeg"
  if (mediaType.toLowerCase() === "image/jpg") mediaType = "image/jpeg"
  return { type: "image", source: { type: "base64", media_type: mediaType, data } }
}

/** Convert one OpenAI-style content part to an Anthropic block (null -> dropped). */
export function convertContentPartToAnthropic(part: unknown, deps: HermesConvertDeps = {}): WireBlock | null {
  if (part === null || part === undefined) return null
  if (!isRecord(part)) {
    return textBlock(typeof part === "string" ? part : pyScalarString(part))
  }
  const ptype = part["type"]
  let block: WireBlock
  if (ptype === "input_text" || ptype === "text") {
    block = textBlockWithCitations(getField(part, "text", ""), ptype === "text" ? part["citations"] : null)
  } else if (ptype === "image_url" || ptype === "input_image") {
    const imageValue = getField(part, "image_url", {})
    const url = isRecord(imageValue) ? imageValue["url"] : pyTruthy(imageValue) ? String(imageValue) : ""
    block = imageBlockFromOpenAIUrl(url ?? "", deps)
  } else {
    block = { ...part }
  }
  const cacheControl = cacheControlOf(part)
  if (cacheControl !== null && !("cache_control" in block)) block["cache_control"] = { ...cacheControl }
  return block
}

function convertContentToAnthropic(content: unknown, deps: HermesConvertDeps): unknown {
  if (!Array.isArray(content)) return content
  const out: WireBlock[] = []
  for (const part of content) {
    const block = convertContentPartToAnthropic(part, deps)
    if (block !== null) out.push(block)
  }
  return out
}

/** Tool-message content parts -> tool_result inner blocks (text + image only, the types Anthropic accepts there). */
export function contentPartsToAnthropicBlocks(parts: unknown, deps: HermesConvertDeps = {}): WireBlock[] {
  const out: WireBlock[] = []
  const list = Array.isArray(parts) ? parts : []
  for (const part of list) {
    const block = convertContentPartToAnthropic(part, deps)
    if (block === null) continue
    if (!pyTruthy(block)) continue
    const btype = block["type"]
    const textVal = block["text"]
    const src = block["source"]
    if (btype === "text" && typeof textVal === "string" && textVal !== "") {
      out.push(textBlock(textVal))
    } else if (btype === "image" && isRecord(src) && pyTruthy(src)) {
      out.push({ type: "image", source: src })
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// Plain-data conversion (SDK objects -> plain data)
// ---------------------------------------------------------------------------

/** Recursively convert SDK objects to plain data; cycles on the current path stringify; depth capped at 20. */
export function toPlainData(value: unknown, opts: { depth?: number; path?: Set<object> } = {}): unknown {
  const depth = opts.depth ?? 0
  const path = opts.path ?? new Set<object>()
  if (value === null || typeof value !== "object") return value
  if (depth > 20 || path.has(value)) return String(value)
  path.add(value)
  try {
    const rec = (item: unknown): unknown => toPlainData(item, { depth: depth + 1, path })
    const dumper = value as { model_dump?: (opts?: { warnings?: boolean }) => unknown }
    if (typeof dumper.model_dump === "function") {
      let dumped: unknown
      try {
        dumped = dumper.model_dump({ warnings: false })
      } catch (error) {
        if (!(error instanceof TypeError)) throw error
        dumped = dumper.model_dump()
      }
      return rec(dumped)
    }
    if (Array.isArray(value)) return value.map(rec)
    const proto = Object.getPrototypeOf(value) as object | null
    if (proto === Object.prototype || proto === null) {
      const out: WireBlock = {}
      for (const [key, item] of Object.entries(value)) out[key] = rec(item)
      return out
    }
    const out: WireBlock = {}
    for (const [key, item] of Object.entries(value)) {
      if (!key.startsWith("_")) out[key] = rec(item)
    }
    return out
  } finally {
    path.delete(value)
  }
}

// ---------------------------------------------------------------------------
// Reasoning / preserved thinking blocks
// ---------------------------------------------------------------------------

interface ReasoningDeps extends HermesConvertDeps {}

function resolveInferenceProfileModelId(profileArn: string, deps: ReasoningDeps): string {
  return deps.resolveInferenceProfileModelId !== undefined
    ? deps.resolveInferenceProfileModelId(profileArn)
    : profileArn
}

function converseReplayPolicy(model: string | null, deps: ReasoningDeps): "signed" | "issuer" | "strip" | "unsigned" {
  if (model === null) return "signed"
  let resolved = model
  if (APPLICATION_PROFILE_ARN_RE.test(resolved)) resolved = resolveInferenceProfileModelId(resolved, deps)
  const lowered = resolved.toLowerCase()
  if (lowered.includes("claude")) return "signed"
  if (lowered.includes("openai.gpt-6")) return "issuer"
  if (["deepseek.r1", "deepseek-r1", "moonshotai.kimi-k3"].some((pattern) => lowered.includes(pattern))) return "strip"
  return "unsigned"
}

function issuerOf(message: WireMessage): string | null {
  const details = message["reasoning_details"]
  if (!Array.isArray(details)) return null
  for (const detail of details) {
    if (isRecord(detail) && detail["type"] === CONVERSE_ISSUER_TYPE && typeof detail["model"] === "string") {
      return detail["model"]
    }
  }
  return null
}

function mintedOutsideClaude(issuer: string | null, deps: ReasoningDeps): boolean {
  if (issuer === null) return false
  if (APPLICATION_PROFILE_ARN_RE.test(issuer) && resolveInferenceProfileModelId(issuer, deps) === issuer) {
    return false
  }
  return converseReplayPolicy(issuer, deps) !== "signed"
}

/** True when a non-Claude Converse model stamped this turn's reasoning (Claude gets none of it). */
export function reasoningMintedOutsideClaude(message: WireMessage, deps: HermesConvertDeps = {}): boolean {
  return mintedOutsideClaude(issuerOf(message), deps)
}

/** Deep-copied thinking/redacted_thinking blocks from reasoning_details; none from a non-Claude stamped turn. */
export function extractPreservedThinkingBlocks(message: WireMessage, deps: HermesConvertDeps = {}): WireBlock[] {
  const rawDetails = message["reasoning_details"]
  if (!Array.isArray(rawDetails)) return []
  if (reasoningMintedOutsideClaude(message, deps)) return []
  const out: WireBlock[] = []
  for (const detail of rawDetails) {
    if (!isRecord(detail)) continue
    const type = String(getField(detail, "type", "") ?? "")
      .trim()
      .toLowerCase()
    if (THINKING_TYPES.has(type)) out.push(deepCopyPlain(detail))
  }
  return out
}

// ---------------------------------------------------------------------------
// Replay whitelist (stored Anthropic block -> valid request input block)
// ---------------------------------------------------------------------------

function replayText(block: WireBlock): WireBlock | null {
  if (isBlankTextBlock(block)) return null
  return carryCacheControl(textBlockWithCitations(block["text"], block["citations"]), block)
}

function replayThinking(block: WireBlock): WireBlock {
  const out: WireBlock = { type: "thinking", thinking: getField(block, "thinking", "") }
  return pyTruthy(block["signature"]) ? { ...out, signature: block["signature"] } : out
}

function replayRedactedThinking(block: WireBlock): WireBlock | null {
  return pyTruthy(block["data"]) ? { type: "redacted_thinking", data: block["data"] } : null
}

function replayToolUse(block: WireBlock): WireBlock {
  return carryCacheControl(
    toolUseBlock(getField(block, "id", ""), getField(block, "name", ""), getField(block, "input", {})),
    block,
  )
}

function replayImage(block: WireBlock): WireBlock | null {
  const source = block["source"]
  return isRecord(source) ? { type: "image", source } : null
}

type ReplaySanitizer = (block: WireBlock) => WireBlock | null

const REPLAY_SANITIZERS: Readonly<Record<string, ReplaySanitizer>> = {
  text: replayText,
  thinking: replayThinking,
  redacted_thinking: replayRedactedThinking,
  tool_use: replayToolUse,
  image: replayImage,
}

/** Whitelist a stored Anthropic block per type so output-only SDK fields never re-enter request input. */
function sanitizeReplayBlock(block: unknown): WireBlock | null {
  if (!isRecord(block)) return null
  const type = block["type"]
  if (typeof type !== "string") return null
  const sanitizer = REPLAY_SANITIZERS[type]
  return sanitizer !== undefined ? sanitizer(block) : null
}

function applyAssistantCacheControlToLastCacheableBlock(blocks: readonly WireBlock[], cacheControl: unknown): void {
  if (!isRecord(cacheControl)) return
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i]
    if (block === undefined) continue
    const type = blockType(block)
    if (typeof type === "string" && CACHEABLE_TYPES.has(type)) {
      if (!("cache_control" in block)) block["cache_control"] = { ...cacheControl }
      break
    }
  }
}

function replayOrderedBlocks(message: WireMessage, orderedBlocks: readonly unknown[]): WireBlock[] | null {
  const redactedInputById = new Map<string, unknown>()
  const toolCalls = message["tool_calls"]
  for (const tc of Array.isArray(toolCalls) ? toolCalls : []) {
    if (!isRecord(tc)) continue
    const fn = isRecord(tc["function"]) ? tc["function"] : {}
    redactedInputById.set(
      sanitizeToolId(getField(tc, "id", "")),
      parseToolArgs(getField(fn, "arguments", "{}")),
    )
  }
  const replayed: WireBlock[] = []
  let relocatedCc: WireBlock | null = null
  let droppedBlankText = false
  for (const raw of orderedBlocks) {
    const clean = sanitizeReplayBlock(raw)
    if (clean === null) {
      if (blockType(raw) === "text") droppedBlankText = true
      const cc = cacheControlOf(raw)
      if (cc !== null) relocatedCc = cc
      continue
    }
    if (clean["type"] === "tool_use") {
      const id = clean["id"]
      const redacted = typeof id === "string" ? redactedInputById.get(id) : undefined
      if (redacted !== undefined && redacted !== null) clean["input"] = redacted
    }
    replayed.push(clean)
  }
  if (!hasBlockType(replayed, CACHEABLE_TYPES) && (droppedBlankText || relocatedCc !== null)) {
    replayed.push(textBlock(EMPTY_TEXT_PLACEHOLDER))
  }
  if (replayed.length === 0) return null
  applyAssistantCacheControlToLastCacheableBlock(replayed, relocatedCc)
  applyAssistantCacheControlToLastCacheableBlock(replayed, message["cache_control"])
  const msgContent = message["content"]
  if (Array.isArray(msgContent)) {
    let inlineCc: WireBlock | null = null
    for (const item of msgContent) {
      const cc = cacheControlOf(item)
      if (cc !== null) {
        inlineCc = cc
        break
      }
    }
    applyAssistantCacheControlToLastCacheableBlock(replayed, inlineCc)
  }
  return replayed
}

/** `(ordered, blocks)`: sanitized ordered sidecar when any block survives it, else reasoning_details thinking. */
export function assistantReplayCarrier(message: WireMessage, deps: HermesConvertDeps = {}): [boolean, WireBlock[]] {
  const orderedBlocks = message["anthropic_content_blocks"]
  if (Array.isArray(orderedBlocks) && orderedBlocks.length > 0) {
    const replayed = replayOrderedBlocks(message, orderedBlocks)
    if (replayed !== null && replayed.length > 0) return [true, replayed]
  }
  return [false, extractPreservedThinkingBlocks(message, deps)]
}

// ---------------------------------------------------------------------------
// Message conversion
// ---------------------------------------------------------------------------

function convertAssistantMessage(message: WireMessage, deps: HermesConvertDeps): WireMessage {
  const content = getField(message, "content", "")
  const [ordered, blocks] = assistantReplayCarrier(message, deps)
  if (ordered) return { role: "assistant", content: blocks }
  let relocatedCc: WireBlock | null = null
  if (Array.isArray(content)) {
    const converted = convertContentToAnthropic(content, deps) as unknown[]
    const [kept, relocated] = splitBlankTextBlocks(converted)
    relocatedCc = relocated
    blocks.push(...(kept as WireBlock[]))
  } else if (pyTruthy(content) && String(content).trim() !== "") {
    blocks.push(textBlock(String(content)))
  }
  const toolCalls = message["tool_calls"]
  for (const tc of Array.isArray(toolCalls) ? toolCalls : []) {
    if (!pyTruthy(tc) || !isRecord(tc)) continue
    const fn = isRecord(tc["function"]) ? tc["function"] : {}
    blocks.push(
      toolUseBlock(
        getField(tc, "id", ""),
        getField(fn, "name", ""),
        parseToolArgs(getField(fn, "arguments", "{}")),
      ),
    )
  }
  const reasoningContent = message["reasoning_content"]
  if (typeof reasoningContent === "string" && !hasBlockType(blocks, THINKING_TYPES)) {
    blocks.unshift({ type: "thinking", thinking: reasoningContent })
  }
  const effective = blocks.length > 0 ? blocks : [textBlock(EMPTY_TEXT_PLACEHOLDER)]
  applyAssistantCacheControlToLastCacheableBlock(effective, relocatedCc)
  applyAssistantCacheControlToLastCacheableBlock(effective, message["cache_control"])
  return { role: "assistant", content: effective }
}

function toolResultContent(message: WireMessage, deps: HermesConvertDeps): unknown {
  const content = getField(message, "content", "")
  let multimodalBlocks: WireBlock[] | null = null
  if (isRecord(content) && pyTruthy(content["_multimodal"])) {
    multimodalBlocks = contentPartsToAnthropicBlocks(contentPartsOf(content["content"]), deps)
    if (multimodalBlocks.length === 0 && pyTruthy(content["text_summary"])) {
      multimodalBlocks = [textBlock(String(content["text_summary"]))]
    }
  } else if (Array.isArray(content)) {
    const converted = contentPartsToAnthropicBlocks(content, deps)
    if (converted.some((block) => block["type"] === "image")) multimodalBlocks = converted
  }
  if (multimodalBlocks === null) {
    const stashed = message["_anthropic_content_blocks"]
    if (Array.isArray(stashed) && stashed.length > 0) {
      const textContent = typeof content === "string" && content.trim() !== "" ? content : null
      multimodalBlocks =
        textContent !== null ? [textBlock(textContent), ...(stashed as WireBlock[])] : [...(stashed as WireBlock[])]
    }
  }
  if (multimodalBlocks !== null && multimodalBlocks.length > 0) return multimodalBlocks
  const fallback =
    typeof content === "string" ? content : pyTruthy(content) ? pythonJsonDumps(content) : ""
  return pyTruthy(fallback) ? fallback : "(no output)"
}

function contentPartsOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function convertToolMessageToResult(result: WireMessage[], message: WireMessage, deps: HermesConvertDeps): void {
  const toolResult: WireBlock = {
    type: "tool_result",
    tool_use_id: sanitizeToolId(getField(message, "tool_call_id", "")),
    content: toolResultContent(message, deps),
  }
  carryCacheControl(toolResult, message, true)
  const last = result.length > 0 ? result[result.length - 1] : undefined
  const lastContent = last !== undefined && last["role"] === "user" ? last["content"] : null
  if (Array.isArray(lastContent) && lastContent.length > 0 && isRecord(lastContent[0]) && lastContent[0]["type"] === "tool_result") {
    lastContent.push(toolResult)
  } else {
    result.push({ role: "user", content: [toolResult] })
  }
}

function applyRelocatedCacheControl(blocks: readonly unknown[], relocated: WireBlock | null): void {
  if (relocated === null) return
  const records = blocks.filter((block): block is WireBlock => isRecord(block))
  applyAssistantCacheControlToLastCacheableBlock(records, relocated)
}

function fixBlankTextBlocksInList(blocks: readonly unknown[], placeholderText: string): unknown[] {
  const [kept, relocated] = splitBlankTextBlocks(blocks)
  const result = kept.length > 0 ? kept : [textBlock(placeholderText)]
  applyRelocatedCacheControl(result, relocated)
  return result
}

function convertUserMessage(content: unknown, deps: HermesConvertDeps): WireMessage {
  let converted = content
  if (Array.isArray(content)) {
    converted = fixBlankTextBlocksInList(convertContentToAnthropic(content, deps) as unknown[], "(empty message)")
  } else if (!pyTruthy(content) || (typeof content === "string" && content.trim() === "")) {
    converted = "(empty message)"
  }
  return { role: "user", content: converted }
}

function stripOrphanedToolBlocks(result: WireMessage[]): void {
  for (const [i, message] of assistantBlockLists(result)) {
    const content = message["content"] as unknown[]
    const toolUseIdsInTurn = blockIds(content, "tool_use", "id")
    if (toolUseIdsInTurn.size === 0) continue
    let adjacentResultIds = new Set<unknown>()
    if (i + 1 < result.length) {
      const next = result[i + 1]
      if (next !== undefined && next["role"] === "user" && Array.isArray(next["content"])) {
        adjacentResultIds = blockIds(next["content"], "tool_result", "tool_use_id")
      }
    }
    const orphaned = new Set([...toolUseIdsInTurn].filter((id) => !adjacentResultIds.has(id)))
    if (orphaned.size === 0) continue
    const kept = content.filter((block) => {
      if (blockType(block) !== "tool_use" || !isRecord(block)) return true
      return !orphaned.has(block["id"])
    })
    if (kept.length !== content.length && hasBlockType(content, THINKING_TYPES)) {
      message["_thinking_signature_invalidated"] = true
    }
    message["content"] = kept.length > 0 ? kept : [textBlock("(tool call removed)")]
  }
  const survivingToolUseIds = new Set<unknown>()
  for (const [, message] of assistantBlockLists(result)) {
    for (const id of blockIds(message["content"] as unknown[], "tool_use", "id")) survivingToolUseIds.add(id)
  }
  for (const message of result) {
    if (message["role"] !== "user" || !Array.isArray(message["content"])) continue
    const content = message["content"] as unknown[]
    const newContent = content.filter((block) => {
      if (blockType(block) !== "tool_result" || !isRecord(block)) return true
      return survivingToolUseIds.has(block["tool_use_id"])
    })
    if (newContent.length !== content.length) {
      message["content"] = newContent.length > 0 ? newContent : [textBlock("(tool result removed)")]
    }
  }
}

function asBlocks(content: unknown): WireBlock[] {
  if (typeof content === "string") return [textBlock(content)]
  if (Array.isArray(content)) return [...(content as WireBlock[])]
  return [textBlock(pyScalarString(content))]
}

function concatContent(previous: unknown, current: unknown): WireBlock[] {
  return [...asBlocks(previous), ...asBlocks(current)]
}

function mergeConsecutiveRoles(result: readonly WireMessage[]): WireMessage[] {
  const fixed: WireMessage[] = []
  for (const message of result) {
    const last = fixed[fixed.length - 1]
    if (last === undefined || last["role"] !== message["role"]) {
      fixed.push(message)
      continue
    }
    if (message["role"] !== "user") {
      if (pyTruthy(message["_thinking_signature_invalidated"])) last["_thinking_signature_invalidated"] = true
      if (Array.isArray(message["content"])) message["content"] = stripThinking(message["content"] as WireBlock[])
    }
    last["content"] = concatContent(last["content"], message["content"])
  }
  return fixed
}

function keepValidThinking(content: readonly unknown[], signatureDead: boolean): WireBlock[] {
  const newContent: WireBlock[] = []
  for (const block of content) {
    const type = blockType(block)
    if (typeof type !== "string" || !THINKING_TYPES.has(type) || !isRecord(block)) {
      newContent.push(block as WireBlock)
      continue
    }
    const isRedacted = block["type"] === "redacted_thinking"
    const signed = isRedacted ? block["data"] : block["signature"]
    if (pyTruthy(signed) && !signatureDead) {
      newContent.push(block)
    } else if ((signatureDead || !isRedacted) && pyTruthy(block["thinking"])) {
      newContent.push(textBlock(block["thinking"]))
    }
  }
  return newContent
}

function currentToolLoopStart(result: readonly WireMessage[]): number {
  for (let i = result.length - 1; i >= 0; i -= 1) {
    const message = result[i]
    if (message === undefined || message["role"] !== "user") continue
    const content = message["content"]
    if (!(Array.isArray(content) && content.some((block) => blockType(block) === "tool_result"))) return i + 1
  }
  return 0
}

function manageThinkingSignatures(result: readonly WireMessage[], baseUrl: string | null, model: string | null, deps: HermesConvertDeps): void {
  const routeOptions: HermesEndpointOptions = deps.nousOverrideBaseUrl !== undefined ? { nousOverrideBaseUrl: deps.nousOverrideBaseUrl } : {}
  const route = anthropicThinkingRoute(baseUrl, model, routeOptions)
  let lastAssistant = result.length
  for (let i = result.length - 1; i >= 0; i -= 1) {
    if (result[i]?.["role"] === "assistant") {
      lastAssistant = i
      break
    }
  }
  const loopStart = Math.min(currentToolLoopStart(result), lastAssistant)
  const preservePrior = routeReplaysPriorThinking(route, model)
  for (const [idx, message] of assistantBlockLists(result)) {
    const content = message["content"] as WireBlock[]
    if (route === "kimi") {
      // shared cleanup below still strips cache markers + the flag
    } else if (route === "deepseek") {
      const newContent = content.filter((block) => {
        const type = blockType(block)
        if (typeof type !== "string" || !THINKING_TYPES.has(type) || !isRecord(block)) return true
        return !(pyTruthy(block["signature"]) || pyTruthy(block["data"]))
      })
      message["content"] = newContent.length > 0 ? newContent : [textBlock("(empty)")]
    } else if (route === "third_party" || (idx < loopStart && !preservePrior)) {
      const stripped = stripThinking(content)
      message["content"] = stripped.length > 0 ? stripped : [textBlock("(thinking elided)")]
    } else {
      const newContent = keepValidThinking(content, pyTruthy(message["_thinking_signature_invalidated"]))
      message["content"] = newContent.length > 0 ? newContent : [textBlock("(empty)")]
    }
    for (const block of message["content"] as unknown[]) {
      if (isRecord(block)) {
        const type = block["type"]
        if (typeof type === "string" && THINKING_TYPES.has(type)) delete block["cache_control"]
      }
    }
    delete message["_thinking_signature_invalidated"]
  }
}

// ---------------------------------------------------------------------------
// Screenshot eviction
// ---------------------------------------------------------------------------

function imageSourceData(block: unknown): string | null {
  if (!isRecord(block)) return null
  const source = block["source"]
  if (!isRecord(source)) return null
  const data = source["data"]
  return typeof data === "string" ? data : null
}

function evictOldScreenshots(result: WireMessage[]): void {
  const reserved: Array<[unknown, string | null]> = []
  for (const message of result) {
    const content = message["content"]
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (blockType(block) === "image") reserved.push([block, imageSourceData(block)])
    }
  }
  const carriers: Array<[WireMessage, Array<[unknown, string | null]>]> = []
  for (let mi = result.length - 1; mi >= 0; mi -= 1) {
    const message = result[mi]
    const content = message?.["content"]
    if (!Array.isArray(content)) continue
    for (let bi = content.length - 1; bi >= 0; bi -= 1) {
      const block = content[bi]
      if (blockType(block) !== "tool_result" || !isRecord(block)) continue
      const inner = block["content"]
      if (!Array.isArray(inner)) continue
      if (!hasBlockType(inner, new Set(["image"]))) continue
      const images: Array<[unknown, string | null]> = []
      for (const innerBlock of inner) {
        if (blockType(innerBlock) === "image") images.push([innerBlock, imageSourceData(innerBlock)])
      }
      carriers.push([block, images])
    }
  }
  const allDatas: Array<string | null> = []
  for (const [, data] of reserved) allDatas.push(data)
  for (const [, images] of carriers) {
    for (const [, data] of images) allDatas.push(data)
  }
  const manyImageSafe = imagesAllWithinManyImageLimit(allDatas)
  const retire = outboundImageRetireCount(
    carriers.map(([, images]) => images.length),
    reserved.length,
    {
      carrierBytesNewestFirst: carriers.map(([, images]) =>
        images.reduce((sum, [, data]) => sum + (data ? data.length : 0), 0),
      ),
      reservedBytes: reserved.reduce((sum, [, data]) => sum + (data ? data.length : 0), 0),
      manyImageSafe,
    },
  )
  for (const [block] of carriers.slice(carriers.length - retire)) {
    const placeholder = textBlock("[screenshot removed to save context]")
    block["content"] = (block["content"] as unknown[]).map((inner) => (blockType(inner) === "image" ? placeholder : inner))
  }
}

function ensureLeadingUserTurn(result: WireMessage[]): void {
  if (result.length > 0 && result[0]?.["role"] !== "user") {
    result.unshift({ role: "user", content: [textBlock(EMPTY_TEXT_PLACEHOLDER)] })
  }
}

function scrubBlankTextBlocks(result: readonly WireMessage[]): void {
  for (const message of result) {
    if (!isRecord(message)) continue
    const role = message["role"]
    const content = message["content"]
    if (!Array.isArray(content) || content.length === 0) continue
    const placeholder = role === "assistant" ? EMPTY_TEXT_PLACEHOLDER : "(empty message)"
    message["content"] = fixBlankTextBlocksInList(content, placeholder)
    for (const block of message["content"] as unknown[]) {
      if (blockType(block) !== "tool_result" || !isRecord(block)) continue
      const inner = block["content"]
      if (Array.isArray(inner) && inner.length > 0) {
        block["content"] = fixBlankTextBlocksInList(inner, "(no output)")
      }
    }
  }
}

function convertSystemContent(content: unknown): unknown {
  if (!Array.isArray(content)) return content
  const hasCacheControl = content.some((part) => isRecord(part) && pyTruthy(part["cache_control"]))
  if (!hasCacheControl) {
    return content
      .filter((part) => isRecord(part) && part["type"] === "text")
      .map((part) => (isRecord(part) && typeof part["text"] === "string" ? part["text"] : ""))
      .join("\n")
  }
  const out: WireBlock[] = []
  for (const part of content) {
    if (!isRecord(part)) continue
    if (isBlankTextBlock(part) && typeof part["text"] === "string") {
      out.push({ ...part, text: EMPTY_TEXT_PLACEHOLDER })
    } else {
      out.push(part)
    }
  }
  return out
}

/** Convert OpenAI-format messages to Anthropic format -> `{ system, messages }`. */
export function convertMessagesToAnthropic(
  messages: readonly unknown[],
  baseUrl: string | null = null,
  model: string | null = null,
  deps: HermesConvertDeps = {},
): ConvertMessagesResult {
  let system: unknown = null
  let result: WireMessage[] = []
  for (const raw of Array.isArray(messages) ? messages : []) {
    if (!isRecord(raw)) continue
    const message = raw
    const role = getField(message, "role", "user")
    if (role === "system") {
      system = convertSystemContent(getField(message, "content", ""))
    } else if (role === "assistant") {
      result.push(convertAssistantMessage(message, deps))
    } else if (role === "tool") {
      convertToolMessageToResult(result, message, deps)
    } else {
      result.push(convertUserMessage(getField(message, "content", ""), deps))
    }
  }
  stripOrphanedToolBlocks(result)
  result = mergeConsecutiveRoles(result)
  ensureLeadingUserTurn(result)
  manageThinkingSignatures(result, baseUrl, model, deps)
  evictOldScreenshots(result)
  scrubBlankTextBlocks(result)
  return { system, messages: result }
}
