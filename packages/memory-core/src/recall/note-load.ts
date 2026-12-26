// Loads the notes of one revision so that their text can stay out of the heap: from the text store when it holds a
// blob, from git otherwise, and into the store once the heap holds more than a small memory's worth (#17746).

import type { GitMemoryRepo } from "../git"
import { parseMemoryFile } from "../memfs"
import { ownedString, type RecallNote } from "./note"
import type { RecallDocument } from "./provider"
import { RecallTextStore, segmentInput } from "./text-store"

/** A parsed file keyed by the blob it came from; `undefined` records an unparseable blob. */
export interface LoadedBlob {
  readonly oid: string
  readonly document: RecallDocument | undefined
}

export type LoadedBlobs = ReadonlyMap<string, LoadedBlob>

export interface NoteTextsOptions {
  readonly dir: string
  readonly onError: (error: unknown) => void
  readonly maxHeapUnits?: number | undefined
  readonly fillWaitMs?: number | undefined
  /** The ranking's own class: this module ships in the lazily loaded store bundle, and a bundled copy of it would not be recognized there. */
  readonly Note: typeof RecallNote
}

/** The notes of one repository with their text in the store. */
export class NoteTexts {
  private constructor(
    private readonly store: RecallTextStore,
    private readonly options: NoteTextsOptions,
  ) {}

  /** `undefined` when the repository's git dir cannot hold a store. */
  static async open(options: NoteTextsOptions): Promise<NoteTexts | undefined> {
    const store = await RecallTextStore.open(options.dir, options.onError)
    return store === undefined ? undefined : new NoteTexts(store, options)
  }

  get dir(): string {
    return this.options.dir
  }

  /** True once a read failed: the corpus has to be loaded again. */
  get isDamaged(): boolean {
    return this.store.isDamaged
  }

  load(repo: GitMemoryRepo, entries: readonly TreeEntry[], previous: LoadedBlobs): Promise<LoadedBlobs> {
    return loadNotes(repo, entries, previous, this.store, this.options)
  }
}

type TreeEntry = { readonly path: string; readonly oid: string }

/** UTF-16 units of note text a process keeps in its heap per repository; a smaller memory never uses the disk. */
const MAX_HEAP_TEXT_UNITS = 4 * 1024 * 1024
/** Notes read from git at once while the store is filled. All at once, 160 MB of notes peaked at 3.4 GB (#17746). */
const FILL_BATCH = 256
/** How long a session waits for another one that is already writing the same corpus. */
const FILL_WAIT_MS = 20_000

/**
 * The same corpus as notes that read their text from the store. Notes the store does not hold stay in the heap until
 * they exceed `maxHeapUnits`, then move to it. A store that cannot be written leaves them in the heap.
 */
