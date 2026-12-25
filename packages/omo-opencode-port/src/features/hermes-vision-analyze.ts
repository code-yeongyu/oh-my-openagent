// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` tools/vision_tools.py (VISION_ANALYZE_SCHEMA,
// _handle_vision_analyze aux prompt wrap, _prepare_image, _MAX_BASE64_BYTES
// 20 MB hard cap, _VISION_MAX_DOWNLOAD_BYTES 50 MB, _build_scale_note crop
// disclosure, _IMAGE_ERROR_RULES classification),
// tools/vision_tools_image_prep.py (magic-byte MIME sniff incl. ISO-BMFF
// ftyp brands, supported inline set jpeg|png|gif|webp, _crop_image_region
// clamp + zero-area rejection), agent/auxiliary_client.py
// (_STRICT_VISION_BACKENDS: openrouter, nous, openai-codex, anthropic,
// deepinfra, custom; _VISION_AUTO_PROVIDER_ORDER openrouter -> nous ->
// deepinfra; _PROVIDER_VISION_MODELS xiaomi mimo-v2.5 + zai glm-5.3-flash;
// _ZAI_OPENAI_VISION_URLS; async_call_llm OpenAI-style image_url parts,
// temperature 0.1 default), agent/codex_responses_adapter.py
// (_input_image_part input_image wire), agent/gemini_urls.py (native
// generateContent base), plugins/model-providers/{openrouter,nous,
// anthropic,deepinfra,xai,zai,xiaomi,custom,openai-codex}/__init__.py
// (base URLs + env names; xai profile api_mode codex_responses).
// W9 rows H049/H050 (S7 sections 1-3). Backs the W5 vision_analyze shell dep
// "hermes-vision-service" (methods analyze|execute). This is the aux-LLM
// lane: images are materialized to bytes (local path via injected loader,
// remote URL via injected fetcher under the W01 SSRF floor, data: URL
// parsed inline) and described by a provider adapter over the injected
// fetcher. Credentials resolve at use-time through the injected W1 secret
// resolver by ref; the resolved value travels only in auth headers and is
// scrubbed from provider error text. No global fetch, no spawn, no timers.
// Unsupported raster formats (bmp/heic/avif/svg/tiff) refuse by exact mime:
// Hermes re-encodes them with Pillow, which the confined-runtime seam owns
// (see the image-loader dep contract in HermesVisionDeps).

import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import type { HermesHttpResponse, HermesSecretResolver } from "./hermes-image-gen.ts"
import { checkHermesExtractTarget } from "./hermes-web-search.ts"
import { looksLikeImage } from "./hermes-voice-pipeline.ts"

export type { HermesSecretResolver }
export type { HermesHttpFetcher, HermesHttpRequest, HermesHttpResponse } from "./hermes-image-gen.ts"

/** Fetcher responses may additionally carry raw bytes for media downloads. */
export type HermesVisionHttpResponse = HermesHttpResponse & { bytes?: Uint8Array }
export type HermesVisionHttpFetcher = (req: {
  url: string
  method: string
  headers: Record<string, string>
  body?: unknown
}) => Promise<HermesVisionHttpResponse>

export interface HermesLoadedImage {
  bytes: Uint8Array
  mimeType?: string
  width?: number
  height?: number
}

export type HermesImageLoader = (path: string) => Promise<HermesLoadedImage | Uint8Array>

export interface HermesCroppedImage {
  bytes: Uint8Array
  mimeType?: string
  width?: number
  height?: number
}

export type HermesRegionCropper = (input: {
  bytes: Uint8Array
  mimeType: string
  region: HermesVisionRegion
}) => Promise<HermesCroppedImage | Uint8Array>

export interface HermesVisionDeps {
  fetcher?: HermesVisionHttpFetcher
  resolveSecret?: HermesSecretResolver
  secretRefs?: Record<string, string>
  baseUrls?: Record<string, string>
  defaultModels?: Record<string, string>
  /** Local-path image loader seam. Absent local paths refuse by this dep name. */
  loadImage?: HermesImageLoader
  /** Optional pixel cropper; absent means validated region passes through with a crop note. */
  cropImage?: HermesRegionCropper
  /** SSRF rung for remote image URLs. Default false (loopback/private refused). */
  allowLoopbackMedia?: boolean
  autoProviders?: readonly string[]
  maxDownloadBytes?: number
}

export type HermesVisionWire = "openai-chat" | "anthropic" | "responses" | "gemini"

export interface HermesVisionProviderRow {
  name: string
  wire: HermesVisionWire
  baseUrl: string
  envName?: string
  credentialHeader: "authorization" | "x-api-key" | "x-goog-api-key" | "none"
  defaultModel: string
  aliases: readonly string[]
  /** True when the wire accepts a native video part (video_analyze lane). */
  nativeVideo: boolean
  dynamicCatalog?: boolean
}

