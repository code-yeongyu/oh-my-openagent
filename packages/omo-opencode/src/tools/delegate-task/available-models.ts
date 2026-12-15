import type { OpencodeClient } from "./types"
import { log } from "../../shared/logger"
import { isRecord } from "../../shared/record-type-guard"
import { parseModelString } from "../../shared/model-string-parser"
import * as connectedProvidersCache from "../../shared/connected-providers-cache"
import { fuzzyMatchModel } from "../../shared/model-availability"

type ModelListClient = OpencodeClient & {
  model: { list: () => Promise<unknown> }
}

function hasModelList(client: OpencodeClient): client is ModelListClient {
  return "model" in client && isRecord(client.model) && typeof client.model.list === "function"
}

function isModelRow(value: unknown): value is { provider: string; id: string } {
  return isRecord(value) && typeof value.provider === "string" && typeof value.id === "string"
}

function extractModelRows(result: unknown): Array<{ provider: string; id: string }> {
  const rows = Array.isArray(result) ? result : isRecord(result) && Array.isArray(result.data) ? result.data : []
  return rows.filter(isModelRow)
}

function addFromProviderModels(
  out: Set<string>,
  providerID: string,
  models: Array<string | { id?: string }> | undefined,
): void {
  if (!models) return
  for (const item of models) {
    const modelID = typeof item === "string" ? item : item?.id
    if (!modelID) continue
    out.add(`${providerID}/${modelID}`)
  }
}

// model.list supplies IDs, not the provider cache's richer metadata. Merge only exact confirmed
// requests into the latest cache; do not replace provider catalogs or change connection state.
function rememberConfirmedModels(confirmed: readonly string[]): void {
  if (confirmed.length === 0) return
  const cached = connectedProvidersCache.readProviderModelsCache()
  if (!cached) return
  const models = { ...cached.models }
  const connected = new Set(cached.connected)
  let changed = false
  for (const fullModel of confirmed) {
    const slash = fullModel.indexOf("/")
    const provider = fullModel.slice(0, slash)
    const id = fullModel.slice(slash + 1)
    const entries = models[provider]
    if (
      !connected.has(provider) ||
      !entries ||
      entries.some((entry) => (typeof entry === "string" ? entry : entry.id) === id)
    )
      continue
    const strings = entries.filter((entry): entry is string => typeof entry === "string")
    models[provider] =
      strings.length === entries.length
        ? [...strings, id]
        : [...entries.map((entry) => (typeof entry === "string" ? { id: entry } : entry)), { id }]
    changed = true
  }
  if (changed) connectedProvidersCache.writeProviderModelsCache({ models, connected: cached.connected })
}

/** A live catalog read that has not answered by then is abandoned; delegate resolution falls back as before. */
const LIVE_CATALOG_DEADLINE_MS = 5_000
/** How long a model the live catalog was confirmed to lack is not asked for again. */
const CONFIRMED_MISS_TTL_MS = 5 * 60_000

type ProviderListClient = OpencodeClient & {
  provider: { list: (options?: { signal?: AbortSignal }) => Promise<unknown> }
}

function hasProviderList(client: OpencodeClient): client is ProviderListClient {
  return "provider" in client && isRecord(client.provider) && typeof client.provider.list === "function"
}

/** `provider.list` answers `{ data: { all: [{ id, models: { <modelID>: metadata } }] } }` (the v1 SDK client). */
function liveProviderModels(result: unknown): Array<{ provider: string; id: string }> {
  const all = isRecord(result) && isRecord(result.data) && Array.isArray(result.data.all) ? result.data.all : []
  return all.flatMap((provider) => {
    if (!isRecord(provider) || typeof provider.id !== "string" || !isRecord(provider.models)) return []
    const providerID = provider.id
    return Object.entries(provider.models).map(([modelID, metadata]) => ({
      provider: providerID,
      id: isRecord(metadata) && typeof metadata.id === "string" ? metadata.id : modelID,
    }))
  })
}

/** A miss stays remembered until it expires or that provider's cached catalog changes size. */
const confirmedMisses = new Map<string, { readonly expiresAt: number; readonly catalogSize: number }>()

const providerOf = (fullModel: string): string => fullModel.slice(0, fullModel.indexOf("/"))
const catalogSize = (available: Set<string>, provider: string): number =>
  [...available].filter((model) => providerOf(model) === provider).length

function isRememberedMiss(fullModel: string, available: Set<string>, now: number): boolean {
  const miss = confirmedMisses.get(fullModel.toLowerCase())
  if (miss === undefined) return false
  if (miss.expiresAt > now && miss.catalogSize === catalogSize(available, providerOf(fullModel))) return true
  confirmedMisses.delete(fullModel.toLowerCase())
  return false
}

