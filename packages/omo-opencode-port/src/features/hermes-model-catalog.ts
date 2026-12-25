// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` agent/models_dev.py (S2-C09/C10) +
// agent/model_metadata*.py normalization rules (S2-C11 context/pricing/
// capability shapes). No Hermes code copied.
//
// models.dev catalog ingestion is a pure parser here: network access
// happens only through an injected fetcher dep (never at import or
// instantiation), mirroring the Hermes rule that hot paths pass
// allow_network=False and do zero I/O. Cache tiers: injected-fetcher
// sync -> disk cache under {dataDir}/hermes/model-catalog.json (atomic
// write via the kernel dori-helpers writer) -> caller-supplied stale
// fallback. A corrupt cache is quarantined (renamed aside), never
// served as an empty catalog. The catalog is public data: it must
// never contain secret material, and the parser drops any
// credential-shaped keys it sees.

import { existsSync, readFileSync, renameSync } from "node:fs"
import { join } from "node:path"
import { atomicWriteJson, readJsonSafe } from "../kernel/dori-helpers.ts"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import { hermesRootDir } from "./hermes-profiles.ts"

export interface HermesModelPricing {
  /** USD per 1M tokens. */
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
}

export interface HermesModelMetadata {
  id: string
  name: string
  providerId: string
  family?: string
  reasoning?: boolean
  toolCall?: boolean
  attachment?: boolean
  temperature?: boolean
  structuredOutput?: boolean
  openWeights?: boolean
  inputModalities?: readonly string[]
  outputModalities?: readonly string[]
  contextWindow?: number
  maxOutputTokens?: number
  maxInputTokens?: number
  costPer1M?: HermesModelPricing
  status?: string
  cutoff?: string
  releaseDate?: string
}

export interface HermesProviderCatalog {
  id: string
  name?: string
  env?: readonly string[]
  api?: string
  models: Record<string, HermesModelMetadata>
}

export interface HermesModelCatalog {
  /** Provider id -> provider entry. */
  providers: Record<string, HermesProviderCatalog>
  modelCount: number
  skippedProviders: number
  skippedModels: number
}

export interface HermesModelCapabilities {
  supportsTools: boolean
  supportsVision: boolean
  supportsReasoning: boolean
  /** Hermes ModelCapabilities default context window (S2-C09). */
  contextWindow: number
  maxOutputTokens?: number
  family?: string
}

export const HERMES_MODEL_CATALOG_FILE = "model-catalog.json" as const
export const HERMES_DEFAULT_CONTEXT_WINDOW = 200_000

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function strField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === "string" && value !== "" ? value : undefined
}

function boolField(record: Record<string, unknown>, key: string): boolean | undefined {
  const value = record[key]
  return typeof value === "boolean" ? value : undefined
}

/** Tolerant non-negative number: numeric strings coerce, anything else (negative, NaN, objects) is undefined. */
export function hermesCatalogNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value)
    if (Number.isFinite(parsed) && parsed >= 0) return parsed
  }
  return undefined
}

function stringArrayField(record: Record<string, unknown>, key: string): string[] | undefined {
  const value = record[key]
  if (!Array.isArray(value)) return undefined
  const out = value.filter((entry): entry is string => typeof entry === "string" && entry !== "")
  return out.length > 0 ? out : undefined
}

