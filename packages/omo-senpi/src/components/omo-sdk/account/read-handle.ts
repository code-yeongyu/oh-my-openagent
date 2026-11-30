import type { ReadableHandle } from "../contract"

// account.adopt's credential arrives on a handle the caller opened (security design 5.3), never as a string argument: a
// value passed that way would sit in the caller's own arguments and logs. Read once to its end, capped.
const MAX_BYTES = 64 * 1024

export async function readHandle(handle: ReadableHandle): Promise<string> {
  const chunks: Uint8Array[] = []
  let total = 0
  const iterable: AsyncIterable<Uint8Array | string> =
    handle instanceof ReadableStream ? (handle as unknown as AsyncIterable<Uint8Array>) : handle
  for await (const chunk of iterable) {
    const bytes = typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk
    total += bytes.byteLength
    if (total > MAX_BYTES) throw new RangeError("the handed-over credential is larger than a credential can be")
    chunks.push(bytes)
  }
  return new TextDecoder().decode(Buffer.concat(chunks))
}