async function readLiveCatalog(client: ProviderListClient, deadlineMs: number): Promise<unknown> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), deadlineMs)
  const deadline = new Promise<never>((_, reject) => {
    controller.signal.addEventListener(
      "abort",
      () => reject(new Error(`live catalog read did not answer within ${deadlineMs}ms`)),
      { once: true },
    )
  })
  try {
    return await Promise.race([client.provider.list({ signal: controller.signal }), deadline])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * A cached catalog can be partial: it was written before a model was registered. Before an explicitly requested
 * model on a provider the catalog already serves is treated as unreachable (and silently replaced by a
 * fallback), confirm it once against Core's live provider catalog, matched the way delegate resolution matches
 * (`fuzzyMatchModel`). A model the live catalog lacks stays missing and is not asked for again for a while; a
 * read that fails or misses the deadline changes nothing.
 */
export async function confirmRequestedModels(
  client: OpencodeClient,
  available: Set<string>,
  requested: ReadonlyArray<string | undefined>,
  options: { readonly deadlineMs?: number; readonly now?: () => number } = {},
): Promise<Set<string>> {
  const now = options.now ?? Date.now
  const providers = new Set([...available].map(providerOf))
  const missing = requested.flatMap((model) => {
    const parsed = model ? parseModelString(model) : null
    if (!parsed || !providers.has(parsed.providerID)) return []
    const fullModel = `${parsed.providerID}/${parsed.modelID}`
    if (fuzzyMatchModel(fullModel, available, [parsed.providerID]) !== null) return []
    return isRememberedMiss(fullModel, available, now()) ? [] : [fullModel]
  })
  if (missing.length === 0 || !hasProviderList(client)) return available
  let result: unknown
  try {
    result = await readLiveCatalog(client, options.deadlineMs ?? LIVE_CATALOG_DEADLINE_MS)
  } catch (err) {
    log("[delegate-task] live catalog check failed; keeping the cached catalog", {
      missing,
      error: err instanceof Error ? err.message : String(err),
    })
    return available
  }
  // The SDK answers an HTTP failure with `{ error }` instead of throwing; that is a failed read, never a confirmed miss.
  if (!isRecord(result) || !isRecord(result.data) || !Array.isArray(result.data.all)) {
    log("[delegate-task] live catalog check returned no catalog; keeping the cached catalog", { missing })
    return available
  }
  const out = new Set(available)
  for (const row of liveProviderModels(result)) if (providers.has(row.provider)) out.add(`${row.provider}/${row.id}`)
  const confirmed: string[] = []
  for (const fullModel of missing) {
    const match = fuzzyMatchModel(fullModel, out, [providerOf(fullModel)])
    if (match !== null) confirmed.push(match)
    else
      confirmedMisses.set(fullModel.toLowerCase(), {
        expiresAt: now() + CONFIRMED_MISS_TTL_MS,
        catalogSize: catalogSize(available, providerOf(fullModel)),
      })
  }
  try {
    rememberConfirmedModels(confirmed)
  } catch (err) {
    // A cache I/O failure must not discard the model Core just confirmed live.
    log("[delegate-task] confirmed model cache refresh failed", {
      error: err instanceof Error ? err.message : String(err),
    })
  }
  log("[delegate-task] requested model missing from the cached catalog; checked the live catalog", {
    missing,
    confirmed,
  })
  return out
}

/** Test-only reset for the remembered live-catalog misses, which live for the process. */
export function _resetConfirmedMissesForTesting(): void {
  confirmedMisses.clear()
}

export async function getAvailableModelsForDelegateTask(client: OpencodeClient): Promise<Set<string>> {
  const providerModelsCache = connectedProvidersCache.readProviderModelsCache()

  if (providerModelsCache?.models) {
    const connected = new Set(providerModelsCache.connected)

    const out = new Set<string>()
    for (const [providerID, models] of Object.entries(providerModelsCache.models)) {
      if (!connected.has(providerID)) continue
      addFromProviderModels(out, providerID, models as Array<string | { id?: string }> | undefined)
    }
    return out
  }

  const connectedProviders = connectedProvidersCache.readConnectedProvidersCache()

  if (!connectedProviders || connectedProviders.length === 0) {
    return new Set()
  }

  if (!hasModelList(client)) {
    return new Set()
  }

  try {
    const result = await client.model.list()
    const rows = extractModelRows(result)

    const connected = new Set(connectedProviders)
    const out = new Set<string>()
    for (const row of rows) {
      if (!connected.has(row.provider)) continue
      out.add(`${row.provider}/${row.id}`)
    }
    return out
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err)
    log("[delegate-task] client.model.list failed", { error: errorMessage })
    return new Set()
  }
}