/** Normalizes one raw models.dev model entry (S2-C09 ModelInfo shape). Pure. */
export function normalizeHermesModelMetadata(providerId: string, modelId: string, raw: unknown): HermesModelMetadata | undefined {
  if (!isRecord(raw) || modelId === "") return undefined
  const metadata: HermesModelMetadata = {
    id: modelId,
    name: strField(raw, "name") ?? modelId,
    providerId,
  }
  const family = strField(raw, "family")
  if (family !== undefined) metadata.family = family
  const reasoning = boolField(raw, "reasoning")
  if (reasoning !== undefined) metadata.reasoning = reasoning
  const toolCall = boolField(raw, "tool_call") ?? boolField(raw, "toolCall")
  if (toolCall !== undefined) metadata.toolCall = toolCall
  const attachment = boolField(raw, "attachment")
  if (attachment !== undefined) metadata.attachment = attachment
  const temperature = boolField(raw, "temperature")
  if (temperature !== undefined) metadata.temperature = temperature
  const structuredOutput = boolField(raw, "structured_output") ?? boolField(raw, "structuredOutput")
  if (structuredOutput !== undefined) metadata.structuredOutput = structuredOutput
  const openWeights = boolField(raw, "open_weights") ?? boolField(raw, "openWeights")
  if (openWeights !== undefined) metadata.openWeights = openWeights
  const modalities = isRecord(raw["modalities"]) ? raw["modalities"] : undefined
  if (modalities !== undefined) {
    const input = stringArrayField(modalities, "input")
    const output = stringArrayField(modalities, "output")
    if (input !== undefined) metadata.inputModalities = input
    if (output !== undefined) metadata.outputModalities = output
  }
  const limit = isRecord(raw["limit"]) ? raw["limit"] : undefined
  if (limit !== undefined) {
    const context = hermesCatalogNumber(limit["context"]) ?? hermesCatalogNumber(limit["context_window"]) ?? hermesCatalogNumber(raw["context_window"])
    const maxOutput = hermesCatalogNumber(limit["output"]) ?? hermesCatalogNumber(limit["max_output_tokens"])
    const maxInput = hermesCatalogNumber(limit["input"]) ?? hermesCatalogNumber(limit["max_input_tokens"])
    if (context !== undefined) metadata.contextWindow = Math.floor(context)
    if (maxOutput !== undefined) metadata.maxOutputTokens = Math.floor(maxOutput)
    if (maxInput !== undefined) metadata.maxInputTokens = Math.floor(maxInput)
  }
  const cost = isRecord(raw["cost"]) ? raw["cost"] : isRecord(raw["pricing"]) ? raw["pricing"] : undefined
  if (cost !== undefined) {
    const pricing: HermesModelPricing = {}
    const input = hermesCatalogNumber(cost["input"]) ?? hermesCatalogNumber(cost["input_per_1m"])
    const output = hermesCatalogNumber(cost["output"]) ?? hermesCatalogNumber(cost["output_per_1m"])
    const cacheRead = hermesCatalogNumber(cost["cache_read"]) ?? hermesCatalogNumber(cost["cacheRead"])
    const cacheWrite = hermesCatalogNumber(cost["cache_write"]) ?? hermesCatalogNumber(cost["cacheWrite"])
    if (input !== undefined) pricing.input = input
    if (output !== undefined) pricing.output = output
    if (cacheRead !== undefined) pricing.cacheRead = cacheRead
    if (cacheWrite !== undefined) pricing.cacheWrite = cacheWrite
    if (Object.keys(pricing).length > 0) metadata.costPer1M = pricing
  }
  const status = strField(raw, "status")
  if (status !== undefined) metadata.status = status
  const cutoff = strField(raw, "cutoff")
  if (cutoff !== undefined) metadata.cutoff = cutoff
  const releaseDate = strField(raw, "release_date") ?? strField(raw, "releaseDate")
  if (releaseDate !== undefined) metadata.releaseDate = releaseDate
  return metadata
}

/** Capability projection (S2-C09 ModelCapabilities, context default 200000). Pure. */
export function hermesModelCapabilitiesOf(metadata: HermesModelMetadata): HermesModelCapabilities {
  const supportsVision =
    metadata.attachment === true ||
    (metadata.inputModalities?.some((m) => m.toLowerCase() === "image") ?? false)
  return {
    supportsTools: metadata.toolCall === true,
    supportsVision,
    supportsReasoning: metadata.reasoning === true,
    contextWindow: metadata.contextWindow !== undefined && metadata.contextWindow > 0 ? metadata.contextWindow : HERMES_DEFAULT_CONTEXT_WINDOW,
    ...(metadata.maxOutputTokens !== undefined ? { maxOutputTokens: metadata.maxOutputTokens } : {}),
    ...(metadata.family !== undefined ? { family: metadata.family } : {}),
  }
}

export type HermesCatalogParseResult =
  | { ok: true; catalog: HermesModelCatalog }
  | { ok: false; code: "corrupt_catalog"; error: string; hint: string }

/**
 * Pure models.dev parser: top level is provider id -> {name, env, api,
 * models:{id: entry}}. Malformed providers/models are skipped and
 * counted, never fatal; a non-record top level (or a string that is
 * not JSON / an empty object with no recognizable shape) is corrupt.
 */
