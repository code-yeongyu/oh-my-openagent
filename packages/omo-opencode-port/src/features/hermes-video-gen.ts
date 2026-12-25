// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` agent/video_gen_provider.py (capabilities
// fail closed text-only, max_duration 10 default, aspects 16:9..21:9,
// resolutions 480p..1080p, opt-in video_input/audio_input/end_image_url/
// camera_motion specs), agent/video_gen_registry.py (configured-but-
// unregistered fails closed), tools/video_generation_tool.py (undeclared
// media params refused, never dropped; _unsupported_input),
// plugins/video_gen/{deepinfra,fal,openrouter,xai}/__init__.py + plugin.yaml,
// plugins/video_gen/fal/media_ops.py + references.py (RefSpec),
// plugins/image_gen/xai/storage.py (shared).
// W9 rows H770-H776 (S7-V01..V07). Backs W5 deps
// "hermes-video-generate-service" (generate) and "hermes-xai-video-service"
// (edit|extend). Async job state machine is pure over the injected fetcher
// plus clock: bounded poll rounds, no timers, no global fetch.

import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import type { HermesHttpFetcher, HermesHttpRequest, HermesHttpResponse, HermesSecretResolver } from "./hermes-image-gen.ts"

export type { HermesHttpFetcher, HermesHttpRequest, HermesHttpResponse, HermesSecretResolver }

