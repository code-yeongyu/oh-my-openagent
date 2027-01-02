import { closeSync, openSync, readSync, statSync } from "node:fs"

import { SESSION_CONTROL_DELIVERY_TYPE, SESSION_RELEASED_ENTRY_TYPE, SESSION_RESUMED_ENTRY_TYPE } from "./constants"

const MAX_TRANSCRIPT_CACHE_ENTRIES = 128
const READ_CHUNK_BYTES = 256 * 1024

const RELEASE_MARKER = Buffer.from(SESSION_RELEASED_ENTRY_TYPE, "utf8")
const DELIVERY_MARKER = Buffer.from(SESSION_CONTROL_DELIVERY_TYPE, "utf8")
const RESUMED_MARKER = Buffer.from(SESSION_RESUMED_ENTRY_TYPE, "utf8")
const FOLDED_MARKER = Buffer.from("folded_delivery_ids", "utf8")

export type TranscriptFacts = {
  readonly releases: ReadonlyMap<string, number>
  readonly deliveredIds: ReadonlySet<string>
}

type TranscriptScanEntry = {
  dev: bigint
  ino: bigint
  mtimeNs: bigint
  offset: number
  partial: Buffer
  readonly releases: Map<string, number>
  readonly deliveredIds: Set<string>
}

export type TranscriptScanCache = Map<string, TranscriptScanEntry>

const EMPTY_FACTS: TranscriptFacts = {
  releases: new Map(),
  deliveredIds: new Set(),
}

export function createTranscriptScanCache(): TranscriptScanCache {
  return new Map()
}

function mayHoldFact(line: Buffer): boolean {
  return (
    line.includes(RELEASE_MARKER) ||
    line.includes(DELIVERY_MARKER) ||
    line.includes(RESUMED_MARKER) ||
    line.includes(FOLDED_MARKER)
  )
}

function absorbLine(line: Buffer, releases: Map<string, number>, deliveredIds: Set<string>): void {
  if (line.length === 0 || !mayHoldFact(line)) return
  let entry: unknown
  try {
    entry = JSON.parse(line.toString("utf8"))
  } catch {
    return
  }
  if (typeof entry !== "object" || entry === null) return
  const record = entry as {
    type?: unknown
    customType?: unknown
    data?: { host_instance?: unknown; released_at?: unknown }
    details?: { delivery_id?: unknown; folded_delivery_ids?: unknown }
  }
  if (record.type === "custom" && record.customType === SESSION_RELEASED_ENTRY_TYPE) {
    const instance = record.data?.host_instance
    const at = typeof record.data?.released_at === "string" ? Date.parse(record.data.released_at) : Number.NaN
    if (typeof instance === "string" && instance.length > 0 && Number.isFinite(at)) {
      releases.set(instance, Math.max(at, releases.get(instance) ?? at))
    }
    return
  }
  if (record.type !== "custom_message") return
  if (record.customType === SESSION_CONTROL_DELIVERY_TYPE) {
    const id = record.details?.delivery_id
    if (typeof id === "string" && id.length > 0) deliveredIds.add(id)
    const folded = record.details?.folded_delivery_ids
    if (Array.isArray(folded)) {
      for (const item of folded) if (typeof item === "string" && item.length > 0) deliveredIds.add(item)
    }
    return
  }
  if (record.customType === SESSION_RESUMED_ENTRY_TYPE) {
    const folded = record.details?.folded_delivery_ids
    if (Array.isArray(folded)) {
      for (const item of folded) if (typeof item === "string" && item.length > 0) deliveredIds.add(item)
    }
  }
}

function scanRange(sessionPath: string, entry: TranscriptScanEntry, targetSize: number): void {
  if (targetSize <= entry.offset) return
  const chunkSize = Math.min(READ_CHUNK_BYTES, targetSize - entry.offset)
  const buf = Buffer.allocUnsafe(chunkSize)
  const fd = openSync(sessionPath, "r")
  let pos = entry.offset
  let partial = entry.partial
  try {
    while (pos < targetSize) {
      const want = Math.min(buf.length, targetSize - pos)
      const n = readSync(fd, buf, 0, want, pos)
      if (n <= 0) break
      pos += n
      let start = 0
      while (start < n) {
        const nl = buf.indexOf(0x0a, start)
        if (nl === -1 || nl >= n) break
        const slice = buf.subarray(start, nl)
        const line = partial.length > 0 ? Buffer.concat([partial, slice]) : slice
        partial = Buffer.alloc(0)
        absorbLine(line, entry.releases, entry.deliveredIds)
        start = nl + 1
      }
      if (start < n) {
        const tail = Buffer.from(buf.subarray(start, n))
        partial = partial.length > 0 ? Buffer.concat([partial, tail]) : tail
      }
    }
  } finally {
    closeSync(fd)
  }
  entry.offset = pos
  entry.partial = partial
}

export function scanTranscript(cache: TranscriptScanCache, sessionPath: string | null): TranscriptFacts {
  if (sessionPath === null) return EMPTY_FACTS
  let st: ReturnType<typeof statSync>
  try {
    st = statSync(sessionPath, { bigint: true })
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      cache.delete(sessionPath)
      return EMPTY_FACTS
    }
    throw error
  }
  const size = Number(st.size)
  const dev = BigInt(st.dev)
  const ino = BigInt(st.ino)
  const mtimeNs = BigInt(st.mtimeNs)
  let entry = cache.get(sessionPath)
  const unchanged =
    entry !== undefined && entry.dev === dev && entry.ino === ino && size === entry.offset && entry.mtimeNs === mtimeNs
  if (unchanged && entry !== undefined) {
    if (entry.partial.length === 0) {
      return { releases: entry.releases, deliveredIds: entry.deliveredIds }
    }
    const releases = new Map(entry.releases)
    const deliveredIds = new Set(entry.deliveredIds)
    absorbLine(entry.partial, releases, deliveredIds)
    return { releases, deliveredIds }
  }
  if (
    entry === undefined ||
    entry.dev !== dev ||
    entry.ino !== ino ||
    size < entry.offset ||
    (size === entry.offset && entry.mtimeNs !== mtimeNs)
  ) {
    if (entry === undefined && cache.size >= MAX_TRANSCRIPT_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
    entry = {
      dev,
      ino,
      mtimeNs,
      offset: 0,
      partial: Buffer.alloc(0),
      releases: new Map(),
      deliveredIds: new Set(),
    }
    cache.set(sessionPath, entry)
  }
  if (size > entry.offset) {
    scanRange(sessionPath, entry, size)
    entry.mtimeNs = mtimeNs
  }
  if (entry.partial.length === 0) {
    return { releases: entry.releases, deliveredIds: entry.deliveredIds }
  }
  const releases = new Map(entry.releases)
  const deliveredIds = new Set(entry.deliveredIds)
  absorbLine(entry.partial, releases, deliveredIds)
  return { releases, deliveredIds }
}
