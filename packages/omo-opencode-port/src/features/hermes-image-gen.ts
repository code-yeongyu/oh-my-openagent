// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` agent/image_gen_provider.py (ABC
// generate(prompt, aspect_ratio, image_url, reference_image_urls), aspects
// landscape|square|portrait), agent/image_gen_registry.py (legacy default
// fal), plugins/image_gen/_common.py (OPENAI_SIZES 1536x1024/1024x1024/
// 1024x1536, gpt-image-2 quality tiers as virtual ids, resolve_static_model
// precedence), plugins/image_gen/{deepinfra,fal,krea,meta-ai,openai,
// openai-codex,openrouter,xai}/__init__.py + plugin.yaml env names,
// plugins/image_gen/xai/storage.py (storage_options), tools/
// image_generation_catalog.py (FAL_MODELS payload whitelists, pinned keys,
// upscale=False), tools/image_generation_managed.py + tools/
// image_generation_tool.py (managed-vs-BYO split: stored provider `nous`
// routes by model id fal|krea|portal, strict, no silent fallback).
// W9 rows H757-H769 (S7-I01..I13). Backs the W5 image_generate shell dep
// "hermes-image-generate-service" (methods generate|execute).
//
// Protocol-complete over injected fetchers: features never call global
// fetch at import and never spawn. Credentials resolve at use-time through
// the injected W1 secret resolver by ref (env:NAME default per provider);
// a missing resolver or missing ref value refuses by exact ref name and
// the resolved value travels only in the Authorization/X-API-Key header,
// never in URLs, argv, logs, or results. Async providers (fal queue, krea
// jobs) poll through bounded fetcher rounds over an injected clock.

import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"

export interface HermesHttpRequest {
  url: string
  method: string
  headers: Record<string, string>
  body?: unknown
}
export interface HermesHttpResponse {
  status: number
  json?: unknown
  text?: string
  headers?: Record<string, string>
}
export type HermesHttpFetcher = (req: HermesHttpRequest) => Promise<HermesHttpResponse>

export type HermesSecretResolver = (
  ref: string,
) => Promise<string | { ok: true; value: string } | { ok: false; error?: string } | null | undefined>