export interface HermesVideoGenDeps {
  fetcher?: HermesHttpFetcher
  resolveSecret?: HermesSecretResolver
  secretRefs?: Record<string, string>
  baseUrls?: Record<string, string>
  nowMs?: () => number
  maxPolls?: number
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

// ---------------------------------------------------------------------------
// Capability gating (V01): undeclared media params are refused, never dropped
// ---------------------------------------------------------------------------

export interface HermesVideoCapabilities {
  textToVideo: boolean
  imageToVideo: boolean
  referenceToVideo: boolean
  videoEdit: boolean
  videoExtend: boolean
  audioInput: boolean
  endImage: boolean
  cameraMotion: boolean
  maxDurationS: number
  maxReferences: number
  aspects: readonly string[]
  resolutions: readonly string[]
}

const BASE_CAPS: HermesVideoCapabilities = {
  textToVideo: true,
  imageToVideo: false,
  referenceToVideo: false,
  videoEdit: false,
  videoExtend: false,
  audioInput: false,
  endImage: false,
  cameraMotion: false,
  maxDurationS: 10,
  maxReferences: 0,
  aspects: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
  resolutions: ["480p", "720p", "1080p"],
}

export interface HermesVideoProviderRow {
  name: string
  baseUrl: string
  envName?: string
  models: readonly string[]
  defaultModel: string
  dynamicCatalog?: boolean
  capabilities: HermesVideoCapabilities
}

export const HERMES_VIDEO_PROVIDERS: readonly HermesVideoProviderRow[] = [
  {
    name: "deepinfra", baseUrl: "https://api.deepinfra.com/v1/openai", envName: "DEEPINFRA_API_KEY", models: [], defaultModel: "", dynamicCatalog: true,
    capabilities: { ...BASE_CAPS, imageToVideo: true, maxDurationS: 10 },
  },
  {
    name: "fal", baseUrl: "https://queue.fal.run", envName: "FAL_KEY",
    models: ["pixverse-v6", "veo-3.1", "seedance-2.0", "seedance-2.5-mini", "minimax-h3", "minimax-h3-max", "minimax-h3-turbo"],
    defaultModel: "pixverse-v6",
    capabilities: { ...BASE_CAPS, imageToVideo: true, referenceToVideo: true, endImage: true, cameraMotion: true, maxReferences: 3, maxDurationS: 15 },
  },
  {
    name: "openrouter", baseUrl: "https://openrouter.ai/api/v1", envName: "OPENROUTER_API_KEY", models: ["minimax/hailuo-3-max"], defaultModel: "minimax/hailuo-3-max", dynamicCatalog: true,
    capabilities: { ...BASE_CAPS, imageToVideo: true, referenceToVideo: true, endImage: true, maxReferences: 4, maxDurationS: 15 },
  },
  {
    name: "xai", baseUrl: "https://api.x.ai/v1", envName: "XAI_API_KEY",
    models: ["grok-imagine-video", "grok-imagine-video-1.5", "grok-imagine-video-1.5-preview", "grok-imagine-video-1.5-2026-05-30"],
    defaultModel: "grok-imagine-video",
    capabilities: { ...BASE_CAPS, imageToVideo: true, referenceToVideo: true, videoEdit: true, videoExtend: true, maxReferences: 3, maxDurationS: 15 },
  },
]

export function hermesVideoProvider(name: string): HermesVideoProviderRow | undefined {
  return HERMES_VIDEO_PROVIDERS.find((row) => row.name === name)
}

// FAL family routing (V03): user picks a family; unknown selections refuse.
export const FAL_VIDEO_FAMILIES: Record<string, { endpoint: string; imageToVideoEndpoint?: string }> = {
  "pixverse-v6": { endpoint: "fal-ai/pixverse/v6/text-to-video", imageToVideoEndpoint: "fal-ai/pixverse/v6/image-to-video" },
  pixverse: { endpoint: "fal-ai/pixverse/v6/text-to-video", imageToVideoEndpoint: "fal-ai/pixverse/v6/image-to-video" },
  "veo-3.1": { endpoint: "fal-ai/veo3.1", imageToVideoEndpoint: "fal-ai/veo3.1/image-to-video" },
  veo: { endpoint: "fal-ai/veo3.1", imageToVideoEndpoint: "fal-ai/veo3.1/image-to-video" },
  "seedance-2.0": { endpoint: "fal-ai/seedance-2.0/text-to-video", imageToVideoEndpoint: "fal-ai/seedance-2.0/image-to-video" },
  "seedance-2.5": { endpoint: "fal-ai/seedance-2.5/text-to-video", imageToVideoEndpoint: "fal-ai/seedance-2.5/image-to-video" },
  "seedance-2.5-mini": { endpoint: "fal-ai/seedance-2.5-mini/text-to-video", imageToVideoEndpoint: "fal-ai/seedance-2.5-mini/image-to-video" },
  "minimax-h3": { endpoint: "fal-ai/minimax-h3/text-to-video", imageToVideoEndpoint: "fal-ai/minimax-h3/image-to-video" },
  "minimax-h3-max": { endpoint: "fal-ai/minimax-h3-max/text-to-video", imageToVideoEndpoint: "fal-ai/minimax-h3-max/image-to-video" },
  "minimax-h3-turbo": { endpoint: "fal-ai/minimax-h3-turbo/text-to-video", imageToVideoEndpoint: "fal-ai/minimax-h3-turbo/image-to-video" },
}

export type HermesVideoJobState = "queued" | "running" | "completed" | "failed" | "unknown"

/** Pure status mapping shared by every provider's poll payload. */
export function hermesVideoJobState(raw: unknown): HermesVideoJobState {
  if (typeof raw !== "string") return "unknown"
  const s = raw.toLowerCase()
  if (s === "completed" || s === "complete" || s === "succeeded" || s === "done" || s === "ready") return "completed"
  if (s === "failed" || s === "error" || s === "cancelled" || s === "canceled") return "failed"
  if (s === "queued" || s === "pending" || s === "submitted") return "queued"
  if (s === "running" || s === "processing" || s === "in_progress" || s === "generating") return "running"
  return "unknown"
}

export interface HermesVideoResult {
  success: boolean
  ok?: boolean
  video?: { url?: string }
  public_url?: string
  model?: string
  prompt?: string
  duration?: number
  provider?: string
  job_id?: string
  state?: HermesVideoJobState
  error?: string
  code?: string
  [key: string]: unknown
}

function refusal(code: string, error: string, extra: Record<string, unknown> = {}): HermesVideoResult {
  return { success: false, ok: false, code, error, ...extra }
}

export interface HermesVideoGenerateArgs {
  prompt?: unknown
  provider?: unknown
  model?: unknown
  duration?: unknown
  aspect_ratio?: unknown
  resolution?: unknown
  image_url?: unknown
  end_image_url?: unknown
  video_url?: unknown
  audio_url?: unknown
  reference_image_urls?: unknown
  camera_motion?: unknown
  camera_motions?: unknown
  [key: string]: unknown
}

/** Capability floor: each declared media input needs the matching capability. */
export function hermesVideoCapabilityRefusal(caps: HermesVideoCapabilities, args: HermesVideoGenerateArgs): HermesVideoResult | undefined {
  const needs: Array<[string, boolean, string]> = [
    ["image_url", args["image_url"] !== undefined, "imageToVideo"],
    ["reference_image_urls", Array.isArray(args["reference_image_urls"]) && (args["reference_image_urls"] as unknown[]).length > 0, "referenceToVideo"],
    ["video_url", args["video_url"] !== undefined, "videoEdit"],
    ["audio_url", args["audio_url"] !== undefined, "audioInput"],
    ["end_image_url", args["end_image_url"] !== undefined, "endImage"],
    ["camera_motion", args["camera_motion"] !== undefined || args["camera_motions"] !== undefined, "cameraMotion"],
  ]
  for (const [field, present, cap] of needs) {
    if (present && caps[cap as keyof HermesVideoCapabilities] !== true) {
      return refusal("video_capability_refused", `video parameter '${field}' requires provider capability '${cap}', which the selected model does not declare; the parameter is refused, never silently dropped`, { field, capability: cap })
    }
  }
  const refs = Array.isArray(args["reference_image_urls"]) ? args["reference_image_urls"].length : 0
  if (refs > caps.maxReferences && caps.referenceToVideo) {
    return refusal("video_capability_refused", `reference_image_urls exceeds the selected model cap of ${caps.maxReferences} (got ${refs})`, { field: "reference_image_urls", capability: "referenceToVideo" })
  }
  return undefined
}

function clampDuration(caps: HermesVideoCapabilities, requested: unknown): number {
  const n = typeof requested === "number" && Number.isFinite(requested) ? requested : caps.maxDurationS
  return Math.min(Math.max(n, 1), caps.maxDurationS)
}

/** xAI storage (I11): a files-cdn public_url becomes the reusable edit/extend input. */
export function hermesXaiPublicUrl(json: unknown): string | undefined {
  if (!isRecord(json)) return undefined
  return str(json["public_url"]) ?? str(json["url"]) ?? str(json["video_url"])
}

export function isPublicVideoUrl(value: unknown): boolean {
  if (typeof value !== "string") return false
  try {
    const url = new URL(value)
    if (url.protocol !== "https:" && url.protocol !== "http:") return false
    const host = url.hostname.toLowerCase()
    if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host.startsWith("10.") || host.startsWith("192.168.") || host.endsWith(".local")) return false
    if (/^172\.(1[6-9]|2[0-9]|3[01])\./.test(host)) return false
    return true
  } catch {
    return false
  }
}

