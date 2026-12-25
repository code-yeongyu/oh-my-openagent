// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` agent/image_eviction_policy.py (send-path
// image eviction policy shared by both stateless outbound passes: header-only
// PNG/JPEG dimension reads, the many-image per-request cap, the stepped
// retire-count function, and the session-latched retired image ids).
// No Hermes code copied. Pure functions: no I/O, no network, no timers.
//
// Why the trigger is a provider limit, not a keep-newest count: retiring an
// image edits a message the provider already cached, and Anthropic matches
// its prompt cache on an exact byte prefix. The strict 20-block ceiling
// applies only when some image exceeds the many-image per-side cap (2000 px);
// otherwise the hard 100 ceiling (or the byte budget) binds first.

export const OUTBOUND_IMAGE_LIMIT = 20
export const OUTBOUND_IMAGE_HARD_LIMIT = 100
export const OUTBOUND_IMAGE_BUDGET_BYTES = 24_000_000
export const IMAGE_EVICTION_BATCH = 8
export const OUTBOUND_IMAGE_FLOOR = 3
export const MANY_IMAGE_DIMENSION_LIMIT = 2000

const DIMENSION_PROBE_CHARS = 32 * 1024
const JPEG_SOF_MARKERS: ReadonlySet<number> = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
])

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const

function hasPrefix(raw: Uint8Array, prefix: readonly number[]): boolean {
  if (raw.length < prefix.length) return false
  for (let i = 0; i < prefix.length; i += 1) {
    if (raw[i] !== prefix[i]) return false
  }
  return true
}

function u32be(raw: Uint8Array, offset: number): number {
  return ((raw[offset] << 24) | (raw[offset + 1] << 16) | (raw[offset + 2] << 8) | raw[offset + 3]) >>> 0
}

function u16be(raw: Uint8Array, offset: number): number {
  return (raw[offset] << 8) | raw[offset + 1]
}

/** `[width, height]` for PNG / JPEG bytes, or null when unreadable. Header-only: never a full decode. */
export function imageDimensionsFromBytes(raw: Uint8Array): [number, number] | null {
  if (hasPrefix(raw, PNG_MAGIC) && raw.length >= 24) {
    return [u32be(raw, 16), u32be(raw, 20)]
  }
  if (hasPrefix(raw, [0xff, 0xd8]) && raw.length > 4) {
    let i = 2
    while (i + 9 < raw.length) {
      if (raw[i] !== 0xff) {
        i += 1
        continue
      }
      let marker = raw[i + 1]
      i += 2
      while (marker === 0xff && i < raw.length) {
        marker = raw[i]
        i += 1
      }
      if (marker === 0xd8 || marker === 0xd9) continue
      if (marker === 0xda || i + 2 > raw.length) break
      const segmentLength = u16be(raw, i)
      if (segmentLength < 2 || i + segmentLength > raw.length) break
      if (JPEG_SOF_MARKERS.has(marker) && segmentLength >= 7) {
        return [u16be(raw, i + 5), u16be(raw, i + 3)]
      }
      i += segmentLength
    }
  }
  return null
}

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
const BASE64_LOOKUP = (() => {
  const table = new Map<string, number>()
  for (let i = 0; i < BASE64_ALPHABET.length; i += 1) table.set(BASE64_ALPHABET[i] as string, i)
  return table
})()

/** Lenient base64 decode (non-alphabet characters ignored, `=` terminates); null on malformed input. */
function lenientBase64Decode(text: string): Uint8Array | null {
  const bytes: number[] = []
  let quartet = 0
  let accumulator = 0
  for (const char of text) {
    if (char === "=") break
    const value = BASE64_LOOKUP.get(char)
    if (value === undefined) continue
    accumulator = (accumulator << 6) | value
    quartet += 1
    if (quartet === 4) {
      bytes.push((accumulator >> 16) & 0xff, (accumulator >> 8) & 0xff, accumulator & 0xff)
      quartet = 0
      accumulator = 0
    }
  }
  if (quartet === 1) return null
  if (quartet === 2) {
    bytes.push((accumulator >> 4) & 0xff)
  } else if (quartet === 3) {
    bytes.push((accumulator >> 10) & 0xff, (accumulator >> 2) & 0xff)
  }
  return Uint8Array.from(bytes)
}

/** Longest side (px) of a data URL / bare-base64 image read from the leading prefix, or null when unreadable. */
export function imageMaxSideFromData(data: string | null | undefined): number | null {
  if (!data) return null
  let payload = data
  if (payload.startsWith("data:")) {
    const comma = data.indexOf(",")
    if (comma < 0) return null
    const header = data.slice(0, comma)
    if (!header.includes(";base64")) return null
    payload = data.slice(comma + 1)
  }
  payload = payload.trim()
  const prefixRaw = payload.slice(0, DIMENSION_PROBE_CHARS)
  const prefix = prefixRaw.slice(0, prefixRaw.length - (prefixRaw.length % 4))
  if (prefix === "") return null
  for (const char of prefix) {
    if (char.charCodeAt(0) > 0x7f) return null
  }
  const raw = lenientBase64Decode(prefix)
  if (raw === null) return null
  const dims = imageDimensionsFromBytes(raw)
  return dims === null ? null : Math.max(dims[0], dims[1])
}

/** True only when the longest side is known and within the many-image limit (unknown is NOT safe). */
export function imageWithinManyImageLimit(data: string | null | undefined): boolean {
  const longest = imageMaxSideFromData(data)
  return longest !== null && longest <= MANY_IMAGE_DIMENSION_LIMIT
}

