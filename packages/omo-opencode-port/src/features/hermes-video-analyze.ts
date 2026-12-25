// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` tools/vision_tools.py (VIDEO_ANALYZE_SCHEMA,
// _handle_video_analyze aux prompt wrap, _materialize_video,
// _VIDEO_MIME_TYPES, _MAX_VIDEO_BASE64_BYTES 50 MB, _VIDEO_SIZE_WARN_BYTES,
// _VIDEO_ERROR_RULES incl. the google/gemini-2.5-flash video-capable hint,
// video_analyze_tool native-first then sampled fallback on
// is_codex_video_unsupported_error), tools/vision_tools_video_prep.py
// (_DEFAULT_MAX_FRAMES 24, <=1fps uniform sampling, PreparedVideoMedia
// sampled-frames note), agent/auxiliary_client.py (auto order
// openrouter -> nous -> deepinfra, async_call_llm video_url parts),
// agent/codex_responses_adapter.py (raw video parts rejected on Responses
// routes, hence the sampled lane), agent/gemini_urls.py (native
// generateContent base). W9 rows H049/H050 (S7 sections 1-3). Backs the W5
// video_analyze shell dep "hermes-video-service" (methods analyze|execute).
//
// Two lanes, both protocol-complete over injected deps (no spawn here; the
// ffmpeg binary is the W9-terminal territory seam):
//   1. Native: video-capable wire families (openai-chat video_url part,
//      gemini inlineData) over the injected fetcher. Responses/anthropic
//      wires reject raw video (evidenced above), so they route to lane 2.
//   2. Sampled: injected frameSampler dep extracts frames at timestamps,
//      each frame is analyzed through the injected hermes-vision-service
//      dep, and a pure temporal merge dedupes consecutive identical answers
//      into a timestamped transcript. Missing sampler/vision deps refuse
//      by exact dep name. Credentials resolve at use-time via the W1
//      resolver by ref and are scrubbed from provider error text.

import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import type { HermesHttpResponse, HermesSecretResolver } from "./hermes-image-gen.ts"
import { checkHermesExtractTarget } from "./hermes-web-search.ts"
import {
  HERMES_VISION_AUTO_ORDER,
  HERMES_VISION_PROVIDERS,
  hermesVisionProvider,
  classifyHermesVisionProviderError,
  type HermesVisionProviderRow,
  type HermesVisionResult,
} from "./hermes-vision-analyze.ts"

export type { HermesSecretResolver }

export type HermesVideoHttpResponse = HermesHttpResponse & { bytes?: Uint8Array }
export type HermesVideoHttpFetcher = (req: {
  url: string
  method: string
  headers: Record<string, string>
  body?: unknown
}) => Promise<HermesVideoHttpResponse>

export interface HermesVideoSampleInput {
  kind: "url" | "path" | "data-url"
  source: string
  mimeType?: string
}

export interface HermesSampledFrameRaw {
  timestampSeconds?: unknown
  timestamp_seconds?: unknown
  atSeconds?: unknown
  timestamp?: unknown
  imageUrl?: unknown
  image_url?: unknown
  dataUrl?: unknown
  url?: unknown
  bytesBase64?: unknown
  data?: unknown
  mimeType?: unknown
  mediaType?: unknown
  path?: unknown
  [key: string]: unknown
}

export interface HermesVideoFrame {
  timestampSeconds: number
  imageUrl?: string
  bytesBase64?: string
  mimeType?: string
  path?: string
}

export type HermesFrameSampler = (
  input: HermesVideoSampleInput,
  timestamps: readonly number[],
) => Promise<HermesVideoFrame[] | readonly HermesSampledFrameRaw[] | { frames: readonly HermesSampledFrameRaw[] }>

export type HermesVideoLoader = (path: string) => Promise<{ bytes: Uint8Array; mimeType?: string } | Uint8Array>

export type HermesVisionAnalyzeLike =
  | ((args: Record<string, unknown>) => Promise<unknown>)
  | { analyze: (args: Record<string, unknown>) => Promise<unknown> }
  | { execute: (args: Record<string, unknown>) => Promise<unknown> }