async function resolveCredential(
  deps: HermesVideoGenDeps,
  row: HermesVideoProviderRow,
): Promise<{ value: string } | { refusal: HermesVideoResult }> {
  const ref = deps.secretRefs?.[row.name] ?? (row.envName !== undefined ? `env:${row.envName}` : undefined)
  if (ref === undefined) return { refusal: refusal("hermes_video_credential_ref_missing", `provider '${row.name}' has no credential ref configured`, { provider: row.name }) }
  if (deps.resolveSecret === undefined) {
    return { refusal: refusal("missing_credential_ref", `missing credential ref '${ref}' resolver for provider '${row.name}'; secrets resolve only through the injected W1 resolver`, { provider: row.name, missingRef: ref }) }
  }
  const got = await deps.resolveSecret(ref)
  const value = typeof got === "string" ? got : isRecord(got) && got["ok"] === true ? str(got["value"]) : undefined
  if (value === undefined || value === "") {
    return { refusal: refusal("missing_credential_ref", `credential ref '${ref}' for provider '${row.name}' did not resolve to a value`, { provider: row.name, missingRef: ref }) }
  }
  return { value }
}

export function createHermesVideoGenService(deps: HermesVideoGenDeps = {}) {
  const nowMs = deps.nowMs ?? Date.now
  const maxPolls = deps.maxPolls ?? 25

  async function call(row: HermesVideoProviderRow, secret: string, req: HermesHttpRequest): Promise<HermesHttpResponse | HermesVideoResult> {
    if (deps.fetcher === undefined) {
      return refusal("hermes_video_fetcher_missing", "video generation requires the injected fetcher dep 'hermes-video-fetcher'; none was provided", { missingDep: "hermes-video-fetcher", provider: row.name })
    }
    try {
      return await deps.fetcher({ ...req, headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json", ...req.headers } })
    } catch (err) {
      return refusal("video_provider_transport_error", `provider '${row.name}' transport failed: ${errText(err)}`, { provider: row.name })
    }
  }

  async function pollJob(row: HermesVideoProviderRow, secret: string, url: string, jobId: string): Promise<{ json: unknown } | HermesVideoResult> {
    let state: HermesVideoJobState = "queued"
    for (let round = 0; round < maxPolls; round += 1) {
      const res = await call(row, secret, { url, method: "GET", headers: {} })
      if (!isRecord(res) || res["success"] === false) return res as unknown as HermesVideoResult
      const http = res as unknown as HermesHttpResponse
      if (http.status >= 400) return refusal("video_provider_http_error", `provider '${row.name}' poll returned HTTP ${http.status}`, { provider: row.name, status: http.status, job_id: jobId })
      const json = http.json
      const statusRaw = isRecord(json) ? str(json["status"]) ?? str(json["state"]) : undefined
      state = hermesVideoJobState(statusRaw)
      if (state === "completed") return { json }
      if (state === "failed") return refusal("video_provider_job_failed", `provider '${row.name}' job '${jobId}' failed`, { provider: row.name, job_id: jobId, state })
      void nowMs()
    }
    return refusal("video_provider_poll_exhausted", `provider '${row.name}' job '${jobId}' stayed '${state}' through ${maxPolls} poll rounds`, { provider: row.name, job_id: jobId, state })
  }

  function videoUrlOf(json: unknown): string | undefined {
    if (!isRecord(json)) return undefined
    const direct = str(json["url"]) ?? str(json["video_url"]) ?? str(json["public_url"])
    if (direct !== undefined) return direct
    const video = json["video"]
    if (isRecord(video)) return str(video["url"])
    const output = json["output"]
    if (isRecord(output)) return str(output["url"])
    return undefined
  }

  async function generate(args: HermesVideoGenerateArgs): Promise<HermesVideoResult> {
    const prompt = str(args["prompt"])
    if (prompt === undefined) return refusal("video_prompt_required", "video_generate requires a non-empty prompt string")
    const providerName = str(args["provider"]) ?? "openrouter"
    const row0 = hermesVideoProvider(providerName)
    if (row0 === undefined) {
      return refusal("video_provider_unknown", `unknown video provider '${providerName}' (Hermes registers: ${HERMES_VIDEO_PROVIDERS.map((r) => r.name).join(", ")}); configured-but-unregistered fails closed`, { provider: providerName })
    }
    const capRefusal = hermesVideoCapabilityRefusal(row0.capabilities, args)
    if (capRefusal !== undefined) return { ...capRefusal, provider: providerName }
    const cred = await resolveCredential(deps, row0)
    if ("refusal" in cred) return cred.refusal
    const secret = cred.value
    const base = deps.baseUrls?.[providerName] ?? row0.baseUrl
    const duration = clampDuration(row0.capabilities, args["duration"])
    const aspect = str(args["aspect_ratio"]) ?? "16:9"
    const resolution = str(args["resolution"]) ?? "720p"
    const meta = { prompt, duration, provider: providerName }

    // --- FAL queue families (V03/V04) ---
    if (providerName === "fal") {
      const family = str(args["model"]) ?? row0.defaultModel
      const fam = FAL_VIDEO_FAMILIES[family]
      if (fam === undefined) {
        return refusal("video_provider_model_unknown", `unknown fal video family '${family}'; refusing instead of mapping to another family`, { provider: providerName })
      }
      const hasImage = str(args["image_url"]) !== undefined
      const endpoint = hasImage && fam.imageToVideoEndpoint !== undefined ? fam.imageToVideoEndpoint : fam.endpoint
      const body: Record<string, unknown> = { prompt, duration, aspect_ratio: aspect, ...(hasImage ? { image_url: args["image_url"] } : {}) }
      if (str(args["end_image_url"]) !== undefined) body["end_image_url"] = args["end_image_url"]
      if (args["camera_motion"] !== undefined) body["camera_motion"] = args["camera_motion"]
      if (Array.isArray(args["reference_image_urls"])) body["reference_image_urls"] = args["reference_image_urls"]
      const res = await call(row0, secret, { url: `${base}/${endpoint}`, method: "POST", headers: {}, body })
      if (!isRecord(res) || res["success"] === false) return res as unknown as HermesVideoResult
      const http = res as unknown as HermesHttpResponse
      if (http.status >= 400) return refusal("video_provider_http_error", `provider 'fal' returned HTTP ${http.status}`, { provider: providerName, status: http.status })
      const payload = http.json
      const inlineUrl = videoUrlOf(payload)
      const requestId = isRecord(payload) ? str(payload["request_id"]) ?? str(payload["id"]) : undefined
      if (inlineUrl !== undefined && requestId === undefined) return { success: true, video: { url: inlineUrl }, model: family, ...meta }
      if (requestId === undefined) return refusal("video_provider_bad_response", "fal submit response carried no request_id or video url", { provider: providerName })
      const done = await pollJob(row0, secret, `${base}/${endpoint}/requests/${requestId}`, requestId)
      if (!("json" in done)) return done as unknown as HermesVideoResult
      const url = videoUrlOf((done as { json: unknown }).json)
      if (url === undefined) return refusal("video_provider_bad_response", "fal completed job carried no video url", { provider: providerName })
      return { success: true, video: { url }, model: family, ...meta }
    }

    // --- OpenRouter async videos (V05) ---
    if (providerName === "openrouter") {
      const model = str(args["model"]) ?? row0.defaultModel
      const body: Record<string, unknown> = { model, prompt, duration, aspect_ratio: aspect, resolution }
      if (str(args["image_url"]) !== undefined) body["image_url"] = args["image_url"]
      if (str(args["end_image_url"]) !== undefined) body["end_image_url"] = args["end_image_url"]
      if (Array.isArray(args["reference_image_urls"])) body["reference_image_urls"] = args["reference_image_urls"]
      const res = await call(row0, secret, { url: `${base}/videos`, method: "POST", headers: {}, body })
      if (!isRecord(res) || res["success"] === false) return res as unknown as HermesVideoResult
      const http = res as unknown as HermesHttpResponse
      if (http.status >= 400) return refusal("video_provider_http_error", `provider 'openrouter' returned HTTP ${http.status}`, { provider: providerName, status: http.status })
      const jobId = isRecord(http.json) ? str(http.json["id"]) : undefined
      const inlineUrl = videoUrlOf(http.json)
      if (jobId === undefined) {
        return inlineUrl !== undefined ? { success: true, video: { url: inlineUrl }, model, ...meta } : refusal("video_provider_bad_response", "openrouter submit response carried no job id", { provider: providerName })
      }
      const done = await pollJob(row0, secret, `${base}/videos/${jobId}`, jobId)
      if (!("json" in done)) return done as unknown as HermesVideoResult
      const url = videoUrlOf((done as { json: unknown }).json) ?? `${base}/videos/${jobId}/content`
      return { success: true, video: { url }, model, job_id: jobId, ...meta }
    }

    // --- DeepInfra OpenAI-compatible (V02) ---
    if (providerName === "deepinfra") {
      let model = str(args["model"]) ?? ""
      if (model === "") {
        const res = await call(row0, secret, { url: `${base}/models`, method: "GET", headers: {} })
        if (!isRecord(res) || res["success"] === false) return res as unknown as HermesVideoResult
        const payload = (res as unknown as HermesHttpResponse).json
        const rows = isRecord(payload) && Array.isArray(payload["data"]) ? payload["data"] : []
        const first = rows.find((r) => isRecord(r) && str(r["id"]) !== undefined)
        model = isRecord(first) ? str(first["id"]) ?? "" : ""
        if (model === "") return refusal("video_provider_catalog_empty", "deepinfra live catalog returned no video models; refusing to guess a model id", { provider: providerName })
      }
      const body: Record<string, unknown> = { model, prompt, duration, aspect_ratio: aspect, resolution }
      if (str(args["image_url"]) !== undefined) body["image_url"] = args["image_url"]
      const res = await call(row0, secret, { url: `${base}/videos`, method: "POST", headers: {}, body })
      if (!isRecord(res) || res["success"] === false) return res as unknown as HermesVideoResult
      const http = res as unknown as HermesHttpResponse
      if (http.status >= 400) return refusal("video_provider_http_error", `provider 'deepinfra' returned HTTP ${http.status}`, { provider: providerName, status: http.status })
      const jobId = isRecord(http.json) ? str(http.json["id"]) : undefined
      const inlineUrl = videoUrlOf(http.json)
      if (jobId === undefined) {
        return inlineUrl !== undefined ? { success: true, video: { url: inlineUrl }, model, ...meta } : refusal("video_provider_bad_response", "deepinfra submit response carried no job id", { provider: providerName })
      }
      const done = await pollJob(row0, secret, `${base}/videos/${jobId}`, jobId)
      if (!("json" in done)) return done as unknown as HermesVideoResult
      const url = videoUrlOf((done as { json: unknown }).json) ?? `${base}/videos/${jobId}/content`
      return { success: true, video: { url }, model, job_id: jobId, ...meta }
    }

    // --- xAI videos (V06 generate) ---
    const model = str(args["model"]) ?? row0.defaultModel
    const body: Record<string, unknown> = { model, prompt, duration, aspect_ratio: aspect, resolution }
    if (str(args["image_url"]) !== undefined) body["image_url"] = args["image_url"]
    if (Array.isArray(args["reference_image_urls"])) body["reference_image_urls"] = args["reference_image_urls"]
    const res = await call(row0, secret, { url: `${base}/videos/generations`, method: "POST", headers: {}, body })
    if (!isRecord(res) || res["success"] === false) return res as unknown as HermesVideoResult
    const http = res as unknown as HermesHttpResponse
    if (http.status >= 400) return refusal("video_provider_http_error", `provider 'xai' returned HTTP ${http.status}`, { provider: providerName, status: http.status })
    const jobId = isRecord(http.json) ? str(http.json["request_id"]) ?? str(http.json["id"]) : undefined
    const inlineUrl = videoUrlOf(http.json)
    if (jobId === undefined) {
      return inlineUrl !== undefined
        ? { success: true, video: { url: inlineUrl }, public_url: hermesXaiPublicUrl(http.json), model, ...meta }
        : refusal("video_provider_bad_response", "xai submit response carried no request id or video url", { provider: providerName })
    }
    const done = await pollJob(row0, secret, `${base}/videos/${jobId}`, jobId)
    if (!("json" in done)) return done as unknown as HermesVideoResult
    const doneJson = (done as { json: unknown }).json
    const url = videoUrlOf(doneJson)
    if (url === undefined) return refusal("video_provider_bad_response", "xai completed job carried no video url", { provider: providerName })
    return { success: true, video: { url }, public_url: hermesXaiPublicUrl(doneJson) ?? url, model, job_id: jobId, ...meta }
  }

  async function xaiEditOrExtend(kind: "edit" | "extend", args: HermesVideoGenerateArgs): Promise<HermesVideoResult> {
    const prompt = str(args["prompt"])
    const videoUrl = str(args["video_url"])
    if (prompt === undefined) return refusal("video_prompt_required", `xai_video_${kind} requires a non-empty prompt string`, { provider: "xai" })
    if (videoUrl === undefined || !isPublicVideoUrl(videoUrl)) {
      return refusal("xai_video_url_refused", `xai_video_${kind} requires a public http/https video_url; local or private URLs are refused`, { provider: "xai" })
    }
    const row = hermesVideoProvider("xai")!
    const cred = await resolveCredential(deps, row)
    if ("refusal" in cred) return cred.refusal
    const base = deps.baseUrls?.["xai"] ?? row.baseUrl
    const model = str(args["model"]) ?? row.defaultModel
    const duration = clampDuration(row.capabilities, args["duration"])
    const path = kind === "edit" ? "/videos/edits" : "/videos/extensions"
    const body: Record<string, unknown> = { model, prompt, video_url: videoUrl, ...(kind === "extend" ? { duration } : {}) }
    const res = await call(row, cred.value, { url: `${base}${path}`, method: "POST", headers: {}, body })
    if (!isRecord(res) || res["success"] === false) return res as unknown as HermesVideoResult
    const http = res as unknown as HermesHttpResponse
    if (http.status >= 400) return refusal("video_provider_http_error", `provider 'xai' returned HTTP ${http.status}`, { provider: "xai", status: http.status })
    const jobId = isRecord(http.json) ? str(http.json["request_id"]) ?? str(http.json["id"]) : undefined
    const inlineUrl = videoUrlOf(http.json)
    if (jobId === undefined) {
      return inlineUrl !== undefined
        ? { success: true, video: { url: inlineUrl }, public_url: hermesXaiPublicUrl(http.json) ?? inlineUrl, model, prompt, duration, provider: "xai" }
        : refusal("video_provider_bad_response", `xai ${kind} response carried no request id or video url`, { provider: "xai" })
    }
    const done = await pollJob(row, cred.value, `${base}/videos/${jobId}`, jobId)
    if (!("json" in done)) return done as unknown as HermesVideoResult
    const doneJson = (done as { json: unknown }).json
    const url = videoUrlOf(doneJson)
    if (url === undefined) return refusal("video_provider_bad_response", `xai ${kind} completed job carried no video url`, { provider: "xai" })
    return { success: true, video: { url }, public_url: hermesXaiPublicUrl(doneJson) ?? url, model, prompt, duration, provider: "xai", job_id: jobId }
  }

  return {
    generate,
    execute: generate,
    edit: (args: HermesVideoGenerateArgs) => xaiEditOrExtend("edit", args),
    extend: (args: HermesVideoGenerateArgs) => xaiEditOrExtend("extend", args),
  }
}

export type HermesVideoGenService = ReturnType<typeof createHermesVideoGenService>

export function parseHermesVideoGenConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) return input as Record<string, unknown>
  return {}
}

/** Services-only microlith: claims zero tools. Backs W5 videoGenerate + xaiVideo deps. */
export function createHermesVideoGenFeature(deps: HermesVideoGenDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-video-gen",
    apiVersion: 1,
    provides: ["hermes-video-gen"],
    configSchema: { parse: parseHermesVideoGenConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const service = createHermesVideoGenService(deps)
      ctx.services.set("hermes-video-generate-service", service)
      ctx.services.set("hermes-xai-video-service", service)
      ctx.log("hermes-video-gen ready", { providers: HERMES_VIDEO_PROVIDERS.length })
      return {}
    },
  })
}