export function parseHermesModelCatalog(input: unknown): HermesCatalogParseResult {
  let raw: unknown = input
  if (typeof input === "string") {
    try {
      raw = JSON.parse(input) as unknown
    } catch {
      return { ok: false, code: "corrupt_catalog", error: "model catalog is not valid JSON", hint: "Refresh the catalog from models.dev; a corrupt cache is never served." }
    }
  }
  if (!isRecord(raw)) {
    return { ok: false, code: "corrupt_catalog", error: "model catalog must be an object keyed by provider id", hint: "Refresh the catalog from models.dev; a corrupt cache is never served." }
  }
  // Some mirrors wrap providers under a `providers` key; accept that shape too.
  const providersRaw: Record<string, unknown> = isRecord(raw["providers"]) ? raw["providers"] : raw
  const providers: Record<string, HermesProviderCatalog> = {}
  let modelCount = 0
  let skippedProviders = 0
  let skippedModels = 0
  for (const [providerId, entry] of Object.entries(providersRaw)) {
    if (providerId === "" || !isRecord(entry)) {
      skippedProviders += 1
      continue
    }
    const modelsRaw = entry["models"]
    if (!isRecord(modelsRaw)) {
      skippedProviders += 1
      continue
    }
    const models: Record<string, HermesModelMetadata> = {}
    for (const [modelId, modelRaw] of Object.entries(modelsRaw)) {
      const normalized = normalizeHermesModelMetadata(providerId, modelId, modelRaw)
      if (normalized === undefined) {
        skippedModels += 1
        continue
      }
      models[modelId] = normalized
      modelCount += 1
    }
    const provider: HermesProviderCatalog = { id: providerId, models }
    const name = strField(entry, "name")
    if (name !== undefined) provider.name = name
    const env = stringArrayField(entry, "env")
    if (env !== undefined) provider.env = env
    const api = strField(entry, "api")
    if (api !== undefined) provider.api = api
    providers[providerId] = provider
  }
  if (Object.keys(providers).length === 0) {
    return { ok: false, code: "corrupt_catalog", error: "model catalog contains no usable providers", hint: "Refresh the catalog from models.dev; a corrupt cache is never served as an empty catalog." }
  }
  return { ok: true, catalog: { providers, modelCount, skippedProviders, skippedModels } }
}

/** Pricing lookup by (provider, model); undefined when the catalog has no entry. Pure. */
export function catalogPricingFor(catalog: HermesModelCatalog | undefined, providerId: string, modelId: string): HermesModelPricing | undefined {
  const provider = catalog?.providers[providerId]
  const model = provider?.models[modelId]
  return model?.costPer1M
}

export function catalogModelFor(catalog: HermesModelCatalog | undefined, providerId: string, modelId: string): HermesModelMetadata | undefined {
  return catalog?.providers[providerId]?.models[modelId]
}

export function hermesModelCatalogPath(dataDir: string): string {
  return join(hermesRootDir(dataDir), HERMES_MODEL_CATALOG_FILE)
}

/** Saves a parsed catalog atomically (0644: public catalog data, no secrets by construction). */
export function saveHermesModelCatalog(dataDir: string, catalog: HermesModelCatalog): { ok: true; path: string } {
  const path = hermesModelCatalogPath(dataDir)
  atomicWriteJson(path, { providers: catalog.providers, savedAt: new Date().toISOString() }, { mode: 0o644 })
  return { ok: true, path }
}

export type HermesCatalogLoadResult =
  | { ok: true; source: "cache"; catalog: HermesModelCatalog; path: string }
  | { ok: false; code: "missing" | "corrupt_cache"; error: string; hint: string; path: string }

export function loadHermesModelCatalog(dataDir: string): HermesCatalogLoadResult {
  const path = hermesModelCatalogPath(dataDir)
  if (!existsSync(path)) {
    return { ok: false, code: "missing", error: "model catalog cache does not exist", hint: "Sync the catalog through the injected fetcher.", path }
  }
  const raw = readJsonSafe<unknown>(path)
  if (raw === undefined) {
    return { ok: false, code: "corrupt_cache", error: "model catalog cache is unreadable or corrupt", hint: "Quarantine the corrupt cache and refresh; corrupt data is never served.", path }
  }
  // A file holding valid JSON with the wrong shape is still corrupt cache data.
  let text: string | undefined
  try {
    text = readFileSync(path, "utf8")
  } catch {
    text = undefined
  }
  const parsed = parseHermesModelCatalog(text ?? raw)
  if (!parsed.ok) {
    return { ok: false, code: "corrupt_cache", error: parsed.error, hint: parsed.hint, path }
  }
  return { ok: true, source: "cache", catalog: parsed.catalog, path }
}