export interface HermesVideoAnalyzeDeps {
  fetcher?: HermesVideoHttpFetcher
  resolveSecret?: HermesSecretResolver
  secretRefs?: Record<string, string>
  baseUrls?: Record<string, string>
  defaultModels?: Record<string, string>
  /** Frame extraction seam (ffmpeg lives behind this dep). */
  frameSampler?: HermesFrameSampler
  /** Per-frame vision service (the hermes-vision-analyze service). */
  visionService?: HermesVisionAnalyzeLike
  loadVideo?: HermesVideoLoader
  allowLoopbackMedia?: boolean
  autoProviders?: readonly string[]
  maxVideoBytes?: number
  maxFrames?: number
}

export const HERMES_VIDEO_FRAME_SAMPLER_DEP = "hermes-video-frame-sampler"
export const HERMES_VIDEO_LOADER_DEP = "hermes-video-loader"
export const HERMES_VIDEO_FETCHER_DEP = "hermes-video-fetcher"
export const HERMES_VISION_SERVICE_DEP = "hermes-vision-service"

export const HERMES_VIDEO_MIME_TYPES: Record<string, string> = {
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/mov",
  ".avi": "video/mp4",
  ".mkv": "video/mp4",
  ".mpeg": "video/mpeg",
  ".mpg": "video/mpeg",
}

export function hermesVideoMimeForSource(source: string): string | undefined {
  const clean = source.split(/[?#]/)[0] ?? source
  const dot = clean.lastIndexOf(".")
  if (dot < 0) return undefined
  return HERMES_VIDEO_MIME_TYPES[clean.slice(dot).toLowerCase()]
}

export function hermesVideoSampleTimestamps(durationSeconds: number, maxFrames = 24): number[] {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return [0]
  const count = Math.max(1, Math.min(maxFrames, Math.ceil(durationSeconds)))
  if (count === 1) return [0]
  const step = durationSeconds / count
  return Array.from({ length: count }, (_v, i) => Math.round(i * step * 1000) / 1000)
}

const VIDEO_UNSUPPORTED_HINTS = ["does not support", "not support video", "content_policy", "multimodal", "unrecognized request argument", "video input", "video_url", "codex responses does not support"]

export function isHermesVideoUnsupportedError(text: string): boolean {
  const lower = text.toLowerCase()
  return VIDEO_UNSUPPORTED_HINTS.some((h) => lower.includes(h))
}

export function normalizeHermesSampledFrame(raw: unknown, fallbackTimestampSeconds = 0): HermesVideoFrame | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  const tsRaw = rec["timestampSeconds"] ?? rec["timestamp_seconds"] ?? rec["atSeconds"] ?? rec["timestamp"]
  const fallback = typeof fallbackTimestampSeconds === "number" && Number.isFinite(fallbackTimestampSeconds) && fallbackTimestampSeconds >= 0 ? fallbackTimestampSeconds : 0
  const timestampSeconds = typeof tsRaw === "number" && Number.isFinite(tsRaw) && tsRaw >= 0 ? tsRaw : fallback
  const imageUrl = typeof rec["imageUrl"] === "string" && rec["imageUrl"] !== "" ? rec["imageUrl"]
    : typeof rec["image_url"] === "string" && rec["image_url"] !== "" ? rec["image_url"]
    : typeof rec["dataUrl"] === "string" && rec["dataUrl"] !== "" ? rec["dataUrl"]
    : typeof rec["url"] === "string" && rec["url"] !== "" ? rec["url"] : undefined
  const bytesBase64 = typeof rec["bytesBase64"] === "string" && rec["bytesBase64"] !== "" ? rec["bytesBase64"]
    : typeof rec["data"] === "string" && rec["data"] !== "" ? rec["data"] : undefined
  const mimeType = typeof rec["mimeType"] === "string" && rec["mimeType"] !== "" ? rec["mimeType"]
    : typeof rec["mediaType"] === "string" && rec["mediaType"] !== "" ? rec["mediaType"] : undefined
  const path = typeof rec["path"] === "string" && rec["path"] !== "" ? rec["path"] : undefined
  if (imageUrl === undefined && bytesBase64 === undefined && path === undefined) return undefined
  return { timestampSeconds, imageUrl, bytesBase64, mimeType, path }
}

export interface HermesVideoTranscriptEntry {
  timestampSeconds: number
  timestamp_seconds: number
  timestamp: string
  analysis: string
  repeats: number
}

export interface HermesVideoFrameAnalysis {
  timestampSeconds: number
  analysis: string
}

function formatVideoTimestamp(seconds: number): string {
  const whole = Math.floor(seconds)
  const minutes = Math.floor(whole / 60)
  const secs = whole % 60
  return `${minutes}:${String(secs).padStart(2, "0")}`
}

function normalizeAnalysisKey(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, " ")
}

