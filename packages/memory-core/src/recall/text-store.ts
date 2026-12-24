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
  fileIdentity,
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
/**
 * How long a file of another version of this store stays. Both versions can run side by side for days, and each would
 * otherwise remove what the other one reads.
 */
const FOREIGN_SEGMENT_MS = 7 * 24 * 60 * 60_000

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
  /**
   * Files this version cannot use, by name: damaged ones, and segments of another version. They are not opened again
   * until another file takes the name.
   */
  private readonly rejected = new Map<string, { readonly identity: string; readonly isDamaged: boolean }>()

  private constructor(
    private readonly repoDir: string,
    private readonly onError: (error: unknown) => void,
  ) {
    this.dir = join(repoDir, ".git", RECALL_TEXT_STORE_NAME)
  }

  /** `undefined` when `.git` is not a directory (a worktree or submodule checkout). */
  static async open(repoDir: string, onError: (error: unknown) => void): Promise<RecallTextStore | undefined> {
    const isRepository = await stat(join(repoDir, ".git")).then(
      (info) => info.isDirectory(),
      () => false,
    )
    return isRepository ? new RecallTextStore(repoDir, onError) : undefined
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

  /**
   * Follows the segments other processes wrote and removed. Never rejects: what cannot be read here is reported, and
   * its notes come from git. A lost segment is opened again, because the refusal may have been a passing one.
   */
  async refresh(): Promise<void> {
    const names = (await this.names()).filter((name) => name.endsWith(SEGMENT_SUFFIX))
    const segments = new Map<string, RecallTextSegment>()
    for (const name of names) {
      const known = this.segments.get(name)
      if (known?.damage === "changed") this.rejected.set(name, { identity: known.identity, isDamaged: true })
      const segment = known === undefined || known.isLost ? await this.openSegment(name) : known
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
        if (writer !== undefined)
          for (const { segment, texts } of this.sparseTexts(live, written))
            for await (const input of segment.inputs(texts)) await add(input)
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

  /**
   * The live texts of every segment that serves less than half of the text it holds, without the ones this write or a
   * fuller segment holds too: an earlier write carried those over, and the sparse file only waits for its grace period to
   * end. Each text is taken from one segment: until that period ends, every earlier write left a file with the same notes.
   */
  private sparseTexts(
    live: ReadonlySet<string>,
    written: ReadonlySet<string>,
  ): { readonly segment: RecallTextSegment; readonly texts: readonly SegmentText[] }[] {
    const bytes = (list: readonly SegmentText[]): number => list.reduce((sum, text) => sum + text.bytes, 0)
    const sparse: { readonly segment: RecallTextSegment; readonly kept: readonly SegmentText[] }[] = []
    const held = new Set(written)
    for (const segment of this.segments.values()) {
      const texts = [...segment.texts.values()]
      const kept = texts.filter((text) => live.has(text.oid))
      if (bytes(kept) * 2 < bytes(texts)) sparse.push({ segment, kept })
      else for (const { oid } of kept) held.add(oid)
    }
    // The segment that serves the most comes first, so that few files are read.
    return sparse
      .sort((left, right) => bytes(right.kept) - bytes(left.kept))
      .flatMap(({ segment, kept }) => {
        const texts = kept.filter(({ oid }) => !held.has(oid))
        for (const { oid } of texts) held.add(oid)
        return texts.length === 0 ? [] : [{ segment, texts }]
      })
  }

  /** Removes the temp files of dead writes, and segments whose live notes newer segments have held for a while. */
  private async removeStale(live: ReadonlySet<string>): Promise<void> {
    const now = Date.now()
    const ages = new Map<string, number>()
    for (const name of await this.names()) {
      const info = await stat(join(this.dir, name)).catch(() => undefined)
      if (info === undefined) continue
      const age = now - info.mtimeMs
      ages.set(name, age)
      const rejected = this.rejected.get(name)
      const isUseless = rejected?.identity === fileIdentity(info) && (rejected.isDamaged || age > FOREIGN_SEGMENT_MS)
      if (isUseless || (name.endsWith(".tmp") && age > STALE_TEMP_MS)) await this.remove(name)
    }
    const settled = [...this.segments]
      .filter(([name]) => (ages.get(name) ?? 0) > SEGMENT_GRACE_MS)
      .sort(([left], [right]) => (ages.get(left) ?? 0) - (ages.get(right) ?? 0))
    const covered = new Set<string>()
    for (const [name, segment] of settled) {
      const serves = [...segment.texts.keys()].filter((oid) => live.has(oid) && !covered.has(oid))
      if (serves.length === 0) {
        await this.remove(name)
        this.segments.delete(name)
      }
      for (const oid of serves) covered.add(oid)
    }
  }

  /** Windows refuses while a reader has the file open, and a read-only disk always; the next write tries again. */
  private async remove(name: string): Promise<void> {
    await rm(join(this.dir, name), { force: true }).catch(this.onError)
  }

  private async openSegment(name: string): Promise<RecallTextSegment | undefined> {
    const path = join(this.dir, name)
    try {
      const rejected = this.rejected.get(name)
      if (rejected !== undefined && rejected.identity === fileIdentity(await stat(path))) return undefined
      const { identity, segment } = await RecallTextSegment.open(path, this.fingerprint)
      if (segment === undefined) this.rejected.set(name, { identity, isDamaged: false })
      else this.rejected.delete(name)
      return segment
    } catch (error) {
      if (!isMissing(error)) this.onError(error)
      return undefined
    }
  }

  private async names(): Promise<string[]> {
    try {
      return (await readdir(this.dir)).map((name) => basename(name))
    } catch (error) {
      if (!isMissing(error)) this.onError(error)
      return []
    }
  }
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT"
}
