// The recall text store: note text on disk instead of in the heap of every process (#17746). It lives in the memory
// repository's git dir as a set of immutable segments (text-segment.ts). Like the persisted BM25 terms it is a derived
// cache and never a source of truth: it is not committed or synced, and a note it does not hold is read from git.
//
// Safety does not rest on the lock. Texts are addressed by git blob id, so whichever segment answers, the text is
// the same one, and two processes that write at once only waste space. The lock keeps many sessions that start
// together from each writing the whole corpus. specs/tla/recall-text-store.tla.ts models writers, readers and removal.

import { basename, join } from "node:path"

import { mkdir, readdir, rm, stat } from "../fs/resilient"
import { acquireLock, createLockRecord, LockContentionError, releaseLock } from "../locks"
import { parseMemoryFile } from "../memfs"
import { normalizeText } from "../search"
import { isRecallTermSaveExcluded, trackRecallTermSave } from "./bm25-persist-gate"
import {
  recallTextKey,
  RecallTextSegment,
  SEGMENT_SUFFIX,
  type SegmentInput,
  type SegmentText,
  SegmentWriter,
} from "./text-segment"

export const RECALL_TEXT_STORE_NAME = "omo-recall-text"
/** Bump with any change to parseMemoryFile or normalizeText; the probes may not exercise it. */
const TEXT_VERSION = 1
const FINGERPRINT_PROBE = '---\ndescription: "Probe: İ \\"q\\""\n---\nÀ  B\n\tＡ 한글\u3000Σ\n'
/** A temp file this old belongs to a write whose process died before its rename. */
const STALE_TEMP_MS = 10 * 60_000
/**
 * How long a segment stays after a newer one holds every note it still serves. A process that loaded its corpus just
 * before keeps reading the old file; it lists the segments again on the next HEAD move it sees.
 */
export const SEGMENT_GRACE_MS = 60 * 60_000
const LOCK_NAME = "write.lock"

function fingerprintOf(): string {
  const { frontmatter, body } = parseMemoryFile(FINGERPRINT_PROBE)
  return JSON.stringify([TEXT_VERSION, frontmatter.description, body, normalizeText(body)])
}

/** The record of one blob: its parsed text, or the fact that it is not a valid memory file. */
export function segmentInput(oid: string, parsed: { description: string; body: string } | undefined): SegmentInput {
  if (parsed === undefined) {
    const empty = Buffer.alloc(0)
    return { oid, description: undefined, textKey: "", body: empty, haystack: empty, singleByte: true }
  }
  const { description, body } = parsed
  const normalized = normalizeText(`${description}\n${body}`)
  const haystack = Buffer.from(normalized, "utf8")
  return {
    oid,
    description,
    textKey: recallTextKey(description, body),
    body: Buffer.from(body, "utf8"),
    haystack,
    singleByte: haystack.length === normalized.length,
  }
}

export interface RecallTextWriteOptions {
  /** How long to wait for another process that is writing; its segment usually answers what is missing here. */
  readonly waitMs: number
  /** Every blob id of the loaded revision, to tell live text from text no note uses any more. */
  readonly live: ReadonlySet<string>
}

export class RecallTextStore {
  private readonly dir: string
  private readonly fingerprint = fingerprintOf()
  private segments = new Map<string, RecallTextSegment>()
  /** Files that are not a segment this version can read; they are not opened again. */
  private readonly foreign = new Set<string>()

  private constructor(private readonly repoDir: string) {
    this.dir = join(repoDir, ".git", RECALL_TEXT_STORE_NAME)
  }

  /** `undefined` when `.git` is not a directory (a worktree or submodule checkout). */
  static async open(repoDir: string): Promise<RecallTextStore | undefined> {
    const isRepository = await stat(join(repoDir, ".git")).then(
      (info) => info.isDirectory(),
      () => false,
    )
    return isRepository ? new RecallTextStore(repoDir) : undefined
  }

  /** True once a read failed: the notes that read from here have to be loaded again. */
  get isDamaged(): boolean {
    return [...this.segments.values()].some((segment) => segment.isLost)
  }

  find(oid: string): SegmentText | undefined {
    for (const segment of this.segments.values()) {
      const text = segment.texts.get(oid)
      if (text !== undefined && !segment.isLost) return text
    }
    return undefined
  }

  /** Whether `text` is still served; its segment may have been removed since it was found. */
  serves(text: { readonly source: unknown }): boolean {
    for (const segment of this.segments.values()) if (segment === text.source) return !segment.isLost
    return false
  }

