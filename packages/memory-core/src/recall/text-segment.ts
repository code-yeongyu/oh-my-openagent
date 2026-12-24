// One immutable file of the recall text store: the bodies and normalized texts of a set of notes, addressed by git
// blob id. It is written once under a temporary name, synced, and renamed to a name derived from its own index, so a
// reader sees a complete file or none, and a name never changes its content.
//
// Layout: MAGIC and version (8 bytes); chunks, each the normalized texts of some notes followed by their bodies, all
// UTF-8; the index as JSON; a footer with the index offset, its length and its SHA-1. Normalized texts sit next to
// each other because a search reads all of them and a body is read for a returned note only.

import { createHash, randomUUID } from "node:crypto"
import { join } from "node:path"
import { crc32 } from "node:zlib"

import { closeSync, fstatSync, open, openSync, readSync, rename, retryOnEintr, rm } from "../fs/resilient"
import type { FileHandle } from "../fs/resilient"
import type { StoredNoteText, StoredTextSource } from "./note"

const MAGIC = 0x5854_524f
const FORMAT_VERSION = 1
const HEADER_BYTES = 8
const FOOTER_BYTES = 40
/** Text buffered before a chunk is written, and the largest single read of a scan that holds more than one note. */
const CHUNK_BYTES = 4 * 1024 * 1024
/** The least that is read at once while notes are carried over: the notes of one write lie next to each other. */
const READ_AHEAD_BYTES = 256 * 1024
export const SEGMENT_SUFFIX = ".seg"

/** The file behind a note is gone or no longer holds it; the corpus has to be loaded again. */
export class RecallTextLostError extends Error {
  override readonly name = "RecallTextLostError"
}

export interface SegmentInput {
  readonly oid: string
  /** `undefined` records a blob that is not a valid memory file, so it is not read from git again either. */
  readonly description: string | undefined
  readonly textKey: string
  readonly body: Buffer
  readonly haystack: Buffer
  readonly singleByte: boolean
}

type IndexRow = readonly [
  oid: string,
  description: string | null,
  textKey: string,
  haystackOffset: number,
  haystackBytes: number,
  bodyOffset: number,
  bodyBytes: number,
  singleByte: 0 | 1,
  haystackChecksum: number,
]

interface SegmentIndex {
  readonly fingerprint: string
  readonly rows: readonly IndexRow[]
}

export class SegmentText implements StoredNoteText {
  constructor(
    readonly source: RecallTextSegment,
    readonly oid: string,
    readonly description: string | undefined,
    readonly textKey: string,
    readonly haystackOffset: number,
    readonly haystackBytes: number,
    readonly bodyOffset: number,
    readonly bodyBytes: number,
    readonly singleByte: boolean,
    readonly haystackChecksum: number,
  ) {}

  get bytes(): number {
    return this.haystackBytes + this.bodyBytes
  }

  body(): string {
    const body = this.source.read(this.bodyOffset, this.bodyBytes).toString("utf8")
    if (recallTextKey(this.description ?? "", body) !== this.textKey) throw this.source.changed("a body does not match")
    return body
  }

  haystack(): string {
    return this.source.readHaystack(this).toString("utf8")
  }
}

/** The key of the text a note's BM25 terms are made from. */
export function recallTextKey(description: string, body: string | Buffer): string {
  return createHash("sha1").update(`${description}\n`).update(body).digest("hex")
}

export class RecallTextSegment implements StoredTextSource {
  readonly texts = new Map<string, SegmentText>()
  /**
   * Set by the first read the file could not answer: `changed` when it answered with other bytes than were written,
   * `unreadable` when the system refused, which says nothing about the file.
   */
  damage: "changed" | "unreadable" | undefined
  /** The haystacks whose checksum held since the file was last seen replaced or modified. */
  private readonly verified = new Set<SegmentText>()

  private constructor(
    readonly path: string,
    /** Tells this file from another one under the same name. */
    public identity: string,
  ) {}

