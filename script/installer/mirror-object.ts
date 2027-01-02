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
  try {
    await store.stream(key).pipeTo(
      new WritableStream<Uint8Array>({
        write(chunk) {
          hasher.update(chunk)
          size += chunk.byteLength
        },
      }),
      { signal: deadline },
    )
    deadline.throwIfAborted()
  } catch (cause) {
    if (deadline.aborted)
      throw new Error(`Timed out reading ${key}; rerun installer-mirror for the same tag and channel.`, { cause })
    throw cause
  }
  return { sha256: hasher.digest("hex"), size }
}

export async function readVerifiedObject(
  store: Pick<R2Store, "stream">,
  key: string,
  verify: (stored: { readonly sha256: string; readonly size: number }) => void,
  options: {
    readonly what?: string
    readonly timeoutMs?: number
    readonly createDeadline?: () => AbortSignal
    readonly sleep?: (ms: number) => Promise<unknown>
  } = {},
): Promise<{ readonly sha256: string; readonly size: number }> {
  const what = options.what ?? `read ${key}`
  const createDeadline = options.createDeadline ?? (() => AbortSignal.timeout(options.timeoutMs ?? READ_TIMEOUT_MS))
  return withRetry(
    what,
    async () => {
      const stored = await sha256Object(store, key, createDeadline())
      verify(stored)
      return stored
    },
    options.sleep,
  )
}