// Provider evidence (Hermes source, per row):
// - openrouter/nous/deepinfra: _STRICT_VISION_BACKENDS + _VISION_AUTO_PROVIDER_ORDER
//   (agent/auxiliary_client.py:5247,5280-5288); profiles in
//   plugins/model-providers/{openrouter,nous,deepinfra}/__init__.py.
// - anthropic: strict backend; profile default_aux_model claude-haiku-4-5-20251001
//   (plugins/model-providers/anthropic/__init__.py:54-57), api_mode anthropic_messages.
// - openai-codex: strict backend; profile api_mode codex_responses, base
//   https://chatgpt.com/backend-api/codex (plugins/model-providers/openai-codex/__init__.py:7-9).
// - custom: strict backend (_try_custom_endpoint); profile base_url "" user-configured,
//   no fixed key (plugins/model-providers/custom/__init__.py:101-103).
// - zai/xiaomi: _PROVIDER_VISION_MODELS pins glm-5.3-flash / mimo-v2.5
//   (agent/auxiliary_client.py:852); zai OpenAI-compat vision URLs (:5407); profiles
//   plugins/model-providers/{zai,xiaomi}/__init__.py.
// - xai: profile api_mode codex_responses, base https://api.x.ai/v1, XAI_API_KEY
//   (plugins/model-providers/xai/__init__.py:8-9), reached via the
//   resolve_vision_provider_client fallthrough to _get_cached_client (auxiliary_client.py:5410ff).
// - openai-api: registry overlay transport codex_responses, base
//   https://api.openai.com/v1, OPENAI_API_KEY (hermes_cli/providers.py:34-35,
//   hermes_cli/auth.py:185), same fallthrough. Responses wires reject raw video,
//   so nativeVideo is false (see hermes-video-analyze.ts).
// - gemini: aux fallback model gemini-3.6-flash (agent/auxiliary_client.py:828),
//   native generateContent base https://generativelanguage.googleapis.com/v1beta
//   (agent/gemini_urls.py), GEMINI_API_KEY sent as x-goog-api-key
//   (hermes_cli/web_routers/config_env.py:443); the video error rules name
//   google/gemini-2.5-flash as the video-capable example (tools/vision_tools.py:816).
export const HERMES_VISION_PROVIDERS: readonly HermesVisionProviderRow[] = [
  { name: "openrouter", wire: "openai-chat", baseUrl: "https://openrouter.ai/api/v1", envName: "OPENROUTER_API_KEY", credentialHeader: "authorization", defaultModel: "", aliases: ["or"], nativeVideo: true },
  { name: "nous", wire: "openai-chat", baseUrl: "https://inference-api.nousresearch.com/v1", envName: "NOUS_API_KEY", credentialHeader: "authorization", defaultModel: "", aliases: ["nous-portal", "nousresearch"], nativeVideo: true },
  { name: "deepinfra", wire: "openai-chat", baseUrl: "https://api.deepinfra.com/v1/openai", envName: "DEEPINFRA_API_KEY", credentialHeader: "authorization", defaultModel: "", aliases: ["deep-infra", "deepinfra-ai"], nativeVideo: true, dynamicCatalog: true },
  { name: "openai-api", wire: "responses", baseUrl: "https://api.openai.com/v1", envName: "OPENAI_API_KEY", credentialHeader: "authorization", defaultModel: "", aliases: ["openai"], nativeVideo: false },
  { name: "anthropic", wire: "anthropic", baseUrl: "https://api.anthropic.com", envName: "ANTHROPIC_API_KEY", credentialHeader: "x-api-key", defaultModel: "claude-haiku-4-5-20251001", aliases: ["claude", "claude-oauth", "claude-code"], nativeVideo: false },
  { name: "openai-codex", wire: "responses", baseUrl: "https://chatgpt.com/backend-api/codex", envName: "OPENAI_CODEX_ACCESS_TOKEN", credentialHeader: "authorization", defaultModel: "", aliases: ["codex", "openai_codex"], nativeVideo: false },
  { name: "xai", wire: "responses", baseUrl: "https://api.x.ai/v1", envName: "XAI_API_KEY", credentialHeader: "authorization", defaultModel: "", aliases: ["grok", "x-ai", "x.ai"], nativeVideo: false },
  { name: "zai", wire: "openai-chat", baseUrl: "https://api.z.ai/api/paas/v4", envName: "GLM_API_KEY", credentialHeader: "authorization", defaultModel: "glm-5.3-flash", aliases: ["z-ai", "z.ai", "zhipu", "glm"], nativeVideo: true },
  { name: "xiaomi", wire: "openai-chat", baseUrl: "https://api.xiaomimimo.com/v1", envName: "XIAOMI_API_KEY", credentialHeader: "authorization", defaultModel: "mimo-v2.5", aliases: ["mimo", "xiaomi-mimo"], nativeVideo: true },
  { name: "gemini", wire: "gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta", envName: "GEMINI_API_KEY", credentialHeader: "x-goog-api-key", defaultModel: "", aliases: ["google", "google-gemini"], nativeVideo: true },
  { name: "custom", wire: "openai-chat", baseUrl: "", credentialHeader: "authorization", defaultModel: "", aliases: ["ollama", "local", "vllm", "llamacpp", "llama.cpp", "llama-cpp"], nativeVideo: true },
]