  /** The segment, or only the file's identity when it is not a complete segment written with this fingerprint. */
  static async open(
    path: string,
    fingerprint: string,
  ): Promise<{ readonly identity: string; readonly segment?: RecallTextSegment }> {
    const handle = await open(path, "r")
    try {
      const info = await handle.stat()
      // Not every system refuses to open or read a directory, and one passed off as an incomplete segment goes unreported.
      if (!info.isFile()) throw new Error(`recall text segment ${path}: not a regular file`)
      const identity = fileIdentity(info)
      const index = await readIndex(handle)
      if (index === undefined || index.fingerprint !== fingerprint) return { identity }
      const segment = new RecallTextSegment(path, identity)
      for (const [
        oid,
        description,
        textKey,
        haystackAt,
        haystackBytes,
        bodyAt,
        bodyBytes,
        singleByte,
        checksum,
      ] of index.rows) {
        segment.texts.set(
          oid,
          new SegmentText(
            segment,
            oid,
            description ?? undefined,
            textKey,
            haystackAt,
            haystackBytes,
            bodyAt,
            bodyBytes,
            singleByte === 1,
            checksum,
          ),
        )
      }
      return { identity, segment }
    } finally {
      await handle.close()
    }
  }

  get isLost(): boolean {
    return this.damage !== undefined
  }

  changed(reason: string): RecallTextLostError {
    this.damage = "changed"
    return new RecallTextLostError(`recall text segment ${this.path}: ${reason}`)
  }

  private unreadable(cause: unknown): RecallTextLostError {
    this.damage ??= "unreadable"
    return new RecallTextLostError(`recall text segment ${this.path}: cannot be read`, { cause })
  }

  // The file is opened per read, not held open: a held handle keeps Windows from removing the repository, and the
  // name guarantees that a file opened again was written with the same content.
  private withFile<T>(use: (fd: number) => T): T {
    let fd: number
    try {
      fd = openSync(this.path, "r")
    } catch (error) {
      throw this.unreadable(error)
    }
    try {
      this.follow(fileIdentity(this.attempt(() => fstatSync(fd))))
      return use(fd)
    } finally {
      closeSync(fd)
    }
  }

  private follow(identity: string): void {
    if (identity === this.identity) return
    this.identity = identity
    this.verified.clear()
  }

  private attempt<T>(call: () => T): T {
    try {
      return call()
    } catch (error) {
      throw this.unreadable(error)
    }
  }

  private fill(fd: number, target: Buffer, position: number): void {
    let done = 0
    while (done < target.length) {
      const at = done
      const count = this.attempt(() => readSync(fd, target, at, target.length - at, position + at))
      if (count === 0) throw this.changed("it ends early")
      done += count
    }
  }

  read(position: number, length: number): Buffer {
    const target = Buffer.allocUnsafe(length)
    if (length > 0) this.withFile((fd) => this.fill(fd, target, position))
    return target
  }

  readHaystack(text: SegmentText): Buffer {
    const haystack = this.read(text.haystackOffset, text.haystackBytes)
    this.verify(text, haystack)
    return haystack
  }

  /** Each text is checked once per file: checking all of them on every search would cost as much as the search. */
  private verify(text: SegmentText, haystack: Buffer): void {
    if (this.verified.has(text)) return
    if (crc32(haystack) !== text.haystackChecksum) throw this.changed("a normalized text does not match")
    this.verified.add(text)
  }

  /**
   * The records of `texts` as the writer takes them, to carry live notes into a new segment. A write can carry most of a
   * memory, so it reads without blocking the process and opens the file once.
   */
  async *inputs(texts: readonly SegmentText[]): AsyncGenerator<SegmentInput> {
    const refuse = (error: unknown): never => {
      throw this.unreadable(error)
    }
    const handle = await open(this.path, "r").catch(refuse)
    try {
      const info = await handle.stat().catch(refuse)
      this.follow(fileIdentity(info))
      const reader = (): ((position: number, length: number) => Promise<Buffer>) => {
        let start = 0
        let ahead: Buffer = Buffer.alloc(0)
        return async (position, length) => {
          if (position < start || position + length > start + ahead.length) {
            const wanted = Math.max(length, Math.min(READ_AHEAD_BYTES, info.size - position))
            const bytes = await readRange(handle, position, wanted).catch(refuse)
            if (bytes === undefined) throw this.changed("it ends early")
            start = position
            ahead = bytes
          }
          // The writer holds many texts at a time, and a view of a small one would hold everything read with it.
          return length === ahead.length
            ? ahead
            : Buffer.from(ahead.subarray(position - start, position - start + length))
        }
      }
      const readHaystack = reader()
      const readBody = reader()
      for (const text of texts) {
        const { oid, description, textKey, singleByte } = text
        const haystack = await readHaystack(text.haystackOffset, text.haystackBytes)
        const body = await readBody(text.bodyOffset, text.bodyBytes)
        // Checked, so that a damaged text is never carried on as a good one.
        this.verify(text, haystack)
        if (description !== undefined && recallTextKey(description, body) !== textKey)
          throw this.changed("a body does not match")
        yield { oid, description, textKey, singleByte, body, haystack }
      }
    } finally {
      await handle.close()
    }
  }

