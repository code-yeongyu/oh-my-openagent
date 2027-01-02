import { withRetry } from "./mirror-retry"
import type { R2Store } from "./r2-store"

// 82 read-backs of files up to 272 MB took 23 s at most (v5.1.209 to v5.1.213).
const READ_MS = 60_000

/**
 * The SHA-256 and size of one object. A read that fails, hangs or ends before `size` bytes is done again from the start;
 * the caller compares the rest.
 */
export function sha256Object(
  store: Pick<R2Store, "stream">,
  key: string,
  size: number,
  limit: () => AbortSignal = () => AbortSignal.timeout(READ_MS),
  sleep?: (ms: number) => Promise<unknown>,
): Promise<{ readonly sha256: string; readonly size: number }> {
  return withRetry(`read ${key}`, () => readOnce(store, key, size, limit()), sleep)
}

async function readOnce(store: Pick<R2Store, "stream">, key: string, expected: number, deadline: AbortSignal) {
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
  if (size < expected) throw new Error(`${key} ended after ${size} of ${expected} bytes`)
  return { sha256: hasher.digest("hex"), size }
}