  /** Follows the segments other processes wrote and removed. */
  async refresh(): Promise<void> {
    const names = (await this.names()).filter((name) => name.endsWith(SEGMENT_SUFFIX))
    const segments = new Map<string, RecallTextSegment>()
    for (const name of names) {
      const known = this.segments.get(name)
      if (known?.isLost === true) {
        // Its name promised content it no longer has. Removed, so that no other process trusts it.
        await rm(join(this.dir, name), { force: true })
        continue
      }
      const segment = known ?? (await this.openSegment(name))
      if (segment !== undefined) segments.set(name, segment)
    }
    this.segments = segments
  }

  /**
   * Writes the inputs `fill` adds, together with the live text of segments that hold mostly dead text, as one new
   * segment. `fill` runs under the lock and after a refresh, so it can skip what another process just wrote.
   * Resolves false when another process holds the lock or a restore replaces the repository.
   */
  async write(
    fill: (add: (input: SegmentInput) => Promise<void>) => Promise<void>,
    options: RecallTextWriteOptions,
  ): Promise<boolean> {
    if (isRecallTermSaveExcluded(this.repoDir)) return false
    const writing = this.writeLocked(fill, options)
    trackRecallTermSave(
      this.repoDir,
      writing.then(
        () => undefined,
        () => undefined,
      ),
    )
    return await writing
  }

  private async writeLocked(
    fill: (add: (input: SegmentInput) => Promise<void>) => Promise<void>,
    { live, waitMs }: RecallTextWriteOptions,
  ): Promise<boolean> {
    await mkdir(this.dir, { recursive: true })
    const lock = join(this.dir, LOCK_NAME)
    const record = await createLockRecord("recall-text")
    try {
      await acquireLock(lock, record, { waitTimeoutMs: waitMs, retryDelayMs: 100 })
    } catch (error) {
      if (error instanceof LockContentionError) return false
      throw error
    }
    try {
      await this.refresh()
      await this.removeStale(live)
      let writer: SegmentWriter | undefined
      const written = new Set<string>()
      const add = async (input: SegmentInput): Promise<void> => {
        if (written.has(input.oid)) return
        written.add(input.oid)
        writer ??= await SegmentWriter.create(this.dir, this.fingerprint)
        await writer.add(input)
      }
      try {
        await fill(add)
        // Only a write that has something new also compacts; otherwise there is nothing to carry the text into.
        if (writer !== undefined) for (const text of this.sparseTexts(live)) await add(text.input())
        if (isRecallTermSaveExcluded(this.repoDir)) return false
        await writer?.finish()
        writer = undefined
      } finally {
        await writer?.abort()
      }
      await this.refresh()
      return true
    } finally {
      await releaseLock(lock, record)
    }
  }

  /** The live texts of every segment that serves less than half of the text it holds. */
  private sparseTexts(live: ReadonlySet<string>): SegmentText[] {
    return [...this.segments.values()].flatMap((segment) => {
      const texts = [...segment.texts.values()]
      const kept = texts.filter((text) => live.has(text.oid))
      const bytes = (list: readonly SegmentText[]): number => list.reduce((sum, text) => sum + text.bytes, 0)
      return bytes(kept) * 2 < bytes(texts) ? kept : []
    })
  }

  /** Removes the temp files of dead writes, and segments whose live notes newer segments have held for a while. */
  private async removeStale(live: ReadonlySet<string>): Promise<void> {
    const now = Date.now()
    const ages = new Map<string, number>()
    for (const name of await this.names()) {
      const info = await stat(join(this.dir, name)).catch(() => undefined)
      if (info === undefined) continue
      ages.set(name, now - info.mtimeMs)
      if (name.endsWith(".tmp") && now - info.mtimeMs > STALE_TEMP_MS) await rm(join(this.dir, name), { force: true })
    }
    const settled = [...this.segments]
      .filter(([name]) => (ages.get(name) ?? 0) > SEGMENT_GRACE_MS)
      .sort(([left], [right]) => (ages.get(left) ?? 0) - (ages.get(right) ?? 0))
    const covered = new Set<string>()
    for (const [name, segment] of settled) {
      const serves = [...segment.texts.keys()].filter((oid) => live.has(oid) && !covered.has(oid))
      if (serves.length === 0) {
        // Windows refuses while a reader has the file open; the next write tries again.
        await rm(join(this.dir, name), { force: true }).catch(() => undefined)
        this.segments.delete(name)
      }
      for (const oid of serves) covered.add(oid)
    }
  }

  private async openSegment(name: string): Promise<RecallTextSegment | undefined> {
    if (this.foreign.has(name)) return undefined
    try {
      const segment = await RecallTextSegment.open(join(this.dir, name), this.fingerprint)
      if (segment === undefined) this.foreign.add(name)
      return segment
    } catch (error) {
      if (isMissing(error)) return undefined
      throw error
    }
  }

  private async names(): Promise<string[]> {
    try {
      return (await readdir(this.dir)).map((name) => basename(name))
    } catch (error) {
      if (isMissing(error)) return []
      throw error
    }
  }
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT"
}
