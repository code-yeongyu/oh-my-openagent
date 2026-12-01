import { randomBytes } from "node:crypto"
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { resolveOtlpEndpoint } from "./otlp-config"
import type { TelemetryEnv } from "./types"

/**
 * `pending`: no key yet (network error, timeout, 5xx, 429/503, consent not given at that moment); ask again
 * later. `refused`: a settled answer for this process (bad hash or endpoint, another 4xx, an invalidated key).
 */
export type IngestKeyResult =
  { readonly kind: "key"; readonly key: string } | { readonly kind: "pending" } | { readonly kind: "refused" }

const PENDING: IngestKeyResult = { kind: "pending" }
const REFUSED: IngestKeyResult = { kind: "refused" }

// Settled answers (a key, a refusal, an invalidation) last until process exit; parallel callers share one request.
const keys = new Map<string, { readonly endpoint: string; readonly pending: Promise<IngestKeyResult> }>()
// After a transient failure the next register waits 1 min, doubling up to 30 min, for the life of the process.
const retries = new Map<string, { readonly at: number; readonly delayMs: number }>()
// Registration runs off the startup path (asked by the sender before a send), so it gets a request-sized deadline.
const REGISTRATION_TIMEOUT_MS = 10_000
const DEFAULT_BACKOFF_MS = 60_000
const MAX_RETRY_BACKOFF_MS = 30 * 60 * 1_000
const MAX_BACKOFF_MS = 24 * 60 * 60 * 1_000

/** The collector products that register per-install ingest keys (POST /v1/register). */
export type IngestKeyProduct = "omo-senpi" | "omo-opencode" | "omo-codex"

/** Where a product caches its key: `<root>/<product>/otlp-ingest-key.json`. */
function cachePath(root: string, product: IngestKeyProduct): string {
  return join(root, product, "otlp-ingest-key.json")
}

function validKey(key: unknown, hash: string, product: IngestKeyProduct): key is string {
  return (
    typeof key === "string" &&
    key.startsWith(`v1.${product}.${hash}.`) &&
    new RegExp(`^v1\\.${product}\\.[a-f0-9]{64}\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+$`, "u").test(key)
  )
}

function readCache(path: string): { endpoint?: unknown; key?: unknown; notBefore?: unknown } {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"))
    return typeof value === "object" && value !== null ? value : {}
  } catch {
    return {}
  }
}

function writeCache(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`
  try {
    writeFileSync(temporary, JSON.stringify(value), { mode: 0o600, flag: "wx" })
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
}

type RegisterInput = {
  readonly product: IngestKeyProduct
  readonly root: string
  readonly env: TelemetryEnv
  readonly hash: string
  readonly consent: () => boolean
  readonly now?: () => number
}

/** Runs only behind the adapter's consent/env gate; no errors or credentials reach diagnostics. */
export async function resolveInstallIngestKey(input: RegisterInput): Promise<IngestKeyResult> {
  const now = input.now ?? Date.now
  const path = cachePath(input.root, input.product)
  if (!/^[a-f0-9]{64}$/u.test(input.hash)) return REFUSED
  let endpoint: string
  try {
    const base = new URL(resolveOtlpEndpoint(input.env))
    endpoint = `${base.origin}${base.pathname.replace(/\/+$/u, "")}`
  } catch {
    return REFUSED
  }
  let entry = keys.get(path)
  if (entry === undefined) {
    if (now() < (retries.get(path)?.at ?? 0)) return PENDING
    const pending = register(input, path, endpoint, now)
    entry = { endpoint, pending }
    keys.set(path, entry)
    void pending.then((result) => settle(path, entry, result, now))
  }
  if (entry.endpoint !== endpoint) return REFUSED
  const result = await entry.pending
  return result.kind === "key" && !validKey(result.key, input.hash, input.product) ? REFUSED : result
}

/** A pending answer frees the slot and pushes the next attempt back; a key or a refusal stays for the process. */
function settle(
  path: string,
  entry: { readonly pending: Promise<IngestKeyResult> } | undefined,
  result: IngestKeyResult,
  now: () => number,
): void {
  if (result.kind !== "pending") {
    retries.delete(path)
    return
  }
  if (keys.get(path) === entry) keys.delete(path)
  const previous = retries.get(path)?.delayMs
  const delayMs = previous === undefined ? DEFAULT_BACKOFF_MS : Math.min(previous * 2, MAX_RETRY_BACKOFF_MS)
  retries.set(path, { at: now() + delayMs, delayMs })
}

async function register(
  input: RegisterInput,
  path: string,
  endpoint: string,
  now: () => number,
): Promise<IngestKeyResult> {
  try {
    const cached = readCache(path)
    if (cached.endpoint === endpoint) {
      if (validKey(cached.key, input.hash, input.product)) {
        chmodSync(path, 0o600)
        return { kind: "key", key: cached.key }
      }
      if (typeof cached.notBefore === "number" && cached.notBefore > now()) return PENDING
    }
    if (!input.consent()) return PENDING
    const response = await fetch(`${endpoint}/v1/register`, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ product: input.product, install_hash: input.hash }),
      signal: AbortSignal.timeout(REGISTRATION_TIMEOUT_MS),
    })
    if (!input.consent()) return PENDING
    if (response.status === 429 || response.status === 503) {
      writeCache(path, { endpoint, notBefore: notBeforeOf(response.headers.get("retry-after"), now()) })
      return PENDING
    }
    if (response.status >= 500) return PENDING
    if (response.status !== 200) return REFUSED
    const value: unknown = await response.json()
    if (
      typeof value !== "object" ||
      value === null ||
      !("key" in value) ||
      !validKey(value.key, input.hash, input.product)
    )
      return REFUSED
    if (!input.consent()) return PENDING
    writeCache(path, { endpoint, key: value.key })
    return { kind: "key", key: value.key }
  } catch {
    // Network errors, timeouts and unreadable bodies (a captive portal, a cut connection) are transient.
    return PENDING
  }
}

function notBeforeOf(retryAfter: string | null, now: number): number {
  const seconds = retryAfter === null || retryAfter.trim() === "" ? NaN : Number(retryAfter)
  const at = Number.isFinite(seconds) ? now + seconds * 1_000 : Date.parse(retryAfter ?? "")
  return Math.min(now + MAX_BACKOFF_MS, Math.max(now + DEFAULT_BACKOFF_MS, Number.isFinite(at) ? at : 0))
}

/** Do not delete a replacement another process has already registered. Never re-register in this run. */
export function invalidateInstallIngestKey(root: string, product: IngestKeyProduct, key: string): void {
  const path = cachePath(root, product)
  keys.set(path, { endpoint: "", pending: Promise.resolve(REFUSED) })
  retries.delete(path)
  try {
    if (readCache(path).key === key) rmSync(path, { force: true })
  } catch {
    // A read-only cache cannot be repaired by telemetry; leave it for a later run.
    return
  }
}