export interface HermesImageGenDeps {
  fetcher?: HermesHttpFetcher
  resolveSecret?: HermesSecretResolver
  /** Per-provider credential ref overrides (env:NAME etc.). Defaults derive from each provider's plugin.yaml env name. */
  secretRefs?: Record<string, string>
  baseUrls?: Record<string, string>
  /** Managed Nous gateway token ref for provider="nous" routing (I13). */
  managedSecretRef?: string
  /** Managed FAL gateway origin (I13); required only for nous+fal routing. */
  managedFalBaseUrl?: string
  /** Managed Krea gateway origin (I13); required only for nous+krea routing. */
  managedKreaBaseUrl?: string
  /** Now-ms clock for poll elapsed accounting. No timers live here. */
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
// Shared catalog (I02): static OpenAI sizes + aspect clamp
// ---------------------------------------------------------------------------

export const HERMES_IMAGE_SIZES: Record<string, string> = {
  landscape: "1536x1024",
  square: "1024x1024",
  portrait: "1024x1536",
}

export function clampHermesImageAspect(aspect: unknown): string {
  return typeof aspect === "string" && aspect in HERMES_IMAGE_SIZES ? aspect : "landscape"
}

export const GPT_IMAGE_2_TIERS: Record<string, string> = {
  "gpt-image-2-low": "low",
  "gpt-image-2-medium": "medium",
  "gpt-image-2-high": "high",
  low: "low",
  medium: "medium",
  high: "high",
}

export interface HermesImageProviderRow {
  name: string
  kind: "openai-compatible" | "queue" | "async-job" | "chat-completions" | "codex-backend"
  baseUrl: string
  envName?: string
  credentialHeader: "authorization" | "x-api-key" | "none"
  models: readonly string[]
  defaultModel: string
  supportsEdit: boolean
  maxReferenceImages: number
  sizes: readonly string[]
  dynamicCatalog?: boolean
}

export const HERMES_IMAGE_PROVIDERS: readonly HermesImageProviderRow[] = [
  { name: "deepinfra", kind: "openai-compatible", baseUrl: "https://api.deepinfra.com/v1/openai", envName: "DEEPINFRA_API_KEY", credentialHeader: "authorization", models: [], defaultModel: "", supportsEdit: true, maxReferenceImages: 4, sizes: ["landscape", "square", "portrait"], dynamicCatalog: true },
  { name: "fal", kind: "queue", baseUrl: "https://queue.fal.run", envName: "FAL_KEY", credentialHeader: "authorization", models: ["flux-2-klein", "flux-2-pro", "nano-banana-3", "nano-banana-2", "nano-banana-pro", "gpt-image-2", "recraft-v3", "flux/schnell"], defaultModel: "flux-2-klein", supportsEdit: true, maxReferenceImages: 4, sizes: ["landscape", "square", "portrait"] },
  { name: "krea", kind: "async-job", baseUrl: "https://api.krea.ai", envName: "KREA_API_KEY", credentialHeader: "authorization", models: ["krea-3", "krea-2-medium", "krea-2-large", "krea-2-medium-turbo"], defaultModel: "krea-2-medium", supportsEdit: true, maxReferenceImages: 4, sizes: ["landscape", "square", "portrait"] },
  { name: "meta-ai", kind: "openai-compatible", baseUrl: "https://api.meta.ai/v1", envName: "META_MODEL_API_KEY", credentialHeader: "authorization", models: ["muse-image-1.0"], defaultModel: "muse-image-1.0", supportsEdit: false, maxReferenceImages: 0, sizes: ["landscape", "square", "portrait"] },
  { name: "openai", kind: "openai-compatible", baseUrl: "https://api.openai.com/v1", envName: "OPENAI_API_KEY", credentialHeader: "authorization", models: ["gpt-image-2", "gpt-image-2-low", "gpt-image-2-medium", "gpt-image-2-high", "gpt-image-2.5-flare", "gpt-image-2.5-sunburst"], defaultModel: "gpt-image-2", supportsEdit: true, maxReferenceImages: 4, sizes: ["landscape", "square", "portrait"] },
  { name: "openai-codex", kind: "codex-backend", baseUrl: "https://chatgpt.com/backend-api/codex", credentialHeader: "authorization", models: ["gpt-image-2-low", "gpt-image-2-medium", "gpt-image-2-high"], defaultModel: "gpt-image-2-medium", supportsEdit: true, maxReferenceImages: 4, sizes: ["landscape", "square", "portrait"] },
  { name: "openrouter", kind: "openai-compatible", baseUrl: "https://openrouter.ai/api/v1", envName: "OPENROUTER_API_KEY", credentialHeader: "authorization", models: ["krea/krea-2-medium", "qwen/qwen-image-3-pro", "gpt-image-2"], defaultModel: "krea/krea-2-medium", supportsEdit: true, maxReferenceImages: 16, sizes: ["landscape", "square", "portrait"] },
  { name: "xai", kind: "openai-compatible", baseUrl: "https://api.x.ai/v1", envName: "XAI_API_KEY", credentialHeader: "authorization", models: ["grok-imagine-image", "grok-imagine-image-2.0", "grok-imagine-image-quality"], defaultModel: "grok-imagine-image", supportsEdit: true, maxReferenceImages: 3, sizes: ["landscape", "square", "portrait"] },
]

export function hermesImageProvider(name: string): HermesImageProviderRow | undefined {
  return HERMES_IMAGE_PROVIDERS.find((row) => row.name === name)
}

// FAL catalog (I12): per-model payload shape. size_style "preset" sends
// {width,height}; "aspect" sends an aspect_ratio enum string. Pinned keys
// are cost knobs applied after caller overrides and cannot be changed;
// upscale is False everywhere (Clarity redraw is per-call opt-in only).
export interface FalImageModelRow {
  model: string
  sizeStyle: "preset" | "aspect"
  supportsEdit: boolean
  pinned: Record<string, unknown>
}
export const FAL_IMAGE_CATALOG: Record<string, FalImageModelRow> = {
  "flux-2-klein": { model: "flux-2-klein", sizeStyle: "preset", supportsEdit: true, pinned: { num_images: 1, upscale: false } },
  "flux-2-pro": { model: "flux-2-pro", sizeStyle: "preset", supportsEdit: true, pinned: { num_images: 1, upscale: false } },
  "nano-banana-3": { model: "nano-banana-3", sizeStyle: "aspect", supportsEdit: true, pinned: { upscale: false } },
  "nano-banana-2": { model: "nano-banana-2", sizeStyle: "aspect", supportsEdit: true, pinned: { upscale: false } },
  "nano-banana-pro": { model: "nano-banana-pro", sizeStyle: "aspect", supportsEdit: true, pinned: { upscale: false } },
  "gpt-image-2": { model: "gpt-image-2", sizeStyle: "preset", supportsEdit: true, pinned: { upscale: false } },
  "recraft-v3": { model: "recraft-v3", sizeStyle: "preset", supportsEdit: false, pinned: { upscale: false } },
  "flux/schnell": { model: "flux/schnell", sizeStyle: "preset", supportsEdit: false, pinned: { upscale: false } },
}

function sizeWh(width: number, height: number): { width: number; height: number } {
  return { width, height }
}
export function falImageSize(aspect: string): { width: number; height: number } {
  if (aspect === "portrait") return sizeWh(1024, 1536)
  if (aspect === "square") return sizeWh(1024, 1024)
  return sizeWh(1536, 1024)
}

// I13 managed routing: model id decides the gateway under provider "nous".
export type HermesImageRoute =
  | { route: "direct"; provider: string }
  | { route: "managed-fal"; provider: "fal" }
  | { route: "managed-krea"; provider: "krea" }
  | { route: "managed-portal"; provider: "openrouter" }

export function resolveHermesImageRoute(providerArg: string | undefined, model: string | undefined): HermesImageRoute {
  if (providerArg === "nous") {
    const m = model ?? ""
    if (m in FAL_IMAGE_CATALOG) return { route: "managed-fal", provider: "fal" }
    if (hermesImageProvider("krea")?.models.includes(m)) return { route: "managed-krea", provider: "krea" }
    return { route: "managed-portal", provider: "openrouter" }
  }
  if (providerArg !== undefined && providerArg !== "") return { route: "direct", provider: providerArg }
  return { route: "direct", provider: "fal" }
}

// I11 xai storage_options: config <section>.xai.storage is read at use time
// by callers; the pure shaper here only normalizes the option keys.
export function hermesXaiStorageOptions(input: unknown): Record<string, unknown> {
  if (!isRecord(input)) return {}
  const out: Record<string, unknown> = {}
  for (const key of ["enabled", "provider", "bucket", "public_url_prefix"]) {
    if (input[key] !== undefined) out[key] = input[key]
  }
  return out
}

export interface HermesImageGenerateArgs {
  prompt?: unknown
  provider?: unknown
  model?: unknown
  aspect_ratio?: unknown
  image_url?: unknown
  reference_image_urls?: unknown
  surface?: unknown
  [key: string]: unknown
}

export interface HermesImageResult {
  success: boolean
  image?: { url?: string; b64_json?: string }
  model?: string
  prompt?: string
  aspect_ratio?: string
  modality?: string
  provider?: string
  error?: string
  code?: string
  [key: string]: unknown
}

function refusal(code: string, error: string, extra: Record<string, unknown> = {}): HermesImageResult {
  return { success: false, ok: false, code, error, ...extra }
}

async function resolveCredential(
  deps: HermesImageGenDeps,
  row: HermesImageProviderRow,
): Promise<{ value: string } | { refusal: HermesImageResult }> {
  const ref =
    deps.secretRefs?.[row.name] ??
    (row.name === "openai-codex" ? "env:OPENAI_CODEX_ACCESS_TOKEN" : row.envName !== undefined ? `env:${row.envName}` : undefined)
  if (ref === undefined) {
    return { refusal: refusal("hermes_image_credential_ref_missing", `provider '${row.name}' has no credential ref configured`, { provider: row.name }) }
  }
  if (deps.resolveSecret === undefined) {
    return {
      refusal: refusal("missing_credential_ref", `missing credential ref '${ref}' resolver for provider '${row.name}'; secrets resolve only through the injected W1 resolver`, {
        provider: row.name,
        missingRef: ref,
      }),
    }
  }
  const got = await deps.resolveSecret(ref)
  const value = typeof got === "string" ? got : isRecord(got) && got["ok"] === true ? str(got["value"]) : undefined
  if (value === undefined || value === "") {
    return {
      refusal: refusal("missing_credential_ref", `credential ref '${ref}' for provider '${row.name}' did not resolve to a value`, {
        provider: row.name,
        missingRef: ref,
      }),
    }
  }
  return { value }
}

function authHeaders(row: HermesImageProviderRow, secret: string): Record<string, string> {
  return row.credentialHeader === "authorization"
    ? { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" }
    : { "Content-Type": "application/json" }
}

function normalizeImageResponse(
  json: unknown,
  meta: { model: string; prompt: string; aspect: string; modality: string; provider: string },
): HermesImageResult {
  if (!isRecord(json)) return refusal("image_provider_bad_response", `provider '${meta.provider}' returned a non-object response`, { provider: meta.provider })
  const data = json["data"]
  const first = Array.isArray(data) && isRecord(data[0]) ? data[0] : undefined
  const url = str(first?.["url"]) ?? str(json["url"]) ?? str(json["public_url"])
  const b64 = str(first?.["b64_json"]) ?? str(json["b64_json"])
  const choices = Array.isArray(json["choices"]) ? json["choices"][0] : undefined
  const message = isRecord(choices) && isRecord(choices["message"]) ? choices["message"] : undefined
  const images = message !== undefined && Array.isArray(message["images"]) ? message["images"][0] : undefined
  const chatUrl = isRecord(images) && isRecord(images["image_url"]) ? str(images["image_url"]["url"]) : undefined
  const image: { url?: string; b64_json?: string } = {}
  if (chatUrl !== undefined) image.url = chatUrl
  else if (url !== undefined) image.url = url
  if (b64 !== undefined) image.b64_json = b64
  if (image.url === undefined && image.b64_json === undefined) {
    return refusal("image_provider_bad_response", `provider '${meta.provider}' response carried no image url or base64 payload`, { provider: meta.provider })
  }
  return {
    success: true,
    image,
    model: meta.model,
    prompt: meta.prompt,
    aspect_ratio: meta.aspect,
    modality: meta.modality,
    provider: meta.provider,
  }
}

export function createHermesImageGenService(deps: HermesImageGenDeps = {}) {
  const nowMs = deps.nowMs ?? Date.now
  const maxPolls = deps.maxPolls ?? 25

  async function fetchJson(row: HermesImageProviderRow, secret: string, req: HermesHttpRequest): Promise<HermesHttpResponse | HermesImageResult> {
    if (deps.fetcher === undefined) {
      return refusal("hermes_image_fetcher_missing", "image generation requires the injected fetcher dep 'hermes-image-fetcher'; none was provided", { missingDep: "hermes-image-fetcher", provider: row.name })
    }
    void secret
    try {
      return await deps.fetcher(req)
    } catch (err) {
      return refusal("image_provider_transport_error", `provider '${row.name}' transport failed: ${errText(err)}`, { provider: row.name })
    }
  }

  async function pollUntil(url: string, row: HermesImageProviderRow, secret: string, done: (json: unknown) => boolean): Promise<unknown> {
    let last: unknown
    for (let round = 0; round < maxPolls; round += 1) {
      const res = await fetchJson(row, secret, { url, method: "GET", headers: authHeaders(row, secret) })
      if (!isRecord(res) || res["success"] === false) return res
      last = (res as unknown as HermesHttpResponse).json
      if (done(last)) return last
      void nowMs()
    }
    return refusal("image_provider_poll_exhausted", `provider '${row.name}' job did not finish within ${maxPolls} poll rounds`, { provider: row.name })
  }

  async function deepinfraCatalog(row: HermesImageProviderRow, secret: string): Promise<string[]> {
    const base = deps.baseUrls?.["deepinfra"] ?? row.baseUrl
    const res = await fetchJson(row, secret, { url: `${base}/models`, method: "GET", headers: authHeaders(row, secret) })
    if (!isRecord(res) || res["success"] === false) return []
    const payload = (res as unknown as HermesHttpResponse).json
    const rows = isRecord(payload) && Array.isArray(payload["data"]) ? payload["data"] : payload
    const ids: string[] = []
    for (const entry of rows as unknown[]) {
      if (!isRecord(entry)) continue
      const id = str(entry["id"])
      const tags = entry["tags"]
      if (id !== undefined && (!Array.isArray(tags) || tags.some((t) => typeof t === "string" && t.toLowerCase().includes("image")))) ids.push(id)
    }
    return ids
  }

  async function generate(args: HermesImageGenerateArgs): Promise<HermesImageResult> {
    const prompt = str(args["prompt"])
    if (prompt === undefined) return refusal("image_prompt_required", "image_generate requires a non-empty prompt string")
    const providerArg = str(args["provider"])
    const modelArg = str(args["model"])
    const aspect = clampHermesImageAspect(args["aspect_ratio"])
    const imageUrl = str(args["image_url"])
    const refs = Array.isArray(args["reference_image_urls"]) ? (args["reference_image_urls"] as unknown[]).filter((v): v is string => typeof v === "string") : []
    const modality = imageUrl !== undefined || refs.length > 0 ? "image" : "text"
    const route = resolveHermesImageRoute(providerArg, modelArg)
    const providerName = route.provider
    const row0 = hermesImageProvider(providerName)
    if (row0 === undefined) {
      return refusal("image_provider_unknown", `unknown image provider '${providerName}' (Hermes registers: ${HERMES_IMAGE_PROVIDERS.map((r) => r.name).join(", ")})`, { provider: providerName })
    }
    const row: HermesImageProviderRow =
      route.route === "managed-fal" && deps.managedFalBaseUrl !== undefined
        ? { ...row0, baseUrl: deps.managedFalBaseUrl }
        : route.route === "managed-krea" && deps.managedKreaBaseUrl !== undefined
          ? { ...row0, baseUrl: deps.managedKreaBaseUrl }
          : row0
    const base = deps.baseUrls?.[providerName] ?? row.baseUrl

    // Managed strictness (I13): nous never falls back to a direct key.
    let cred: { value: string } | { refusal: HermesImageResult }
    if (route.route !== "direct") {
      const ref = deps.managedSecretRef ?? "env:NOUS_MANAGED_TOKEN"
      if (deps.resolveSecret === undefined) {
        return refusal("missing_credential_ref", `missing credential ref '${ref}' for managed (nous) image routing; strict selection never falls back to a direct key`, { provider: providerName, missingRef: ref })
      }
      const got = await deps.resolveSecret(ref)
      const value = typeof got === "string" ? got : isRecord(got) && got["ok"] === true ? str(got["value"]) : undefined
      if (value === undefined || value === "") {
        return refusal("missing_credential_ref", `credential ref '${ref}' for managed (nous) image routing did not resolve; strict selection never falls back to a direct key`, { provider: providerName, missingRef: ref })
      }
      cred = { value }
      if (route.route === "managed-fal" && deps.managedFalBaseUrl === undefined) {
        return refusal("hermes_image_managed_gateway_missing", "managed fal routing requires the injected managedFalBaseUrl gateway origin", { missingDep: "managedFalBaseUrl", provider: providerName })
      }
      if (route.route === "managed-krea" && deps.managedKreaBaseUrl === undefined) {
        return refusal("hermes_image_managed_gateway_missing", "managed krea routing requires the injected managedKreaBaseUrl gateway origin", { missingDep: "managedKreaBaseUrl", provider: providerName })
      }
    } else {
      cred = await resolveCredential(deps, row)
    }
    if ("refusal" in cred) return cred.refusal
    const secret = cred.value
    const headers = authHeaders(row, secret)

    if (!row.supportsEdit && modality === "image") {
      return refusal("image_provider_edit_unsupported", `provider '${providerName}' does not support image edit/reference inputs`, { provider: providerName })
    }
    if (refs.length > row.maxReferenceImages) {
      return refusal("image_provider_refs_exceeded", `provider '${providerName}' accepts at most ${row.maxReferenceImages} reference images, got ${refs.length}`, { provider: providerName })
    }

    const meta = { model: modelArg ?? row.defaultModel, prompt, aspect, modality, provider: providerName }

    // --- FAL queue (I04/I12) ---
    if (providerName === "fal") {
      const model = modelArg ?? row.defaultModel
      const catalog = FAL_IMAGE_CATALOG[model]
      if (catalog === undefined && modelArg !== undefined) {
        return refusal("image_provider_model_unknown", `unknown fal image model '${model}'; refusing instead of mapping to another family`, { provider: providerName })
      }
      const sizeStyle = catalog?.sizeStyle ?? "preset"
      const body: Record<string, unknown> = { prompt }
      if (sizeStyle === "preset") body["image_size"] = falImageSize(aspect)
      else body["aspect_ratio"] = aspect === "landscape" ? "16:9" : aspect === "square" ? "1:1" : "9:16"
      if (imageUrl !== undefined) body["image_url"] = imageUrl
      if (refs.length > 0) body["reference_image_urls"] = refs
      if (catalog !== undefined) Object.assign(body, catalog.pinned) // pinned last: caller cannot override
      const res = await fetchJson(row, secret, { url: `${base}/${model}`, method: "POST", headers, body })
      if (!isRecord(res) || res["success"] === false) return res as unknown as HermesImageResult
      const http = res as unknown as HermesHttpResponse
      if (http.status >= 400) return refusal("image_provider_http_error", `provider 'fal' returned HTTP ${http.status}`, { provider: providerName, status: http.status })
      const requestId = isRecord(http.json) ? str(http.json["request_id"]) : undefined
      if (requestId === undefined) return normalizeImageResponse(http.json, { ...meta, model })
      const doneJson: unknown = await pollUntil(`${base}/${model}/requests/${requestId}`, row, secret, (json) => {
        if (!isRecord(json)) return false
        const status = str(json["status"])
        return status === "COMPLETED" || "images" in json || "image" in json
      })
      if (!isRecord(doneJson) || doneJson["success"] === false) return doneJson as unknown as HermesImageResult
      const images = isRecord(doneJson) && Array.isArray(doneJson["images"]) ? (doneJson["images"] as unknown[])[0] : undefined
      return normalizeImageResponse({ data: [isRecord(images) ? images : doneJson] }, { ...meta, model })
    }

    // --- Krea async jobs (I05) ---
    if (providerName === "krea") {
      const model = modelArg ?? row.defaultModel
      const res = await fetchJson(row, secret, { url: `${base}/generate/images`, method: "POST", headers, body: { prompt, model, aspect_ratio: aspect, ...(imageUrl !== undefined ? { image_url: imageUrl } : {}) } })
      if (!isRecord(res) || res["success"] === false) return res as unknown as HermesImageResult
      const http = res as unknown as HermesHttpResponse
      if (http.status >= 400) return refusal("image_provider_http_error", `provider 'krea' returned HTTP ${http.status}`, { provider: providerName, status: http.status })
      const jobId = isRecord(http.json) ? str(http.json["job_id"]) ?? str(http.json["id"]) : undefined
      if (jobId === undefined) return normalizeImageResponse(http.json, { ...meta, model })
      const doneJson: unknown = await pollUntil(`${base}/jobs/${jobId}`, row, secret, (json) => {
        if (!isRecord(json)) return false
        const status = str(json["status"])
        return status === "completed" || status === "succeeded" || str(json["url"]) !== undefined || str(json["image_url"]) !== undefined
      })
      if (!isRecord(doneJson) || doneJson["success"] === false) return doneJson as unknown as HermesImageResult
      const url = isRecord(doneJson) ? str(doneJson["url"]) ?? str(doneJson["image_url"]) : undefined
      return normalizeImageResponse(url !== undefined ? { data: [{ url }] } : doneJson, { ...meta, model })
    }

    // --- OpenRouter chat-completions surface (I09b, managed portal) ---
    if (providerName === "openrouter" && (route.route === "managed-portal" || str(args["surface"]) === "chat")) {
      const parts: Array<Record<string, unknown>> = [{ type: "text", text: prompt }]
      for (const ref of [imageUrl, ...refs].filter((v): v is string => v !== undefined)) parts.push({ type: "image_url", image_url: { url: ref } })
      const model = modelArg ?? "openrouter/auto"
      const res = await fetchJson(row, secret, {
        url: `${base}/chat/completions`,
        method: "POST",
        headers,
        body: { model, modalities: ["image", "text"], messages: [{ role: "user", content: parts }] },
      })
      if (!isRecord(res) || res["success"] === false) return res as unknown as HermesImageResult
      const http = res as unknown as HermesHttpResponse
      if (http.status >= 400) return refusal("image_provider_http_error", `provider 'openrouter' returned HTTP ${http.status}`, { provider: providerName, status: http.status })
      return normalizeImageResponse(http.json, { ...meta, model })
    }

    // --- OpenAI-compatible single-shot providers ---
    let model = modelArg ?? row.defaultModel
    const body: Record<string, unknown> = { prompt, size: HERMES_IMAGE_SIZES[aspect] }
    if (providerName === "openai" || providerName === "openai-codex") {
      const tier = GPT_IMAGE_2_TIERS[model]
      if (tier !== undefined) {
        body["quality"] = tier
        model = "gpt-image-2"
      }
    }
    if (providerName === "deepinfra" && modelArg === undefined) {
      const catalogIds = await deepinfraCatalog(row, secret)
      if (catalogIds.length === 0) {
        return refusal("image_provider_catalog_empty", "deepinfra live catalog returned no image models; refusing to guess a model id", { provider: providerName })
      }
      model = catalogIds[0]!
    }
    body["model"] = model
    const path = modality === "image" && providerName === "xai" ? "/images/edits" : "/images/generations"
    if (modality === "image") {
      body["image_url"] = imageUrl
      if (refs.length > 0) body["reference_image_urls"] = refs.slice(0, row.maxReferenceImages)
    }
    const res = await fetchJson(row, secret, { url: `${base}${path}`, method: "POST", headers, body })
    if (!isRecord(res) || res["success"] === false) return res as unknown as HermesImageResult
    const http = res as unknown as HermesHttpResponse
    if (http.status >= 400) return refusal("image_provider_http_error", `provider '${providerName}' returned HTTP ${http.status}`, { provider: providerName, status: http.status })
    return normalizeImageResponse(http.json, { ...meta, model })
  }

  return { generate, execute: generate }
}

export type HermesImageGenService = ReturnType<typeof createHermesImageGenService>

export function parseHermesImageGenConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) return input as Record<string, unknown>
  return {}
}

/** Services-only microlith: claims zero tools. Backs the W5 imageGenerate dep. */
export function createHermesImageGenFeature(deps: HermesImageGenDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-image-gen",
    apiVersion: 1,
    provides: ["hermes-image-gen"],
    configSchema: { parse: parseHermesImageGenConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      ctx.services.set("hermes-image-generate-service", createHermesImageGenService(deps))
      ctx.log("hermes-image-gen ready", { providers: HERMES_IMAGE_PROVIDERS.length })
      return {}
    },
  })
}