/** True when EVERY image in the request is readable and within the many-image limit (short-circuits). */
export function imagesAllWithinManyImageLimit(datas: Iterable<string | null | undefined>): boolean {
  for (const data of datas) {
    if (!imageWithinManyImageLimit(data)) return false
  }
  return true
}

/** Block ceiling for a request: the strict 20 unless every image is within the many-image cap. */
export function outboundImageBlockLimit(manyImageSafe: boolean): number {
  return manyImageSafe ? OUTBOUND_IMAGE_HARD_LIMIT : OUTBOUND_IMAGE_LIMIT
}

export interface OutboundImageRetireOptions {
  carrierBytesNewestFirst?: readonly number[] | null
  reservedBytes?: number
  manyImageSafe?: boolean
  limit?: number
  budget?: number
  batch?: number
  floor?: number
}

/** How many of the OLDEST image-bearing tool results to retire (max over all prefix lengths). */
export function outboundImageRetireCount(
  carrierBlocksNewestFirst: readonly number[],
  reservedBlocks: number,
  opts: OutboundImageRetireOptions = {},
): number {
  const limit = opts.limit ?? outboundImageBlockLimit(opts.manyImageSafe === true)
  const sizes = opts.carrierBytesNewestFirst ?? null
  const total = carrierBlocksNewestFirst.length
  let best = 0
  for (let m = 1; m <= total; m += 1) {
    const blocks = carrierBlocksNewestFirst.slice(total - m)
    const bytes = sizes === null ? null : sizes.slice(total - m)
    const count = retireCountForRequest(
      blocks,
      reservedBlocks,
      bytes,
      opts.reservedBytes ?? 0,
      limit,
      opts.budget ?? OUTBOUND_IMAGE_BUDGET_BYTES,
      opts.batch ?? IMAGE_EVICTION_BATCH,
      opts.floor ?? OUTBOUND_IMAGE_FLOOR,
    )
    if (count > best) best = count
  }
  return best
}

function retireCountForRequest(
  carrierBlocksNewestFirst: readonly number[],
  reservedBlocks: number,
  sizes: readonly number[] | null,
  reservedBytes: number,
  limit: number,
  budget: number,
  batch: number,
  floorInput: number,
): number {
  const total = carrierBlocksNewestFirst.length
  const blocksKept = new Array<number>(total + 1).fill(0)
  const bytesKept = new Array<number>(total + 1).fill(0)
  for (let i = 0; i < total; i += 1) {
    blocksKept[i + 1] = (blocksKept[i] ?? 0) + (carrierBlocksNewestFirst[i] ?? 0)
    bytesKept[i + 1] = (bytesKept[i] ?? 0) + (sizes === null ? 0 : (sizes[i] ?? 0))
  }
  const bytesFit = (kept: number): boolean => sizes === null || reservedBytes + (bytesKept[kept] ?? 0) <= budget
  const fits = (kept: number): boolean => reservedBlocks + (blocksKept[kept] ?? 0) <= limit && bytesFit(kept)
  if (fits(total)) return 0
  const floor = Math.min(Math.max(floorInput, 0), total)
  if (!fits(0) && bytesFit(floor)) {
    let byteWindow = floor
    for (let k = floor; k <= total; k += 1) {
      if (bytesFit(k)) byteWindow = k
    }
    const quantum = Math.max(1, Math.min(batch, byteWindow - floor + 1))
    const excess = total - floor
    return excess - (excess % quantum)
  }
  let window = 0
  if (fits(0)) {
    for (let k = 0; k <= total; k += 1) {
      if (fits(k)) window = k
    }
  }
  const quantum = Math.max(1, Math.min(batch, window - floor))
  let retire = 0
  while (retire < total) {
    retire = Math.min(retire + quantum, total)
    if (fits(total - retire)) break
  }
  return retire
}

/** Agent-shaped host the session-keyed retired image set lives on. */
export interface HermesRetiredImageHost {
  session_id?: unknown
  _outbound_retired_image_ids?: readonly [unknown, Set<string>]
}

/** Session-keyed latched set of tool-call ids whose images the send path already retired. */
export function outboundRetiredImageIds(agent: HermesRetiredImageHost): Set<string> {
  const sessionId = agent.session_id ?? null
  const held = agent._outbound_retired_image_ids
  if (held === undefined || held[0] !== sessionId) {
    const fresh: [unknown, Set<string>] = [sessionId as unknown, new Set<string>()]
    agent._outbound_retired_image_ids = fresh
    return fresh[1]
  }
  return held[1]
}

/** Widen `retire` so every carrier up to the newest previously retired one stays retired, and record. */
export function latchedRetireCount(
  retire: number,
  carrierIdsNewestFirst: readonly (string | null | undefined)[],
  retiredIds: Set<string> | null | undefined,
): number {
  if (retiredIds === null || retiredIds === undefined) return retire
  const total = carrierIdsNewestFirst.length
  let firstLatched = -1
  for (let n = 0; n < total; n += 1) {
    const cid = carrierIdsNewestFirst[n]
    if (cid && retiredIds.has(cid)) {
      firstLatched = n
      break
    }
  }
  let widened = retire
  if (firstLatched >= 0) widened = Math.max(retire, total - firstLatched)
  for (let i = Math.max(0, total - widened); i < total; i += 1) {
    const cid = carrierIdsNewestFirst[i]
    if (cid) retiredIds.add(cid)
  }
  return widened
}