  /** Visits must not start another scan: they share one read buffer. */
  scan(texts: readonly SegmentText[], visit: (text: SegmentText, indexOf: (needle: string) => number) => void): void {
    const needles = new Map<string, Buffer>()
    const ordered = [...texts].sort((left, right) => left.haystackOffset - right.haystackOffset)
    this.withFile((fd) => {
      for (let first = 0; first < ordered.length;) {
        const start = ordered[first]?.haystackOffset ?? 0
        let next = first
        let end = start
        for (let text = ordered[next]; text !== undefined; text = ordered[next]) {
          const textEnd = text.haystackOffset + text.haystackBytes
          if (next > first && textEnd - start > CHUNK_BYTES) break
          end = textEnd
          next += 1
        }
        const window = scanBuffer(end - start)
        this.fill(fd, window, start)
        for (const text of ordered.slice(first, next)) {
          if (text.haystackBytes === 0) continue
          const at = text.haystackOffset - start
          const haystack = window.subarray(at, at + text.haystackBytes)
          this.verify(text, haystack)
          visit(text, (needle) => indexInUtf8(haystack, text.singleByte, needle, needles))
        }
        first = next
      }
    })
  }
}

// UTF-8 finds exactly what UTF-16 finds for well-formed text, so a haystack is searched as bytes and only the offset
// of a hit is converted back.
function indexInUtf8(haystack: Buffer, singleByte: boolean, needle: string, needles: Map<string, Buffer>): number {
  // A lone surrogate has no UTF-8 form: encoded, it would match a replacement character instead.
  if (!needle.isWellFormed()) return haystack.toString("utf8").indexOf(needle)
  let bytes = needles.get(needle)
  if (bytes === undefined) {
    bytes = Buffer.from(needle, "utf8")
    needles.set(needle, bytes)
  }
  const index = haystack.indexOf(bytes)
  return index <= 0 || singleByte ? index : utf16Length(haystack, index)
}

/** UTF-16 units of the first `end` bytes, without decoding them: a decoded prefix per hit was most of a search's garbage. */
function utf16Length(utf8: Buffer, end: number): number {
  let units = 0
  for (let at = 0; at < end; at += 1) {
    const byte = utf8[at] ?? 0
    if ((byte & 0xc0) !== 0x80) units += byte >= 0xf0 ? 2 : 1
  }
  return units
}

let scanScratch: Buffer | undefined

/** One buffer for every scan: a fresh one per search and tool call would be garbage the size of the corpus. */
function scanBuffer(length: number): Buffer {
  if (length > CHUNK_BYTES) return Buffer.allocUnsafeSlow(length)
  scanScratch ??= Buffer.allocUnsafeSlow(CHUNK_BYTES)
  return scanScratch.subarray(0, length)
}

/** Two files under one name have different identities; so do a file and the same file after a write to it. */
export function fileIdentity(info: { readonly ino: number; readonly size: number; readonly mtimeMs: number }): string {
  return `${info.ino}:${info.size}:${info.mtimeMs}`
}