/** Renames a corrupt cache aside (`model-catalog.json.corrupt-<stamp>`). Returns the quarantine path or undefined. */
export function quarantineCorruptHermesModelCatalog(dataDir: string, nowMs = Date.now()): string | undefined {
  const path = hermesModelCatalogPath(dataDir)
  if (!existsSync(path)) return undefined
  const target = `${path}.corrupt-${nowMs}`
  try {
    renameSync(path, target)
    return target
  } catch {
    return undefined
  }
}

export type HermesCatalogSyncResult =
  | { ok: true; source: "network" | "cache" | "stale-cache" | "fallback"; catalog: HermesModelCatalog }
  | { ok: false; code: "no_fetcher" | "fetch_failed" | "corrupt_catalog" | "missing"; error: string; hint: string }

export interface HermesCatalogSyncDeps {
  dataDir: string
  /** Injected network fetcher returning parsed JSON (or JSON text). Absent means no network is ever attempted. */
  fetcher?: (url: string) => Promise<unknown> | unknown
  url?: string
  /** False (hot-path default): cache only, zero network. */
  allowNetwork?: boolean
  fallbackCatalog?: HermesModelCatalog
  nowMs?: () => number
}

export const HERMES_MODELS_DEV_URL = "https://models.dev/api.json" as const

/**
 * Cache-tier sync (S2-C10 distilled): allowNetwork opens the injected
 * fetcher; success parses + saves atomically; failure falls back to
 * the on-disk cache, then the caller-supplied stale fallback. No
 * timers, no background refresh (the daemon owns scheduling later).
 */
export async function syncHermesModelCatalog(deps: HermesCatalogSyncDeps): Promise<HermesCatalogSyncResult> {
  const cached = loadHermesModelCatalog(deps.dataDir)
  if (deps.allowNetwork !== true) {
    if (cached.ok) return { ok: true, source: "cache", catalog: cached.catalog }
    if (deps.fallbackCatalog !== undefined) return { ok: true, source: "fallback", catalog: deps.fallbackCatalog }
    return { ok: false, code: cached.code === "missing" ? "missing" : "corrupt_catalog", error: cached.error, hint: cached.hint }
  }
  if (deps.fetcher === undefined) {
    if (cached.ok) return { ok: true, source: "stale-cache", catalog: cached.catalog }
    if (deps.fallbackCatalog !== undefined) return { ok: true, source: "fallback", catalog: deps.fallbackCatalog }
    return { ok: false, code: "no_fetcher", error: "no model catalog fetcher configured", hint: "Inject a fetcher dep to sync models.dev; nothing was fetched." }
  }
  try {
    const raw = await deps.fetcher(deps.url ?? HERMES_MODELS_DEV_URL)
    const parsed = parseHermesModelCatalog(raw)
    if (!parsed.ok) {
      if (cached.ok) return { ok: true, source: "stale-cache", catalog: cached.catalog }
      if (deps.fallbackCatalog !== undefined) return { ok: true, source: "fallback", catalog: deps.fallbackCatalog }
      return { ok: false, code: "corrupt_catalog", error: parsed.error, hint: parsed.hint }
    }
    try {
      saveHermesModelCatalog(deps.dataDir, parsed.catalog)
    } catch {
      // A failed cache write does not invalidate a good network catalog.
    }
    return { ok: true, source: "network", catalog: parsed.catalog }
  } catch {
    if (cached.ok) return { ok: true, source: "stale-cache", catalog: cached.catalog }
    if (deps.fallbackCatalog !== undefined) return { ok: true, source: "fallback", catalog: deps.fallbackCatalog }
    return { ok: false, code: "fetch_failed", error: "model catalog fetch failed", hint: "Check connectivity, or seed a cache or fallback catalog." }
  }
}

// ---------------------------------------------------------------------------
// Conditional catalog fetch with ETag (C10)
// Source behavior: `hermes-agent` agent/models_dev.py conditional GET
// discipline (If-None-Match revalidation; 304 serves the cache and bumps
// its checked stamp; 200 stores body + etag atomically via the kernel
// atomicWriteJson writer; stale-while-revalidate serves an expired
// cache immediately while a refresh is requested; corrupt/missing cache
// fetches fresh; a response without an ETag is stored without one).
// ---------------------------------------------------------------------------

export interface HermesCatalogEtagRecord {
  etag?: string
  checkedAtMs: number
  catalog: HermesModelCatalog
}

export interface HermesCatalogFetcherResponse {
  status: number
  body?: unknown
  etag?: string
}

export type HermesCatalogEtagFetcher = (req: {
  url: string
  headers: Record<string, string>
}) => Promise<HermesCatalogFetcherResponse>