/** Pure temporal merge: sorted transcript, consecutive identical answers collapse. */
export function mergeHermesVideoFrameAnalyses(frames: readonly HermesVideoFrameAnalysis[]): {
  transcript: HermesVideoTranscriptEntry[]
  analysis: string
} {
  const sorted = [...frames].sort((a, b) => a.timestampSeconds - b.timestampSeconds)
  const transcript: HermesVideoTranscriptEntry[] = []
  for (const frame of sorted) {
    const text = frame.analysis.trim()
    if (text === "") continue
    const last = transcript[transcript.length - 1]
    if (last !== undefined && normalizeAnalysisKey(last.analysis) === normalizeAnalysisKey(text)) {
      last.repeats += 1
      continue
    }
    transcript.push({
      timestampSeconds: frame.timestampSeconds,
      timestamp_seconds: frame.timestampSeconds,
      timestamp: formatVideoTimestamp(frame.timestampSeconds),
      analysis: text,
      repeats: 1,
    })
  }
  const analysis = transcript.map((entry) => `[${entry.timestamp}] ${entry.analysis}`).join("\n")
  return { transcript, analysis }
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
const SUPPORTED_VIDEO_MIMES: ReadonlySet<string> = new Set(Object.values(HERMES_VIDEO_MIME_TYPES))

export interface HermesVideoAnalyzeArgs {
  video_url?: unknown
  videoUrl?: unknown
  video?: unknown
  question?: unknown
  prompt?: unknown
  provider?: unknown
  model?: unknown
  base_url?: unknown
  timestamps?: unknown
  frame_timestamps?: unknown
  duration_seconds?: unknown
  durationSeconds?: unknown
  [key: string]: unknown
}

export interface HermesVideoAnalyzeResult {
  success: boolean
  ok?: boolean
  analysis?: string
  provider?: string
  model?: string
  mode?: "native-video" | "sampled-frames"
  mime_type?: string
  video_size_bytes?: number
  frame_count?: number
  transcript?: HermesVideoTranscriptEntry[]
  frame_errors?: Array<{ timestampSeconds: number; code: string; error: string }>
  scale_note?: string
  error?: string
  code?: string
  status?: number
  missingDep?: string
  missingRef?: string
  [key: string]: unknown
}

function refusal(code: string, error: string, extra: Record<string, unknown> = {}): HermesVideoAnalyzeResult {
  return { success: false, ok: false, code, error, ...extra }
}

const DEFAULT_MAX_VIDEO_BYTES = 50 * 1024 * 1024

async function resolveSecretValue(deps: HermesVideoAnalyzeDeps, ref: string): Promise<string | undefined> {
  if (deps.resolveSecret === undefined) return undefined
  const got = await deps.resolveSecret(ref)
  if (typeof got === "string") return got !== "" ? got : undefined
  if (isRecord(got) && got["ok"] === true) return str(got["value"])
  return undefined
}

async function resolveCredential(
  deps: HermesVideoAnalyzeDeps,
  row: HermesVisionProviderRow,
): Promise<{ value?: string } | { refusal: HermesVideoAnalyzeResult }> {
  const ref = deps.secretRefs?.[row.name] ?? (row.envName !== undefined ? `env:${row.envName}` : undefined)
  if (ref === undefined) return { value: undefined }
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

function extractText(row: HermesVisionProviderRow, json: unknown): string | undefined {
  if (!isRecord(json)) return undefined
  if (row.wire === "gemini") {
    const candidates = json["candidates"]
    const first = Array.isArray(candidates) && isRecord(candidates[0]) ? candidates[0] : undefined
    const content = first !== undefined && isRecord(first["content"]) ? first["content"] : undefined
    const parts = content !== undefined && Array.isArray(content["parts"]) ? content["parts"] : undefined
    const text = parts?.flatMap((part) => (isRecord(part) ? [str(part["text"]) ?? ""] : [])).join("") ?? ""
    return text !== "" ? text : undefined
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

async function invokeVisionService(service: HermesVisionAnalyzeLike, args: Record<string, unknown>): Promise<unknown> {
  if (typeof service === "function") return service(args)
  const record = service as Record<string, unknown>
  const fn = record["analyze"] ?? record["execute"]
  if (typeof fn !== "function") throw new Error("vision service dep is present but not callable (no analyze/execute method)")
  return (fn as (a: Record<string, unknown>) => Promise<unknown>).call(service, args)
}

export function createHermesVideoAnalyzeService(deps: HermesVideoAnalyzeDeps = {}) {
  const maxVideoBytes = deps.maxVideoBytes ?? DEFAULT_MAX_VIDEO_BYTES
  const maxFrames = deps.maxFrames ?? 24

  function frameImageRef(frame: HermesVideoFrame): string | undefined {
    if (frame.imageUrl !== undefined) return frame.imageUrl
    if (frame.bytesBase64 !== undefined) return `data:${frame.mimeType ?? "image/jpeg"};base64,${frame.bytesBase64}`
    return frame.path
  }

  function parseTimestamps(args: HermesVideoAnalyzeArgs): number[] {
    const raw = args["timestamps"] ?? args["frame_timestamps"]
    const valid: number[] = []
    if (Array.isArray(raw)) {
      for (const value of raw) {
        if (typeof value === "number" && Number.isFinite(value) && value >= 0) valid.push(value)
      }
    }
    if (valid.length > 0) return [...new Set(valid)].sort((a, b) => a - b).slice(0, maxFrames)
    const duration = typeof args["duration_seconds"] === "number" ? args["duration_seconds"]
      : typeof args["durationSeconds"] === "number" ? args["durationSeconds"] : undefined
    if (duration !== undefined) return hermesVideoSampleTimestamps(duration, maxFrames)
    return [0]
  }

  async function callVisionFrame(frame: HermesVideoFrame, question: string, providerArg: string | undefined, modelArg: string | undefined): Promise<HermesVisionResult> {
    const service = deps.visionService!
    const ref = frameImageRef(frame)
    const out = await invokeVisionService(service, {
      image_url: ref,
      question: `This is a frame sampled at ${frame.timestampSeconds} seconds from a video. Describe what is shown in this frame, then answer: ${question}`,
      ...(providerArg !== undefined ? { provider: providerArg } : {}),
      ...(modelArg !== undefined ? { model: modelArg } : {}),
    })
    if (!isRecord(out)) return { success: false, ok: false, code: "vision_provider_bad_response", error: "vision service returned a non-object result" }
    return out as HermesVisionResult
  }

  async function sampledLane(
    args: HermesVideoAnalyzeArgs,
    input: HermesVideoSampleInput,
    question: string,
  ): Promise<HermesVideoAnalyzeResult> {
    if (deps.frameSampler === undefined) {
      return refusal("hermes_video_frame_sampler_missing", "sampled video analysis requires the injected frame-sampler dep 'hermes-video-frame-sampler'; none was provided (the ffmpeg binary lane is owned by the terminal seam)", { missingDep: HERMES_VIDEO_FRAME_SAMPLER_DEP })
    }
    if (deps.visionService === undefined) {
      return refusal("hermes_video_vision_service_missing", "sampled video analysis requires the injected vision service dep 'hermes-vision-service'; none was provided", { missingDep: HERMES_VISION_SERVICE_DEP })
    }
    // The sampler is an ffmpeg seam that may fetch remote URLs itself; the
    // SSRF floor still applies before the source is handed to it.
    if (input.kind === "url") {
      const verdict = checkHermesExtractTarget(input.source, { allowLoopback: deps.allowLoopbackMedia === true })
      if (!verdict.ok) return refusal(verdict.code, verdict.error)
    }
    const timestamps = parseTimestamps(args)
    let frames: HermesVideoFrame[]
    try {
      const raw = await deps.frameSampler(input, timestamps)
      const list: readonly unknown[] = Array.isArray(raw) ? raw : isRecord(raw) && Array.isArray(raw["frames"]) ? (raw["frames"] as unknown[]) : []
      const normalized = list
        .map((frameRaw, index) => normalizeHermesSampledFrame(frameRaw, timestamps[index] ?? timestamps[timestamps.length - 1] ?? 0))
        .filter((f): f is HermesVideoFrame => f !== undefined)
      if (normalized.length === 0) {
        return refusal("video_frame_sampling_empty", "frame sampler returned no usable frames for this video", { timestamps })
      }
      frames = normalized.sort((a, b) => a.timestampSeconds - b.timestampSeconds)
    } catch (err) {
      return refusal("video_frame_sampling_failed", `frame sampling failed: ${errText(err)}`, { timestamps })
    }
    const analyses: HermesVideoFrameAnalysis[] = []
    const frameErrors: Array<{ timestampSeconds: number; code: string; error: string }> = []
    const providerArg = str(args["provider"])
    const modelArg = str(args["model"])
    for (const frame of frames) {
      let result: HermesVisionResult
      try {
        result = await callVisionFrame(frame, question, providerArg, modelArg)
      } catch (err) {
        frameErrors.push({ timestampSeconds: frame.timestampSeconds, code: "vision_provider_transport_error", error: errText(err) })
        continue
      }
      if (result.success && typeof result.analysis === "string" && result.analysis.trim() !== "") {
        analyses.push({ timestampSeconds: frame.timestampSeconds, analysis: result.analysis })
      } else {
        frameErrors.push({ timestampSeconds: frame.timestampSeconds, code: result.code ?? "vision_analysis_failed", error: result.error ?? "frame analysis returned no text" })
      }
    }
    if (analyses.length === 0) {
      const first = frameErrors[0]
      return refusal("video_frame_analysis_failed", `all ${frames.length} sampled frames failed vision analysis (first: ${first?.code ?? "unknown"} at ${first?.timestampSeconds ?? 0}s)`, { frame_errors: frameErrors, frame_count: frames.length })
    }
    const merged = mergeHermesVideoFrameAnalyses(analyses)
    const note = `Video sampled for analysis: ${frames.length} frames; ${merged.transcript.length} distinct segments.`
    return {
      success: true,
      ok: true,
      analysis: merged.analysis,
      mode: "sampled-frames",
      frame_count: frames.length,
      transcript: merged.transcript,
      ...(frameErrors.length > 0 ? { frame_errors: frameErrors } : {}),
      scale_note: note,
      ...(str(args["provider"]) !== undefined ? { provider: str(args["provider"]) } : {}),
      ...(str(args["model"]) !== undefined ? { model: str(args["model"]) } : {}),
    }
  }

  async function downloadBytes(url: string): Promise<Uint8Array | HermesVideoAnalyzeResult> {
    if (deps.fetcher === undefined) {
      return refusal("hermes_video_fetcher_missing", "video download requires the injected fetcher dep 'hermes-video-fetcher'; none was provided", { missingDep: HERMES_VIDEO_FETCHER_DEP })
    }
    let res: HermesVideoHttpResponse
    try {
      res = await deps.fetcher({ url, method: "GET", headers: { Accept: "video/*,*/*;q=0.8" } })
    } catch (err) {
      return refusal("video_download_failed", `video download failed: ${errText(err)}`)
    }
    if (res.status >= 400) return refusal("video_download_failed", `video download returned HTTP ${res.status}`, { status: res.status })
    const bytes = res.bytes ?? (res.text !== undefined ? new TextEncoder().encode(res.text) : undefined)
    if (bytes === undefined || bytes.length === 0) return refusal("video_download_failed", "video download returned no bytes")
    if (bytes.length > maxVideoBytes) return refusal("video_too_large", `video too large (${bytes.length} bytes, max ${maxVideoBytes})`)
    return bytes
  }

  async function nativeLane(
    args: HermesVideoAnalyzeArgs,
    row: HermesVisionProviderRow,
    source: string,
    question: string,
    fullPrompt: string,
  ): Promise<HermesVideoAnalyzeResult> {
    const cred = await resolveCredential(deps, row)
    if ("refusal" in cred) return cred.refusal
    let model = str(args["model"]) ?? deps.defaultModels?.[row.name] ?? row.defaultModel
    if (model === "") {
      return refusal("video_model_required", `provider '${row.name}' requires a video-capable model id (args.model or deps.defaultModels.${row.name}); refusing to guess`, { provider: row.name })
    }
    const base = str(args["base_url"]) ?? deps.baseUrls?.[row.name] ?? row.baseUrl
    if (base === "") {
      return refusal("video_provider_base_url_missing", `provider '${row.name}' requires a configured base_url`, { provider: row.name, missingDep: "base_url" })
    }
    if (deps.fetcher === undefined) {
      return refusal("hermes_video_fetcher_missing", "native video analysis requires the injected fetcher dep 'hermes-video-fetcher'; none was provided", { missingDep: HERMES_VIDEO_FETCHER_DEP, provider: row.name })
    }

    // Materialize the video reference per wire family. Hermes materializes
    // every source to bytes first (_materialize_video), then sends a base64
    // data URL on chat wires or inlineData bytes on the Gemini wire.
    let videoUrlPart: string | undefined
    let inlineBytes: Uint8Array | undefined
    let mimeType = source.startsWith("data:") ? "video/mp4" : (hermesVideoMimeForSource(source) ?? "video/mp4")
    let sizeBytes: number | undefined
    if (source.startsWith("data:")) {
      const comma = source.indexOf(",")
      const header = comma >= 0 ? source.slice(0, comma) : source
      const payload = comma >= 0 ? source.slice(comma + 1) : ""
      const declared = header.slice("data:".length).split(";")[0]!.toLowerCase()
      if (declared !== "") mimeType = declared
      if (!SUPPORTED_VIDEO_MIMES.has(mimeType)) {
        return refusal("video_format_unsupported", `Unsupported video media type '${mimeType}'. Supported: ${[...SUPPORTED_VIDEO_MIMES].join(", ")}`, { provider: row.name })
      }
      if (source.length > maxVideoBytes) return refusal("video_too_large", `video data URL exceeds the ${maxVideoBytes} byte cap`)
      const decoded = base64ToBytes(payload)
      sizeBytes = decoded.length
      if (row.wire === "gemini") inlineBytes = decoded
      else videoUrlPart = `data:${mimeType};base64,${bytesToBase64(decoded)}`
    } else if (/^https?:\/\//i.test(source)) {
      const verdict = checkHermesExtractTarget(source, { allowLoopback: deps.allowLoopbackMedia === true })
      if (!verdict.ok) return refusal(verdict.code, verdict.error)
      const downloaded = await downloadBytes(source)
      if (!(downloaded instanceof Uint8Array)) return downloaded
      sizeBytes = downloaded.length
      if (row.wire === "gemini") inlineBytes = downloaded
      else videoUrlPart = `data:${mimeType};base64,${bytesToBase64(downloaded)}`
    } else {
      if (deps.loadVideo === undefined) {
        return refusal("hermes_video_loader_missing", "local video paths require the injected video-loader dep 'hermes-video-loader'; none was provided", { missingDep: HERMES_VIDEO_LOADER_DEP, provider: row.name })
      }
      let loaded: { bytes: Uint8Array; mimeType?: string } | Uint8Array
      try {
        loaded = await deps.loadVideo(source)
      } catch (err) {
        return refusal("video_load_failed", `local video could not be loaded: ${errText(err)}`, { provider: row.name })
      }
      const bytes = loaded instanceof Uint8Array ? loaded : loaded.bytes
      if (!(loaded instanceof Uint8Array) && loaded.mimeType !== undefined) mimeType = loaded.mimeType
      if (!SUPPORTED_VIDEO_MIMES.has(mimeType)) {
        return refusal("video_format_unsupported", `Unsupported video media type '${mimeType}'. Supported: ${[...SUPPORTED_VIDEO_MIMES].join(", ")}`, { provider: row.name })
      }
      if (bytes.length > maxVideoBytes) return refusal("video_too_large", `video too large (${bytes.length} bytes, max ${maxVideoBytes})`, { provider: row.name })
      sizeBytes = bytes.length
      if (row.wire === "gemini") inlineBytes = bytes
      else videoUrlPart = `data:${mimeType};base64,${bytesToBase64(bytes)}`
    }

    const root = base.replace(/\/$/, "")
    let url: string
    let body: Record<string, unknown>
    if (row.wire === "gemini") {
      url = `${root}/models/${model}:generateContent`
      body = { contents: [{ parts: [{ text: fullPrompt }, { inlineData: { mimeType, data: bytesToBase64(inlineBytes ?? new Uint8Array()) } }] }] }
    } else {
      url = `${root}/chat/completions`
      body = {
        model,
        temperature: 0.1,
        messages: [{ role: "user", content: [{ type: "text", text: fullPrompt }, { type: "video_url", video_url: { url: videoUrlPart ?? "" } }] }],
      }
    }
    let res: HermesVideoHttpResponse
    try {
      res = await deps.fetcher({ url, method: "POST", headers: authHeaders(row, cred.value), body })
    } catch (err) {
      return refusal("video_provider_transport_error", scrub(`provider '${row.name}' transport failed: ${errText(err)}`, cred.value), { provider: row.name })
    }
    if (res.status >= 400) {
      const detail = scrub(providerErrorText(res.json) ?? res.text ?? `HTTP ${res.status}`, cred.value)
      if (isHermesVideoUnsupportedError(detail)) {
        return nativeLaneFallback(args, source, question, fullPrompt, row, detail)
      }
      const code = classifyHermesVisionProviderError(res.status, detail)
      return refusal(code.replace("vision_", "video_"), `provider '${row.name}' returned HTTP ${res.status}: ${detail}`, { provider: row.name, status: res.status })
    }
    const analysis = extractText(row, res.json)
    if (analysis === undefined || analysis.trim() === "") {
      return refusal("video_provider_bad_response", `provider '${row.name}' returned no analysis text`, { provider: row.name })
    }
    return {
      success: true,
      ok: true,
      analysis,
      provider: row.name,
      model,
      mode: "native-video",
      mime_type: mimeType,
      ...(sizeBytes !== undefined ? { video_size_bytes: sizeBytes } : {}),
    }
  }

  async function nativeLaneFallback(
    args: HermesVideoAnalyzeArgs,
    source: string,
    question: string,
    fullPrompt: string,
    row: HermesVisionProviderRow,
    detail: string,
  ): Promise<HermesVideoAnalyzeResult> {
    // Hermes: a Responses route rejecting raw video falls back to sampled frames.
    const input = sampleInputFor(source)
    const result = await sampledLane(args, input, question)
    if (!result.success && deps.frameSampler === undefined) {
      return refusal("video_provider_video_unsupported", `provider '${row.name}' rejected raw video (${detail}) and the sampled-frames fallback dep 'hermes-video-frame-sampler' is absent`, { provider: row.name, missingDep: HERMES_VIDEO_FRAME_SAMPLER_DEP })
    }
    return result
  }

  function sampleInputFor(source: string): HermesVideoSampleInput {
    if (source.startsWith("data:")) {
      const mime = source.slice(5).split(";")[0]
      return { kind: "data-url", source, mimeType: mime !== "" ? mime : undefined }
    }
    if (/^https?:\/\//i.test(source)) return { kind: "url", source, mimeType: hermesVideoMimeForSource(source) }
    return { kind: "path", source, mimeType: hermesVideoMimeForSource(source) }
  }

  async function analyze(args: HermesVideoAnalyzeArgs): Promise<HermesVideoAnalyzeResult> {
    const rawSource = str(args["video_url"] ?? args["videoUrl"] ?? args["video"])
    if (rawSource === undefined) return refusal("video_url_required", "video_analyze requires a non-empty video_url (http/https URL, local path, or data: URL)")
    // Hermes _materialize_video strips a leading file:// before treating the
    // remainder as a local path (tools/vision_tools.py:1098).
    const source = rawSource.startsWith("file://") ? rawSource.slice("file://".length) : rawSource
    const question = str(args["question"] ?? args["prompt"])
    if (question === undefined) return refusal("video_question_required", "video_analyze requires a non-empty question")
    if (!source.startsWith("data:") && !/^https?:\/\//i.test(source) && hermesVideoMimeForSource(source) === undefined) {
      return refusal("video_format_unsupported", `Unsupported video format for '${source}'. Supported: ${Object.keys(HERMES_VIDEO_MIME_TYPES).join(", ")}`)
    }
    const fullPrompt = `Fully describe and explain everything happening in this video, including visual content, motion, audio cues, text overlays, and scene transitions. Then answer the following question:\n\n${question}`
    const providerArg = str(args["provider"])

    if (providerArg !== undefined && providerArg.toLowerCase() !== "auto") {
      const row = hermesVisionProvider(providerArg)
      if (row === undefined) {
        return refusal("video_provider_unknown", `unknown video provider '${providerArg}' (Hermes vision providers: ${HERMES_VISION_PROVIDERS.map((r) => r.name).join(", ")})`, { provider: providerArg })
      }
      if (!row.nativeVideo) {
        // Evidenced: Responses routes reject raw video parts
        // (agent/codex_responses_adapter.py:464); the direct Anthropic wire
        // is not an anthropic-compatible video-block endpoint (the compat
        // set is minimax-only, agent/auxiliary_client.py:6221-6241), so it
        // also cannot take a native video part here. Sampled frames are the
        // only honest lane for both families.
        return sampledLane(args, sampleInputFor(source), question)
      }
      return nativeLane(args, row, source, question, fullPrompt)
    }

    // Auto: first native-video candidate whose credential resolves.
    const order = deps.autoProviders ?? HERMES_VISION_AUTO_ORDER
    if (deps.resolveSecret !== undefined) {
      for (const candidate of order) {
        const row = hermesVisionProvider(candidate)
        if (row === undefined || !row.nativeVideo) continue
        const ref = deps.secretRefs?.[row.name] ?? (row.envName !== undefined ? `env:${row.envName}` : undefined)
        if (ref === undefined) continue
        const value = await resolveSecretValue(deps, ref)
        if (value !== undefined) return nativeLane(args, row, source, question, fullPrompt)
      }
      // No native credential: the sampled lane can still answer via the vision service.
      return sampledLane(args, sampleInputFor(source), question)
    }
    return sampledLane(args, sampleInputFor(source), question)
  }

  return { analyze, execute: analyze }
}

export type HermesVideoAnalyzeService = ReturnType<typeof createHermesVideoAnalyzeService>

export function parseHermesVideoAnalyzeConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) return input as Record<string, unknown>
  return {}
}

/** Services-only microlith: claims zero tools. Backs the W5 videoAnalyze dep. */
export function createHermesVideoAnalyzeFeature(deps: HermesVideoAnalyzeDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-video-analyze",
    apiVersion: 1,
    provides: ["hermes-video-analyze"],
    configSchema: { parse: parseHermesVideoAnalyzeConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      ctx.services.set("hermes-video-service", createHermesVideoAnalyzeService(deps))
      ctx.log("hermes-video-analyze ready", { providers: HERMES_VISION_AUTO_ORDER.length })
      return {}
    },
  })
}