async function readIndex(handle: FileHandle): Promise<SegmentIndex | undefined> {
  const { size } = await handle.stat()
  if (size < HEADER_BYTES + FOOTER_BYTES) return undefined
  const header = await readRange(handle, 0, HEADER_BYTES)
  const footer = await readRange(handle, size - FOOTER_BYTES, FOOTER_BYTES)
  if (header?.readUInt32LE(0) !== MAGIC || header.readUInt32LE(4) !== FORMAT_VERSION || footer === undefined)
    return undefined
  const offset = footer.readDoubleLE(0)
  const length = footer.readDoubleLE(8)
  if (offset < HEADER_BYTES || offset + length + FOOTER_BYTES !== size) return undefined
  const bytes = await readRange(handle, offset, length)
  if (bytes === undefined || !createHash("sha1").update(bytes).digest().equals(footer.subarray(16, 36)))
    return undefined
  // The digest vouches that these are the bytes SegmentWriter wrote, so their shape is known.
  return JSON.parse(bytes.toString("utf8")) as SegmentIndex
}

async function readRange(handle: FileHandle, position: number, length: number): Promise<Buffer | undefined> {
  const target = Buffer.allocUnsafe(length)
  for (let done = 0; done < length;) {
    const at = done
    const { bytesRead } = await retryOnEintr(() => handle.read(target, at, length - at, position + at))
    if (bytesRead === 0) return undefined
    done += bytesRead
  }
  return target
}

/** Writes one segment without ever holding more than a chunk of its text. */
export class SegmentWriter {
  private readonly rows: IndexRow[] = []
  private pending: SegmentInput[] = []
  private pendingBytes = 0
  private offset = 0

  private constructor(
    private readonly dir: string,
    private readonly fingerprint: string,
    private readonly temp: string,
    private readonly handle: FileHandle,
  ) {}

  static async create(dir: string, fingerprint: string): Promise<SegmentWriter> {
    const temp = join(dir, `${process.pid}.${randomUUID()}.tmp`)
    const writer = new SegmentWriter(dir, fingerprint, temp, await open(temp, "wx"))
    const header = Buffer.alloc(HEADER_BYTES)
    header.writeUInt32LE(MAGIC, 0)
    header.writeUInt32LE(FORMAT_VERSION, 4)
    await writer.append(header)
    return writer
  }

  async add(input: SegmentInput): Promise<void> {
    this.pending.push(input)
    this.pendingBytes += input.body.length + input.haystack.length
    if (this.pendingBytes >= CHUNK_BYTES) await this.flush()
  }

  /** Publishes the segment and returns its path. */
  async finish(): Promise<string> {
    await this.flush()
    const index = Buffer.from(JSON.stringify({ fingerprint: this.fingerprint, rows: this.rows } satisfies SegmentIndex))
    const digest = createHash("sha1").update(index).digest()
    const footer = Buffer.alloc(FOOTER_BYTES)
    footer.writeDoubleLE(this.offset, 0)
    footer.writeDoubleLE(index.length, 8)
    digest.copy(footer, 16)
    await this.append(index)
    await this.append(footer)
    // A rename can reach the disk before the bytes it publishes; after a power loss that is a file of zeros.
    await this.handle.sync()
    await this.handle.close()
    const path = join(this.dir, `${digest.toString("hex")}${SEGMENT_SUFFIX}`)
    await rename(this.temp, path)
    return path
  }

  async abort(): Promise<void> {
    await this.handle.close().catch(() => undefined)
    await rm(this.temp, { force: true })
  }

  private async flush(): Promise<void> {
    if (this.pending.length === 0) return
    let haystackAt = this.offset
    let bodyAt = this.offset + this.pending.reduce((sum, input) => sum + input.haystack.length, 0)
    for (const { oid, description, textKey, haystack, body, singleByte } of this.pending) {
      this.rows.push([
        oid,
        description ?? null,
        textKey,
        haystackAt,
        haystack.length,
        bodyAt,
        body.length,
        singleByte ? 1 : 0,
        crc32(haystack),
      ])
      haystackAt += haystack.length
      bodyAt += body.length
    }
    const chunk = Buffer.concat([
      ...this.pending.map((input) => input.haystack),
      ...this.pending.map((input) => input.body),
    ])
    this.pending = []
    this.pendingBytes = 0
    await this.append(chunk)
  }

  private async append(bytes: Buffer): Promise<void> {
    for (let done = 0; done < bytes.length;) {
      done += (await this.handle.write(bytes, done, bytes.length - done)).bytesWritten
    }
    this.offset += bytes.length
  }
}
