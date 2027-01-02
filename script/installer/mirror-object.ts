import { MirrorPlanError } from "./mirror-plan"
import { withRetry } from "./mirror-retry"
import type { R2Store } from "./r2-store"

export const READ_TIMEOUT_MS = 60_000

export async function sha256Object(
  store: Pick<R2Store, "stream">,
  key: string,
  deadline: AbortSignal = AbortSignal.timeout(READ_TIMEOUT_MS),
): Promise<{ readonly sha256: string; readonly size: number }> {
  const hasher = new Bun.CryptoHasher("sha256")
  let size = 0
  const reader = store.stream(key).getReader()
  const abort = () => {
    void reader.cancel(deadline.reason).catch(() => undefined)
  }
  if (deadline.aborted) {
    abort()
    throw deadline.reason
  }
  deadline.addEventListener("abort", abort, { once: true })
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (deadline.aborted) throw deadline.reason
      if (done) break
      hasher.update(value)
      size += value.byteLength
    }
  } finally {
    deadline.removeEventListener("abort", abort)
    reader.releaseLock()
  }
  return { sha256: hasher.digest("hex"), size }
}

export async function existsObjectWithRetry(
  store: Pick<R2Store, "exists">,
  key: string,
  options?: {
    readonly what?: string
    readonly timeoutMs?: number
    readonly sleep?: (ms: number) => Promise<void>
  },
): Promise<boolean> {
  const timeoutMs = options?.timeoutMs ?? READ_TIMEOUT_MS
  return withRetry(
    options?.what ?? `exists ${key}`,
    () =>
      new Promise<boolean>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timed out checking existence of ${key} after ${timeoutMs}ms`))
        }, timeoutMs)
        store.exists(key).then(
          (value) => {
            clearTimeout(timer)
            resolve(value)
          },
          (error) => {
            clearTimeout(timer)
            reject(error)
          },
        )
      }),
    options?.sleep,
  )
}

export async function readVerifiedObject(
  store: Pick<R2Store, "stream">,
  key: string,
  verify: (stored: { readonly sha256: string; readonly size: number }) => void,
  options?: {
    readonly what?: string
    readonly createDeadline?: () => AbortSignal
    readonly timeoutMs?: number
    readonly sleep?: (ms: number) => Promise<void>
  },
): Promise<{ readonly sha256: string; readonly size: number }> {
  const createDeadline =
    options?.createDeadline ?? (() => AbortSignal.timeout(options?.timeoutMs ?? READ_TIMEOUT_MS))
  return withRetry(
    options?.what ?? `read ${key}`,
    async () => {
      const stored = await sha256Object(store, key, createDeadline())
      verify(stored)
      return stored
    },
    options?.sleep,
  )
}

export interface ReleaseAssetSpec {
  readonly name: string
  readonly sha256: string
  readonly size: number
}

export async function syncReleaseAsset(
  store: Pick<R2Store, "exists" | "stream">,
  key: string,
  asset: ReleaseAssetSpec,
  upload: () => Promise<void>,
  options?: {
    readonly timeoutMs?: number
    readonly sleep?: (ms: number) => Promise<void>
    readonly log?: (message: string) => void
  },
): Promise<"kept" | "uploaded"> {
  const log = options?.log ?? (() => undefined)
  log(`checking ${key}`)
  if (
    await existsObjectWithRetry(store, key, {
      what: `exists ${key}`,
      timeoutMs: options?.timeoutMs,
      maxAttempts: options?.maxAttempts,
      sleep: options?.sleep,
    })
  ) {
    log(`comparing existing ${key} (${asset.size} B)`)
    await readVerifiedObject(
      store,
      key,
      (stored) => {
        if (stored.sha256 !== asset.sha256 || stored.size !== asset.size)
          throw new MirrorPlanError(
            `${key} already holds different bytes (${stored.sha256}/${stored.size}); refusing to overwrite an immutable object`,
          )
      },
      {
        what: `read existing ${key}`,
        timeoutMs: options?.timeoutMs,
        maxAttempts: options?.maxAttempts,
        sleep: options?.sleep,
      },
    )
    log(`kept ${asset.name} (already mirrored, sha256 matches)`)
    return "kept"
  }
  log(`uploading ${key}`)
  await upload()
  log(`uploaded ${asset.name} (${asset.size} B)`)
  return "uploaded"
}

export async function verifyReadBackAsset(
  store: Pick<R2Store, "stream">,
  key: string,
  asset: ReleaseAssetSpec,
  options?: {
    readonly timeoutMs?: number
    readonly sleep?: (ms: number) => Promise<void>
    readonly log?: (message: string) => void
  },
): Promise<{ readonly sha256: string; readonly size: number }> {
  const log = options?.log ?? (() => undefined)
  log(`reading back ${key}`)
  const stored = await readVerifiedObject(
    store,
    key,
    (candidate) => {
      if (candidate.sha256 !== asset.sha256 || candidate.size !== asset.size) {
        throw new MirrorPlanError(`read-back mismatch for ${asset.name}: ${candidate.sha256}/${candidate.size}`)
      }
    },
    {
      what: `read back ${key}`,
      timeoutMs: options?.timeoutMs,
      maxAttempts: options?.maxAttempts,
      sleep: options?.sleep,
    },
  )
  log(`verified ${key} (${stored.size} B)`)
  return stored
}
