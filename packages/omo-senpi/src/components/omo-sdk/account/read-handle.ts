import type { ReadableHandle } from "../contract"

// account.adopt's credential arrives on a handle the caller opened (security design 5.3), never as a string argument: a
// value passed that way would sit in the caller's own arguments and logs. Read once to its end, capped.
const MAX_BYTES = 64 * 1024

async function* chunksOf(handle: ReadableHandle): AsyncGenerator<Uint8Array | string> {
  if (!(handle instanceof ReadableStream)) {
    yield* handle
    return
  }
  const reader = handle.getReader()
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read()) yield next.value
  } finally {
    reader.releaseLock()
  }
}

export async function readHandle(handle: ReadableHandle): Promise<string> {
  const chunks: Uint8Array[] = []
  let total = 0
  for await (const chunk of chunksOf(handle)) {
    const bytes = typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk
    total += bytes.byteLength
    if (total > MAX_BYTES) throw new RangeError("the handed-over credential is larger than a credential can be")
    chunks.push(bytes)
  }
  return new TextDecoder().decode(Buffer.concat(chunks))
}