async function loadNotes(
  repo: GitMemoryRepo,
  entries: readonly TreeEntry[],
  previous: LoadedBlobs,
  store: RecallTextStore,
  { onError, maxHeapUnits = MAX_HEAP_TEXT_UNITS, fillWaitMs = FILL_WAIT_MS, Note }: NoteTextsOptions,
): Promise<LoadedBlobs> {
  const live = new Set(entries.map((entry) => entry.oid))
  const reused = (entry: TreeEntry): LoadedBlob | undefined => {
    const blob = previous.get(entry.path)
    if (blob?.oid !== entry.oid) return undefined
    const text = blob.document instanceof Note ? blob.document.stored : undefined
    return text === undefined || store.serves(text) ? blob : undefined
  }
  const missing = (): string[] => [
    ...new Set(
      entries
        .filter((entry) => reused(entry) === undefined && store.find(entry.oid) === undefined)
        .map(({ oid }) => oid),
    ),
  ]
  const write = async (fill: Parameters<RecallTextStore["write"]>[0], waitMs: number): Promise<void> => {
    try {
      await store.write(fill, { live, waitMs })
    } catch (error) {
      onError(error)
    }
  }

  await store.refresh()
  // A memory whose notes are all stored writes nothing, and only a write removes what earlier revisions left behind.
  // Without this those files stayed on the disk and in the index of every session. It never waits for the lock.
  if (await store.hasStale(live)) await write(() => Promise.resolve(), 0)
  // Read until the notes are known to be a small memory, which stays in the heap, or a large one, which never may.
  const oids = missing()
  let blobs = new Map<string, string>()
  let readUnits = 0
  let read = 0
  for (; read < oids.length && readUnits <= maxHeapUnits; read += FILL_BATCH) {
    for (const [oid, content] of await repo.readBlobs(oids.slice(read, read + FILL_BATCH))) {
      blobs.set(oid, content)
      readUnits += content.length
    }
  }
  // Also when only the last batch passed the limit: this is the write that waits for a session already writing the notes.
  if (readUnits > maxHeapUnits) {
    blobs = new Map()
    await write(async (add) => {
      const left = missing()
      for (let start = 0; start < left.length; start += FILL_BATCH) {
        for (const [oid, content] of await repo.readBlobs(left.slice(start, start + FILL_BATCH)))
          await add(segmentInput(oid, parseNote(content)))
      }
    }, fillWaitMs)
    blobs = new Map(await repo.readBlobs(missing()))
  }

  const loaded = new Map<string, LoadedBlob>()
  const inHeap = new Map<string, RecallNote>()
  for (const entry of entries) {
    const { path, oid } = entry
    // The same object for the same blob even when its text moved: its BM25 terms are cached by identity.
    const known = previous.get(path)?.oid === oid ? previous.get(path)?.document : undefined
    let document = reused(entry)?.document
    if (reused(entry) === undefined) {
      const text = store.find(oid)
      const parsed = text ?? parseNote(requireBlob(blobs, oid, path))
      if (parsed?.description !== undefined) {
        const from = text ?? (parsed.body as string)
        if (known instanceof Note) known.moveTo(from)
        // The path is a slice of the whole tree listing, which the note would keep for as long as it lives.
        document = known ?? new Note(ownedString(path), parsed.description, from)
      }
    }
    loaded.set(path, { oid, document })
    if (document instanceof Note && document.stored === undefined) inHeap.set(oid, document)
  }

  let units = 0
  for (const note of inHeap.values()) units += note.body.length
  if (units > maxHeapUnits) {
    await write(async (add) => {
      for (const [oid, note] of inHeap) if (store.find(oid) === undefined) await add(segmentInput(oid, note))
    }, 0)
  }

  // Every note leaves here with a text that can be read: the write above may have stored the ones in the heap, removed
  // a segment whose notes a newer one covers, or found a segment that another search saw fail.
  const orphans: { readonly oid: string; readonly note: RecallNote }[] = []
  for (const { oid, document } of loaded.values()) {
    if (!(document instanceof Note) || (document.stored !== undefined && store.serves(document.stored))) continue
    const text = store.find(oid)
    if (text !== undefined) document.moveTo(text)
    else if (document.stored !== undefined) orphans.push({ oid, note: document })
  }
  const reread = await repo.readBlobs(orphans.map(({ oid }) => oid))
  for (const { oid, note } of orphans) {
    const parsed = parseNote(requireBlob(reread, oid, note.path))
    if (parsed !== undefined) note.moveTo(parsed.body)
  }
  return loaded
}

function requireBlob(blobs: ReadonlyMap<string, string>, oid: string, path: string): string {
  const content = blobs.get(oid)
  if (content === undefined) throw new Error(`git cat-file did not return blob ${oid} for ${path}`)
  return content
}

function parseNote(content: string): { readonly description: string; readonly body: string } | undefined {
  try {
    const parsed = parseMemoryFile(content)
    return { description: ownedString(parsed.frontmatter.description), body: parsed.body }
  } catch {
    // Fail-closed: files without valid frontmatter are silently skipped.
    return undefined
  }
}