export interface HermesCatalogCachePort {
  read(): HermesCatalogEtagRecord | undefined
  write(record: HermesCatalogEtagRecord): void
}

/** Disk cache port backed by atomicWriteJson under {dataDir}/hermes/model-catalog.json. */
export function hermesCatalogDiskCache(dataDir: string): HermesCatalogCachePort & { path: string } {
  const path = hermesModelCatalogPath(dataDir)
  return {
    path,
    read() {
      const raw = readJsonSafe<Record<string, unknown>>(path)
      if (raw === undefined || !isRecord(raw)) return undefined
      const providers = raw["providers"]
      if (!isRecord(providers)) return undefined
      const parsed = parseHermesModelCatalog({ providers })
      if (!parsed.ok) return undefined
      return {
        ...(typeof raw["etag"] === "string" && raw["etag"] !== "" ? { etag: raw["etag"] } : {}),
        checkedAtMs: typeof raw["checkedAtMs"] === "number" && Number.isFinite(raw["checkedAtMs"]) ? raw["checkedAtMs"] : 0,
        catalog: parsed.catalog,
      }
    },
    write(record) {
      atomicWriteJson(
        path,
        {
          providers: record.catalog.providers,
          ...(record.etag !== undefined ? { etag: record.etag } : {}),
          checkedAtMs: record.checkedAtMs,
          savedAt: new Date(record.checkedAtMs).toISOString(),
        },
        { mode: 0o644 },
      )
    },
  }
}

export type HermesCatalogEtagResult =
  | { ok: true; value: HermesModelCatalog; stale: false; fromCache: boolean; checkedAtMs: number }
  | { ok: true; value: HermesModelCatalog; stale: true; refresh: Promise<void>; checkedAtMs: number }
  | { ok: false; code: "no_fetcher" | "fetch_failed" | "corrupt_catalog"; error: string; hint: string }

export interface HermesCatalogEtagDeps {
  fetcher?: HermesCatalogEtagFetcher
  cache: HermesCatalogCachePort
  url?: string
  /** Cache considered fresh for this long; older entries revalidate (stale-while-revalidate). */
  maxAgeMs?: number
  nowMs?: () => number
  /** Injected background scheduler for the SWR refresh; defaults to running it immediately. */
  scheduleRefresh?: (run: () => Promise<void>) => void
}

/**
 * Conditional catalog fetch (C10): fresh cache serves without a call;
 * expired cache serves immediately with `stale: true` plus a refresh
 * promise; no cache fetches fresh. Revalidation sends If-None-Match
 * when an etag is stored: 304 serves the cache and bumps checkedAt;
 * 200 parses and stores body + etag atomically; corrupt/missing cache
 * fetches fresh; a 200 without an ETag stores without one.
 */
export async function fetchCatalogWithEtag(deps: HermesCatalogEtagDeps): Promise<HermesCatalogEtagResult> {
  const now = deps.nowMs ?? Date.now
  const maxAgeMs = deps.maxAgeMs ?? 0
  const cached = deps.cache.read()
  const atMs = now()
  const schedule = deps.scheduleRefresh ?? ((run) => { void run() })

  const revalidate = async (): Promise<void> => {
    if (deps.fetcher === undefined) return
    const headers: Record<string, string> = {}
    const current = deps.cache.read()
    if (current?.etag !== undefined) headers["If-None-Match"] = current.etag
    let resp: HermesCatalogFetcherResponse
    try {
      resp = await deps.fetcher({ url: deps.url ?? HERMES_MODELS_DEV_URL, headers })
    } catch {
      return
    }
    if (resp.status === 304) {
      const served = deps.cache.read()
      if (served !== undefined) deps.cache.write({ ...served, checkedAtMs: now() })
      return
    }
    if (resp.status !== 200) return
    const parsed = parseHermesModelCatalog(resp.body ?? "")
    if (!parsed.ok) return
    deps.cache.write({
      ...(resp.etag !== undefined && resp.etag !== "" ? { etag: resp.etag } : {}),
      checkedAtMs: now(),
      catalog: parsed.catalog,
    })
  }

  if (cached !== undefined && maxAgeMs > 0 && atMs - cached.checkedAtMs < maxAgeMs) {
    return { ok: true, value: cached.catalog, stale: false, fromCache: true, checkedAtMs: cached.checkedAtMs }
  }

  if (cached !== undefined) {
    // Stale-while-revalidate: serve now, refresh in the background.
    let markDone: (() => void) | undefined
    const done = new Promise<void>((resolve) => { markDone = resolve })
    schedule(async () => {
      try {
        await revalidate()
      } finally {
        markDone?.()
      }
    })
    return { ok: true, value: cached.catalog, stale: true, refresh: done, checkedAtMs: cached.checkedAtMs }
  }

  if (deps.fetcher === undefined) {
    return { ok: false, code: "no_fetcher", error: "no model catalog fetcher configured", hint: "Inject a fetcher dep to fetch models.dev; nothing was fetched." }
  }
  let resp: HermesCatalogFetcherResponse
  try {
    resp = await deps.fetcher({ url: deps.url ?? HERMES_MODELS_DEV_URL, headers: {} })
  } catch {
    return { ok: false, code: "fetch_failed", error: "model catalog fetch failed", hint: "Check connectivity, or seed a cache." }
  }
  if (resp.status !== 200) {
    return { ok: false, code: "fetch_failed", error: `model catalog fetch failed: http_${resp.status}`, hint: "Check connectivity, or seed a cache." }
  }
  const parsed = parseHermesModelCatalog(resp.body ?? "")
  if (!parsed.ok) {
    return { ok: false, code: "corrupt_catalog", error: parsed.error, hint: parsed.hint }
  }
  const checkedAtMs = now()
  deps.cache.write({
    ...(resp.etag !== undefined && resp.etag !== "" ? { etag: resp.etag } : {}),
    checkedAtMs,
    catalog: parsed.catalog,
  })
  return { ok: true, value: parsed.catalog, stale: false, fromCache: false, checkedAtMs }
}