export const HERMES_VISION_AUTO_ORDER: readonly string[] = ["openrouter", "nous", "deepinfra"]

export function hermesVisionProvider(name: string): HermesVisionProviderRow | undefined {
  const key = name.trim().toLowerCase()
  return HERMES_VISION_PROVIDERS.find((row) => row.name === key || row.aliases.includes(key))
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
function scrub(text: string, secret: string | undefined): string {
  return secret !== undefined && secret !== "" ? text.split(secret).join("[redacted]") : text
}
function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64")
}
function base64ToBytes(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, "base64"))
}

// ---------------------------------------------------------------------------
// MIME sniff (vision_tools_image_prep._detect_image_mime_type_from_bytes)
// ---------------------------------------------------------------------------

export const HERMES_VISION_SUPPORTED_MIMES: readonly string[] = ["image/jpeg", "image/png", "image/gif", "image/webp"]

export function sniffHermesImageMime(bytes: Uint8Array): string | undefined {
  const head = bytes.subarray(0, 64)
  const ascii = (start: number, length: number): string => String.fromCharCode(...head.subarray(start, start + length))
  if (head.length >= 8 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) return "image/png"
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "image/jpeg"
  if (head.length >= 6 && (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a")) return "image/gif"
  if (head.length >= 2 && ascii(0, 2) === "BM") return "image/bmp"
  if (head.length >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") return "image/webp"
  if (head.length >= 12 && ascii(4, 4) === "ftyp") {
    const boxSize = (head[0]! << 24) | (head[1]! << 16) | (head[2]! << 8) | head[3]!
    const limit = boxSize < 16 ? 16 : Math.min(boxSize, head.length)
    const brands = new Set<string>([ascii(8, 4)])
    for (let i = 16; i + 4 <= limit; i += 4) brands.add(ascii(i, 4))
    if ([...brands].some((b) => b === "avif" || b === "avis" || b === "av01")) return "image/avif"
    if ([...brands].some((b) => b.startsWith("hei") || b.startsWith("hev") || b === "mif1" || b === "msf1")) return "image/heic"
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Region validation ([x1,y1,x2,y2] array per Hermes schema, {x,y,w,h} object
// per the W5 shell description; both normalize to pixel x/y/width/height)
// ---------------------------------------------------------------------------

export interface HermesVisionRegion {
  x: number
  y: number
  width: number
  height: number
  x2: number
  y2: number
}

export type HermesRegionResult =
  | { ok: true; region: HermesVisionRegion }
  | { ok: false; error: string }

function finiteNum(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

export function normalizeHermesVisionRegion(input: unknown): HermesRegionResult {
  let x: number | undefined
  let y: number | undefined
  let x2: number | undefined
  let y2: number | undefined
  if (Array.isArray(input)) {
    if (input.length !== 4) return { ok: false, error: "Invalid region: expected [x1, y1, x2, y2] as four numbers (pixel coordinates in the original image)." }
    x = finiteNum(input[0]); y = finiteNum(input[1]); x2 = finiteNum(input[2]); y2 = finiteNum(input[3])
  } else if (isRecord(input)) {
    const w = finiteNum(input["w"] ?? input["width"])
    const h = finiteNum(input["h"] ?? input["height"])
    x = finiteNum(input["x"] ?? input["x1"])
    y = finiteNum(input["y"] ?? input["y1"])
    const ex2 = finiteNum(input["x2"])
    const ey2 = finiteNum(input["y2"])
    x2 = ex2 ?? (x !== undefined && w !== undefined ? x + w : undefined)
    y2 = ey2 ?? (y !== undefined && h !== undefined ? y + h : undefined)
  }
  if (x === undefined || y === undefined || x2 === undefined || y2 === undefined) {
    return { ok: false, error: "Invalid region: expected [x1, y1, x2, y2] or {x, y, w, h} as finite pixel coordinates." }
  }
  const xi = Math.trunc(x); const yi = Math.trunc(y); const x2i = Math.trunc(x2); const y2i = Math.trunc(y2)
  if (xi < 0 || yi < 0) return { ok: false, error: `Invalid region [${xi}, ${yi}, ${x2i}, ${y2i}]: x/y must be >= 0.` }
  if (x2i <= xi || y2i <= yi) return { ok: false, error: `Invalid region [${xi}, ${yi}, ${x2i}, ${y2i}]: x2 must exceed x1 and y2 must exceed y1 (positive width/height).` }
  return { ok: true, region: { x: xi, y: yi, width: x2i - xi, height: y2i - yi, x2: x2i, y2: y2i } }
}

/** Hermes _crop_image_region clamp: region clipped to image bounds, zero area refuses. */
export function clampHermesVisionRegion(region: HermesVisionRegion, width: number, height: number): HermesRegionResult {
  const cx1 = Math.max(0, Math.min(region.x, width))
  const cy1 = Math.max(0, Math.min(region.y, height))
  const cx2 = Math.max(0, Math.min(region.x2, width))
  const cy2 = Math.max(0, Math.min(region.y2, height))
  if (cx2 <= cx1 || cy2 <= cy1) {
    return { ok: false, error: `Invalid region [${region.x}, ${region.y}, ${region.x2}, ${region.y2}]: crops to zero area after clamping to the image bounds. The image is ${width}x${height} px.` }
  }
  return { ok: true, region: { x: cx1, y: cy1, width: cx2 - cx1, height: cy2 - cy1, x2: cx2, y2: cy2 } }
}

// ---------------------------------------------------------------------------
// Result + provider plumbing
// ---------------------------------------------------------------------------

export interface HermesVisionAnalyzeArgs {
  image_url?: unknown
  imageUrl?: unknown
  image?: unknown
  question?: unknown
  prompt?: unknown
  user_prompt?: unknown
  region?: unknown
  provider?: unknown
  model?: unknown
  base_url?: unknown
  [key: string]: unknown
}

export interface HermesVisionResult {
  success: boolean
  ok?: boolean
  analysis?: string
  scale_note?: string
  provider?: string
  model?: string
  mime_type?: string
  image_size_bytes?: number
  region?: HermesVisionRegion
  cropped?: boolean
  error?: string
  code?: string
  status?: number
  missingDep?: string
  missingRef?: string
  [key: string]: unknown
}

function refusal(code: string, error: string, extra: Record<string, unknown> = {}): HermesVisionResult {
  return { success: false, ok: false, code, error, ...extra }
}

async function resolveSecretValue(
  deps: HermesVisionDeps,
  ref: string,
): Promise<string | undefined> {
  if (deps.resolveSecret === undefined) return undefined
  const got = await deps.resolveSecret(ref)
  if (typeof got === "string") return got !== "" ? got : undefined
  if (isRecord(got) && got["ok"] === true) return str(got["value"])
  return undefined
}

async function resolveCredential(
  deps: HermesVisionDeps,
  row: HermesVisionProviderRow,
): Promise<{ value?: string } | { refusal: HermesVisionResult }> {
  const ref = deps.secretRefs?.[row.name] ?? (row.envName !== undefined ? `env:${row.envName}` : undefined)
  if (ref === undefined) {
    // custom endpoint: credential optional (keyless local servers exist);
    // an explicitly configured ref above still resolves strictly.
    return { value: undefined }
  }
  if (deps.resolveSecret === undefined) {
    return { refusal: refusal("missing_credential_ref", `missing credential ref '${ref}' resolver for provider '${row.name}'; secrets resolve only through the injected W1 resolver`, { provider: row.name, missingRef: ref }) }
  }
  const value = await resolveSecretValue(deps, ref)
  if (value === undefined) {
    return { refusal: refusal("missing_credential_ref", `credential ref '${ref}' for provider '${row.name}' did not resolve to a value`, { provider: row.name, missingRef: ref }) }
  }
  return { value }
}

function authHeaders(row: HermesVisionProviderRow, secret: string | undefined): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/json" }
  if (secret === undefined) return headers
  if (row.credentialHeader === "authorization") headers["Authorization"] = `Bearer ${secret}`
  else if (row.credentialHeader === "x-api-key") {
    headers["x-api-key"] = secret
    headers["anthropic-version"] = "2023-06-01"
  } else if (row.credentialHeader === "x-goog-api-key") headers["x-goog-api-key"] = secret
  return headers
}

function providerErrorText(json: unknown): string | undefined {
  if (!isRecord(json)) return undefined
  const err = json["error"]
  if (typeof err === "string") return err
  if (isRecord(err)) return str(err["message"]) ?? str(err["type"])
  return str(json["message"]) ?? str(json["detail"])
}

const BILLING_HINTS = ["402", "insufficient", "payment required", "credits", "billing"]
const CAPABILITY_HINTS = ["does not support", "not support image", "content_policy", "multimodal", "unrecognized request argument", "image input", "invalid_request", "image_url"]

export function classifyHermesVisionProviderError(status: number, text: string): string {
  const lower = text.toLowerCase()
  if (BILLING_HINTS.some((h) => lower.includes(h))) return "vision_provider_billing_refused"
  if (CAPABILITY_HINTS.some((h) => lower.includes(h))) return "vision_provider_capability_refused"
  return status >= 400 ? "vision_provider_http_error" : "vision_provider_bad_response"
}

function extractAnalysisText(row: HermesVisionProviderRow, json: unknown): string | undefined {
  if (!isRecord(json)) return undefined
  if (row.wire === "anthropic") {
    const content = json["content"]
    if (Array.isArray(content)) {
      const text = content.flatMap((part) => (isRecord(part) && part["type"] === "text" ? [str(part["text"]) ?? ""] : [])).join("")
      return text !== "" ? text : undefined
    }
    return undefined
  }
  if (row.wire === "gemini") {
    const candidates = json["candidates"]
    const first = Array.isArray(candidates) && isRecord(candidates[0]) ? candidates[0] : undefined
    const content = first !== undefined && isRecord(first["content"]) ? first["content"] : undefined
    const parts = content !== undefined && Array.isArray(content["parts"]) ? content["parts"] : undefined
    const text = parts?.flatMap((part) => (isRecord(part) ? [str(part["text"]) ?? ""] : [])).join("") ?? ""
    return text !== "" ? text : undefined
  }
  if (row.wire === "responses") {
    const direct = str(json["output_text"])
    if (direct !== undefined) return direct
    const output = json["output"]
    if (Array.isArray(output)) {
      const text = output.flatMap((item) => {
        if (!isRecord(item)) return []
        const parts = item["content"]
        if (!Array.isArray(parts)) return []
        return parts.flatMap((part) => (isRecord(part) ? [str(part["text"]) ?? ""] : []))
      }).join("")
      return text !== "" ? text : undefined
    }
    return undefined
  }
  const choices = json["choices"]
  const first = Array.isArray(choices) && isRecord(choices[0]) ? choices[0] : undefined
  const message = first !== undefined && isRecord(first["message"]) ? first["message"] : undefined
  const content = message?.["content"]
  if (typeof content === "string") return content !== "" ? content : undefined
  if (Array.isArray(content)) {
    const text = content.flatMap((part) => (isRecord(part) ? [str(part["text"]) ?? ""] : [])).join("")
    return text !== "" ? text : undefined
  }
  return undefined
}

export const HERMES_VISION_IMAGE_LOADER_DEP = "hermes-vision-image-loader"
export const HERMES_VISION_FETCHER_DEP = "hermes-vision-fetcher"
const MAX_BASE64_BYTES = 20 * 1024 * 1024
const DEFAULT_MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024

function dataUrlFor(bytes: Uint8Array, mimeType: string): string {
  return `data:${mimeType};base64,${bytesToBase64(bytes)}`
}

export interface HermesVisionImageInput {
  bytes: Uint8Array
  mimeType: string
  width?: number
  height?: number
  sourceKind: "data-url" | "remote-url" | "local-path"
}

export function isHermesVisionImageInput(value: HermesVisionImageInput | HermesVisionResult): value is HermesVisionImageInput {
  return (value as HermesVisionImageInput).bytes instanceof Uint8Array
}

export function createHermesVisionAnalyzeService(deps: HermesVisionDeps = {}) {
  const maxDownloadBytes = deps.maxDownloadBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES

  async function downloadRemote(url: string): Promise<Uint8Array | HermesVisionResult> {
    if (deps.fetcher === undefined) {
      return refusal("hermes_vision_fetcher_missing", "remote image loading requires the injected fetcher dep 'hermes-vision-fetcher'; none was provided", { missingDep: HERMES_VISION_FETCHER_DEP })
    }
    let res: HermesVisionHttpResponse
    try {
      res = await deps.fetcher({ url, method: "GET", headers: { Accept: "image/*,*/*;q=0.8" } })
    } catch (err) {
      return refusal("vision_download_failed", `image download failed: ${errText(err)}`)
    }
    if (res.status >= 400) {
      return refusal("vision_download_failed", `image download returned HTTP ${res.status}`, { status: res.status })
    }
    const bytes = res.bytes ?? (res.text !== undefined ? new TextEncoder().encode(res.text) : undefined)
    if (bytes === undefined || bytes.length === 0) {
      return refusal("vision_download_failed", "image download returned no bytes")
    }
    if (bytes.length > maxDownloadBytes) {
      return refusal("vision_image_too_large", `image too large (${bytes.length} bytes, max ${maxDownloadBytes})`)
    }
    return bytes
  }

  async function materialize(source: string): Promise<HermesVisionImageInput | HermesVisionResult> {
    if (source.startsWith("data:")) {
      const comma = source.indexOf(",")
      const header = comma >= 0 ? source.slice(0, comma) : source
      const payload = comma >= 0 ? source.slice(comma + 1) : ""
      if (!header.toLowerCase().includes(";base64")) {
        return refusal("vision_data_url_unsupported", "only base64 data: image URLs are supported")
      }
      const declared = header.slice("data:".length).split(";")[0]!.toLowerCase()
      const bytes = base64ToBytes(payload)
      return finishMaterialize(bytes, declared === "image/jpg" ? "image/jpeg" : declared, { sourceKind: "data-url" })
    }
    if (/^https?:\/\//i.test(source)) {
      const verdict = checkHermesExtractTarget(source, { allowLoopback: deps.allowLoopbackMedia === true })
      if (!verdict.ok) {
        return refusal(verdict.code, verdict.error)
      }
      const downloaded = await downloadRemote(source)
      if (!(downloaded instanceof Uint8Array)) return downloaded
      return finishMaterialize(downloaded, undefined, { sourceKind: "remote-url" })
    }
    if (deps.loadImage === undefined) {
      return refusal("hermes_vision_image_loader_missing", "local image paths require the injected image-loader dep 'hermes-vision-image-loader'; none was provided", { missingDep: HERMES_VISION_IMAGE_LOADER_DEP })
    }
    let loaded: HermesLoadedImage | Uint8Array
    try {
      loaded = await deps.loadImage(source)
    } catch (err) {
      return refusal("vision_image_load_failed", `local image could not be loaded: ${errText(err)}`)
    }
    if (loaded instanceof Uint8Array) return finishMaterialize(loaded, undefined, { sourceKind: "local-path" })
    return finishMaterialize(loaded.bytes, loaded.mimeType, { sourceKind: "local-path", width: loaded.width, height: loaded.height })
  }

  function finishMaterialize(
    bytes: Uint8Array,
    declaredMime: string | undefined,
    meta: { sourceKind: HermesVisionImageInput["sourceKind"]; width?: number; height?: number },
  ): HermesVisionImageInput | HermesVisionResult {
    if (bytes.length === 0) return refusal("vision_image_empty", "image payload is empty")
    const sniffed = sniffHermesImageMime(bytes)
    const rawMime = sniffed ?? declaredMime
    const mimeType = rawMime === "image/jpg" ? "image/jpeg" : rawMime
    if (mimeType === undefined || mimeType === "") {
      return refusal("vision_image_unsupported_media_type", "image media type could not be determined from bytes or declaration; refusing instead of guessing", {})
    }
    if (!HERMES_VISION_SUPPORTED_MIMES.includes(mimeType)) {
      return refusal("vision_image_unsupported_media_type", `image format '${mimeType}' is not supported inline by vision providers (supported: ${HERMES_VISION_SUPPORTED_MIMES.join(", ")}); convert it to PNG/JPEG first`, { mimeType })
    }
    if (!looksLikeImage(bytes) && sniffed === undefined) {
      return refusal("vision_image_unsupported_media_type", `image bytes do not sniff as a supported raster (declared '${mimeType}')`, { mimeType })
    }
    const encodedApprox = Math.ceil(bytes.length / 3) * 4 + mimeType.length + 16
    if (encodedApprox > MAX_BASE64_BYTES) {
      return refusal("vision_image_too_large", `image too large for vision API: base64 payload exceeds ${MAX_BASE64_BYTES} bytes even before provider encoding`)
    }
    return { bytes, mimeType, width: meta.width, height: meta.height, sourceKind: meta.sourceKind }
  }

  async function deepinfraVisionModel(row: HermesVisionProviderRow, secret: string | undefined): Promise<string | undefined> {
    if (deps.fetcher === undefined) return undefined
    const base = deps.baseUrls?.["deepinfra"] ?? row.baseUrl
    let res: HermesVisionHttpResponse
    try {
      res = await deps.fetcher({ url: `${base}/models`, method: "GET", headers: authHeaders(row, secret) })
    } catch (err) {
      void err
      return undefined
    }
    if (res.status >= 400 || !isRecord(res.json)) return undefined
    const rows = Array.isArray(res.json["data"]) ? res.json["data"] : []
    for (const entry of rows) {
      if (!isRecord(entry)) continue
      const id = str(entry["id"])
      // Hermes profile reads metadata.tags on chat-tagged items; OpenAI-style
      // catalogs carry tags at the top level. Accept either shape.
      const metaTags = isRecord(entry["metadata"]) ? entry["metadata"]["tags"] : undefined
      const tags = Array.isArray(entry["tags"]) ? entry["tags"] : metaTags
      if (id !== undefined && Array.isArray(tags) && tags.some((t) => typeof t === "string" && t.toLowerCase().includes("vision")) && tags.some((t) => typeof t === "string" && t.toLowerCase().includes("chat"))) return id
    }
    return undefined
  }

  function buildRequest(row: HermesVisionProviderRow, base: string, model: string, prompt: string, image: HermesVisionImageInput): { url: string; body: Record<string, unknown> } {
    const root = base.replace(/\/$/, "")
    if (row.wire === "anthropic") {
      return {
        url: `${root}/v1/messages`,
        body: {
          model,
          max_tokens: 1024,
          messages: [{ role: "user", content: [{ type: "text", text: prompt }, { type: "image", source: { type: "base64", media_type: image.mimeType, data: bytesToBase64(image.bytes) } }] }],
        },
      }
    }
    if (row.wire === "responses") {
      return {
        url: `${root}/responses`,
        body: { model, input: [{ role: "user", content: [{ type: "input_text", text: prompt }, { type: "input_image", image_url: dataUrlFor(image.bytes, image.mimeType) }] }] },
      }
    }
    if (row.wire === "gemini") {
      return {
        url: `${root}/models/${model}:generateContent`,
        body: { contents: [{ parts: [{ text: prompt }, { inlineData: { mimeType: image.mimeType, data: bytesToBase64(image.bytes) } }] }] },
      }
    }
    return {
      url: `${root}/chat/completions`,
      body: {
        model,
        temperature: 0.1,
        messages: [{ role: "user", content: [{ type: "text", text: prompt }, { type: "image_url", image_url: { url: dataUrlFor(image.bytes, image.mimeType) } }] }],
      },
    }
  }

  async function callProvider(
    row: HermesVisionProviderRow,
    secret: string | undefined,
    model: string,
    prompt: string,
    image: HermesVisionImageInput,
  ): Promise<HermesVisionResult> {
    if (deps.fetcher === undefined) {
      return refusal("hermes_vision_fetcher_missing", "vision analysis requires the injected fetcher dep 'hermes-vision-fetcher'; none was provided", { missingDep: HERMES_VISION_FETCHER_DEP, provider: row.name })
    }
    const base = deps.baseUrls?.[row.name] ?? row.baseUrl
    if (base === "") {
      return refusal("vision_provider_base_url_missing", `provider '${row.name}' requires a configured base_url (args.base_url or deps.baseUrls.${row.name})`, { provider: row.name, missingDep: "base_url" })
    }
    const req = buildRequest(row, base, model, prompt, image)
    // Hermes _call_vision_llm retries once on an empty (reasoning-only) response.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let res: HermesVisionHttpResponse
      try {
        res = await deps.fetcher({ url: req.url, method: "POST", headers: authHeaders(row, secret), body: req.body })
      } catch (err) {
        return refusal("vision_provider_transport_error", scrub(`provider '${row.name}' transport failed: ${errText(err)}`, secret), { provider: row.name })
      }
      if (res.status >= 400) {
        const detail = scrub(providerErrorText(res.json) ?? res.text ?? `HTTP ${res.status}`, secret)
        const code = classifyHermesVisionProviderError(res.status, detail)
        return refusal(code, `provider '${row.name}' returned HTTP ${res.status}: ${detail}`, { provider: row.name, status: res.status })
      }
      const analysis = extractAnalysisText(row, res.json)
      if (analysis !== undefined && analysis.trim() !== "") {
        return { success: true, ok: true, analysis, provider: row.name, model, mime_type: image.mimeType, image_size_bytes: image.bytes.length }
      }
      if (attempt === 1) {
        return refusal("vision_provider_bad_response", `provider '${row.name}' returned no analysis text (empty after one retry)`, { provider: row.name })
      }
    }
    return refusal("vision_provider_bad_response", `provider '${row.name}' returned no analysis text`, { provider: row.name })
  }

  async function analyze(args: HermesVisionAnalyzeArgs): Promise<HermesVisionResult> {
    const source = str(args["image_url"] ?? args["imageUrl"] ?? args["image"])
    if (source === undefined) return refusal("vision_image_required", "vision_analyze requires a non-empty image_url (http/https URL, local path, or data: URL)")
    const question = str(args["question"] ?? args["prompt"] ?? args["user_prompt"])
    if (question === undefined) return refusal("vision_question_required", "vision_analyze requires a non-empty question")
    // Region shape is validated before any loader/download work; clamping to
    // the real bounds needs the materialized dimensions and happens below.
    let region: HermesVisionRegion | undefined
    if (args["region"] !== undefined) {
      const normalized = normalizeHermesVisionRegion(args["region"])
      if (!normalized.ok) return refusal("vision_region_invalid", normalized.error, { region: args["region"] })
      region = normalized.region
    }
    const materialized = await materialize(source)
    if (!isHermesVisionImageInput(materialized)) return materialized

    let cropNote: string | undefined
    let cropped = false
    let image: HermesVisionImageInput = materialized
    if (region !== undefined) {
      if (image.width !== undefined && image.height !== undefined) {
        const clamped = clampHermesVisionRegion(region, image.width, image.height)
        if (!clamped.ok) return refusal("vision_region_invalid", clamped.error, { region: args["region"] })
        region = clamped.region
      }
      if (deps.cropImage !== undefined) {
        try {
          const out = await deps.cropImage({ bytes: image.bytes, mimeType: image.mimeType, region })
          const outBytes = out instanceof Uint8Array ? out : out.bytes
          const outMime = out instanceof Uint8Array ? image.mimeType : (out.mimeType ?? image.mimeType)
          const checked = finishMaterialize(outBytes, outMime, { sourceKind: image.sourceKind, width: out instanceof Uint8Array ? undefined : out.width, height: out instanceof Uint8Array ? undefined : out.height })
          if (!isHermesVisionImageInput(checked)) return checked
          image = checked
          cropped = true
          cropNote = `Analysis was performed on a cropped region of the original image starting at offset (${region.x}, ${region.y}) with size ${region.width}x${region.height}; coordinates are relative to that crop origin.`
        } catch (err) {
          return refusal("vision_region_crop_failed", `region crop failed: ${errText(err)}`, { region })
        }
      } else {
        // No pixel cropper injected: the validated region is reported and the
        // full image is sent, so the note must not claim a crop happened.
        cropNote = `A region crop [${region.x}, ${region.y}, ${region.x2}, ${region.y2}] was requested but no pixel cropper dep was injected, so the full image was analyzed; coordinates refer to the original image.`
      }
    }

    const providerArg = str(args["provider"])
    const modelArg = str(args["model"])
    const prompt = `Fully describe and explain everything about this image, then answer the following question:\n\n${question}${cropNote !== undefined ? `\n\nNote: ${cropNote}` : ""}`

    async function runRow(row: HermesVisionProviderRow, baseOverride?: string): Promise<HermesVisionResult> {
      const cred = await resolveCredential(deps, row)
      if ("refusal" in cred) return cred.refusal
      let model = modelArg ?? deps.defaultModels?.[row.name] ?? row.defaultModel
      if (model === "" && row.dynamicCatalog === true) {
        const discovered = await deepinfraVisionModel(row, cred.value)
        if (discovered === undefined) {
          return refusal("vision_provider_catalog_empty", "deepinfra live catalog returned no vision+chat model; refusing to guess a model id", { provider: row.name })
        }
        model = discovered
      }
      if (model === "") {
        return refusal("vision_model_required", `provider '${row.name}' requires a vision model id (args.model or deps.defaultModels.${row.name}); refusing to guess`, { provider: row.name })
      }
      if (baseOverride !== undefined) {
        // per-call base override without mutating shared deps
        const overriddenRow: HermesVisionProviderRow = { ...row, baseUrl: baseOverride }
        const result = await callProvider(overriddenRow, cred.value, model, prompt, image)
        return withRegion(result, region, cropped, cropNote)
      }
      const result = await callProvider(row, cred.value, model, prompt, image)
      return withRegion(result, region, cropped, cropNote)
    }

    function withRegion(result: HermesVisionResult, reg: HermesVisionRegion | undefined, wasCropped: boolean, note: string | undefined): HermesVisionResult {
      if (reg === undefined) return result
      return { ...result, region: reg, cropped: wasCropped, ...(note !== undefined && result.success ? { scale_note: note } : {}) }
    }

    const baseOverride = str(args["base_url"])
    if (providerArg !== undefined && providerArg.toLowerCase() !== "auto") {
      const row = hermesVisionProvider(providerArg)
      if (row === undefined) {
        return refusal("vision_provider_unknown", `unknown vision provider '${providerArg}' (Hermes strict backends + main-provider families: ${HERMES_VISION_PROVIDERS.map((r) => r.name).join(", ")})`, { provider: providerArg })
      }
      if (row.name === "custom" && baseOverride === undefined && deps.baseUrls?.["custom"] === undefined) {
        return refusal("vision_provider_base_url_missing", "provider 'custom' requires a configured base_url (args.base_url or deps.baseUrls.custom)", { provider: "custom", missingDep: "base_url" })
      }
      return runRow(row, baseOverride)
    }

    // Auto route (Hermes _vision_auto_route): openrouter -> nous -> deepinfra,
    // first candidate whose credential resolves wins; strict once picked.
    const order = deps.autoProviders ?? HERMES_VISION_AUTO_ORDER
    const triedRefs: string[] = []
    for (const candidate of order) {
      const row = hermesVisionProvider(candidate)
      if (row === undefined) continue
      const ref = deps.secretRefs?.[row.name] ?? (row.envName !== undefined ? `env:${row.envName}` : undefined)
      if (ref !== undefined) triedRefs.push(ref)
      if (deps.resolveSecret === undefined) break
      const value = await resolveSecretValue(deps, ref ?? "")
      if (value !== undefined) return runRow(row, baseOverride)
    }
    if (deps.resolveSecret === undefined) {
      const firstRow = hermesVisionProvider(order[0] ?? "openrouter")
      const ref = firstRow !== undefined ? (deps.secretRefs?.[firstRow.name] ?? (firstRow.envName !== undefined ? `env:${firstRow.envName}` : "env:OPENROUTER_API_KEY")) : "env:OPENROUTER_API_KEY"
      return refusal("missing_credential_ref", `missing credential ref '${ref}' resolver for auto vision routing (tried in order: ${order.join(", ")}); secrets resolve only through the injected W1 resolver`, { missingRef: ref, triedRefs })
    }
    return refusal("missing_credential_ref", `no auto vision provider credential resolved (tried refs: ${triedRefs.join(", ") || "none configured"})`, { triedRefs })
  }

  return { analyze, execute: analyze }
}

export type HermesVisionAnalyzeService = ReturnType<typeof createHermesVisionAnalyzeService>

export function parseHermesVisionAnalyzeConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) return input as Record<string, unknown>
  return {}
}

/** Services-only microlith: claims zero tools. Backs the W5 visionAnalyze dep. */
export function createHermesVisionAnalyzeFeature(deps: HermesVisionDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-vision-analyze",
    apiVersion: 1,
    provides: ["hermes-vision-analyze"],
    configSchema: { parse: parseHermesVisionAnalyzeConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      ctx.services.set("hermes-vision-service", createHermesVisionAnalyzeService(deps))
      ctx.log("hermes-vision-analyze ready", { providers: HERMES_VISION_PROVIDERS.length })
      return {}
    },
  })
}
