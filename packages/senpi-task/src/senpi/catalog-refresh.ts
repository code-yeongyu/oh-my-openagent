// A model check that refuses a model because the catalog does not list it is answering from the catalog's
// last refresh. An extension provider's persisted catalog can lag its live gateway, so a refusal is confirmed
// against ONE refresh first (#16731, #16732): the check re-runs once, and a model still absent keeps the
// same refusal. Every catalog-miss refusal path goes through recheckAfterCatalogRefresh.

const REFRESH_TIMEOUT_MS = 15_000
// A refresh that settled this recently already answers a second miss: one reflection run checks the
// parent registry and then the child catalog, and a model truly absent must not refetch on every spawn.
const REFRESH_REUSE_MS = 30_000
// senpi's OFFLINE switch under every brand prefix (`envValue("OFFLINE")`): offline keeps the refresh
// to stored catalogs, exactly like the /model picker's on-request refresh.
const OFFLINE_ENV_NAMES = ["OMO_OFFLINE", "SENPI_OFFLINE", "PI_OFFLINE"] as const

/** The refresh half of senpi's ModelRuntime; a live model registry carries it as `modelRuntime`. */
export type RefreshableModelCatalog = {
  refresh(options: {
    readonly allowNetwork?: boolean
    readonly force?: boolean
    readonly signal?: AbortSignal
  }): Promise<{ readonly errors: ReadonlyMap<string, Error> }>
}

type RefreshOptions = {
  readonly env?: NodeJS.ProcessEnv
  readonly now?: () => number
  readonly warn?: (message: string, details?: unknown) => void
}

export type CatalogRecheckInput<T> = RefreshOptions & {
  /** The check. `afterRefresh` is true on the one re-run, so a caller caching catalog reads must read past it. */
  readonly check: (afterRefresh: boolean) => T | Promise<T>
  readonly missed: (result: T) => boolean
  readonly catalog: RefreshableModelCatalog | undefined
}

type RefreshState = { readonly done: Promise<void>; settledAt: number | undefined }

const refreshes = new WeakMap<RefreshableModelCatalog, RefreshState>()

/**
 * Run `check`; when it reports a catalog miss, refresh the catalog once (network unless OFFLINE, forced past
 * provider freshness windows, bounded by a timeout) and return the re-run's answer. Concurrent misses share one
 * refresh, and a refresh that settled within REFRESH_REUSE_MS is reused. A failed refresh is reported to `warn`
 * and the re-run still decides, so the refusal never gets weaker than the catalog.
 */
export async function recheckAfterCatalogRefresh<T>(input: CatalogRecheckInput<T>): Promise<T> {
  const first = await input.check(false)
  if (input.catalog === undefined || !input.missed(first)) return first
  await refreshOnce(input.catalog, input)
  return input.check(true)
}

/** The refreshable catalog under a live senpi model registry; undefined for a registry port without one. */
export function refreshableModelCatalog(registry: unknown): RefreshableModelCatalog | undefined {
  if (registry === null || typeof registry !== "object") return undefined
  const runtime: unknown = Reflect.get(registry, "modelRuntime")
  if (runtime === null || typeof runtime !== "object") return undefined
  return typeof Reflect.get(runtime, "refresh") === "function" ? (runtime as RefreshableModelCatalog) : undefined
}

function refreshOnce(catalog: RefreshableModelCatalog, input: RefreshOptions): Promise<void> {
  const now = input.now ?? Date.now
  const previous = refreshes.get(catalog)
  if (previous !== undefined && (previous.settledAt === undefined || now() - previous.settledAt < REFRESH_REUSE_MS)) {
    return previous.done
  }
  const state: RefreshState = {
    done: runRefresh(catalog, input).finally(() => {
      state.settledAt = now()
    }),
    settledAt: undefined,
  }
  refreshes.set(catalog, state)
  return state.done
}

async function runRefresh(catalog: RefreshableModelCatalog, input: RefreshOptions): Promise<void> {
  const signal = AbortSignal.timeout(REFRESH_TIMEOUT_MS)
  const env = input.env ?? process.env
  try {
    const result = await settleWithin(
      catalog.refresh({
        allowNetwork: !OFFLINE_ENV_NAMES.some((name) => env[name] !== undefined),
        force: true,
        signal,
      }),
      signal,
    )
    if (result.errors.size > 0) {
      input.warn?.("model catalog refresh failed for some providers; their stored catalogs decide the re-check", {
        providers: Object.fromEntries([...result.errors].map(([provider, error]) => [provider, error.message])),
      })
    }
  } catch (error) {
    input.warn?.("model catalog refresh failed; the stored catalog decides the re-check", {
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

// The refresh honours its signal, but a provider hook that ignores it must not hold the check past the bound.
function settleWithin<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(signal.reason)
    if (signal.aborted) return abort()
    signal.addEventListener("abort", abort, { once: true })
    operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort))
  })
}