export interface HermesModelCatalogFeatureDeps {
  dataDir?: string
  fetcher?: HermesCatalogSyncDeps["fetcher"]
  url?: string
}

export function parseHermesModelCatalogConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    return input as Record<string, unknown>
  }
  return {}
}

/**
 * hermes-model-catalog microlith (services-only, zero tools this wave).
 * Provides `hermes-model-catalog`: pure parser, metadata
 * normalization, disk cache tiers, and the injected-fetcher sync.
 */
export function createHermesModelCatalogFeature(deps: HermesModelCatalogFeatureDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-model-catalog",
    apiVersion: 1,
    provides: ["hermes-model-catalog"],
    configSchema: { parse: parseHermesModelCatalogConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const dataDirOf = (): string => deps.dataDir ?? ctx.paths?.dataDir ?? ""
      const service = {
        parse: (input: unknown) => parseHermesModelCatalog(input),
        normalizeModel: (providerId: string, modelId: string, raw: unknown) => normalizeHermesModelMetadata(providerId, modelId, raw),
        capabilitiesOf: (metadata: HermesModelMetadata) => hermesModelCapabilitiesOf(metadata),
        pricingFor: (catalog: HermesModelCatalog | undefined, providerId: string, modelId: string) => catalogPricingFor(catalog, providerId, modelId),
        modelFor: (catalog: HermesModelCatalog | undefined, providerId: string, modelId: string) => catalogModelFor(catalog, providerId, modelId),
        cachePath: () => hermesModelCatalogPath(dataDirOf()),
        load: () => loadHermesModelCatalog(dataDirOf()),
        save: (catalog: HermesModelCatalog) => saveHermesModelCatalog(dataDirOf(), catalog),
        quarantineCorrupt: () => quarantineCorruptHermesModelCatalog(dataDirOf()),
        sync: (opts: Omit<HermesCatalogSyncDeps, "dataDir" | "fetcher" | "url"> = {}) =>
          syncHermesModelCatalog({ dataDir: dataDirOf(), ...(deps.fetcher !== undefined ? { fetcher: deps.fetcher } : {}), ...(deps.url !== undefined ? { url: deps.url } : {}), ...opts }),
        fetchWithEtag: (opts: Omit<HermesCatalogEtagDeps, "cache" | "fetcher" | "url"> = {}) =>
          fetchCatalogWithEtag({
            cache: hermesCatalogDiskCache(dataDirOf()),
            ...(deps.fetcher !== undefined ? { fetcher: deps.fetcher as unknown as HermesCatalogEtagFetcher } : {}),
            ...(deps.url !== undefined ? { url: deps.url } : {}),
            ...opts,
          }),
        diskCache: () => hermesCatalogDiskCache(dataDirOf()),
      }
      ctx.services.set("hermes-model-catalog", service)
      ctx.log("hermes-model-catalog ready", {})
      return {}
    },
  })
}
