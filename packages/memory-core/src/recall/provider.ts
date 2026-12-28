// Recall corpus provider: reads committed memory files from HEAD, excluding only the
// repo-root reserved `system/` tree.
//
// Compile-from-committed invariant: every read goes through the committed tree of
// the HEAD revision captured up front; the working tree is never consulted, so
// uncommitted edits and untracked files can never leak into a recall corpus.
//
// Process budget: a load is one `ls-tree` plus at most one `cat-file --batch`, never one git
// process per file. A memory repo with thousands of files moves HEAD on every memory write, and
// reading it one `git show` per file from every live session was a machine-wide git storm.

import type { CompiledBlockStoreModule } from "../compile/cache"
import { InFlightReads } from "../compile/in-flight-reads"
import { realpathSync } from "../fs/resilient"
import type { GitMemoryRepo } from "../git"
import { parseMemoryFile } from "../memfs"
import { recallDocumentTerms } from "./bm25"
import { encodeRecallDocument, onRecallDocumentsEncoded, recallTermAccess, recallTermFigures } from "./bm25-index"
import type { RecallTermIndex, RecallTermPersistence } from "./bm25-persist"
import { headSignature } from "./head-signature"
import { RecallNote } from "./note"
import type { LoadedBlob, LoadedBlobs, NoteTexts } from "./note-load"
import { LARGE_CORPUS_MIN_DOCUMENTS } from "./strategy"

export interface RecallDocument {
  readonly path: string
  readonly description: string
  /** May be read from disk on each access (note.ts); read it once per use. */
  readonly body: string
  /** SHA-1 of the text the BM25 terms are made from, when it is known without reading the body. */
  readonly textKey?: string | undefined
}

export interface RecallCorpus {
  readonly revision: string | null
  readonly documents: readonly RecallDocument[]
}

const RESERVED_SYSTEM_TREE = "system/"
const MEMORY_FILE_EXTENSION = ".md"

function isRecallCandidatePath(path: string): boolean {
  if (!path.endsWith(MEMORY_FILE_EXTENSION)) return false
  // The exclusion is the reserved ROOT tree only: `reference/system/deploy.md` is ordinary user
  // memory, so matching the segment anywhere would silently hide recallable files.
  return !path.startsWith(RESERVED_SYSTEM_TREE)
}

export async function loadRecallCorpus(repo: GitMemoryRepo): Promise<RecallCorpus> {
  const revision = await repo.head()
  if (revision === null) return { revision: null, documents: [] }
  return (await loadCorpusAtRevision(repo, revision, new Map())).corpus
}

/**
 * Reads only the blobs `previous` does not already hold for the same path and oid, so a HEAD move
 * costs one `ls-tree` plus one `cat-file --batch` over the changed files. Reused documents keep
 * their object identity; blob ids are content addresses, so a reused document is byte-identical.
 */
async function loadCorpusAtRevision(
  repo: GitMemoryRepo,
  revision: string,
  previous: LoadedBlobs,
  texts?: NoteTexts,
): Promise<{ readonly corpus: RecallCorpus; readonly loaded: LoadedBlobs }> {
  const entries = (await repo.lsTreeBlobs(revision)).filter((entry) => isRecallCandidatePath(entry.path))
  if (texts !== undefined) return corpusOf(revision, await texts.load(repo, entries, previous))
  const blobs = await repo.readBlobs(
    entries.filter((entry) => previous.get(entry.path)?.oid !== entry.oid).map((entry) => entry.oid),
  )
  const loaded = new Map<string, LoadedBlob>()
  for (const { path, oid } of entries) {
    const reused = previous.get(path)
    const document = reused?.oid === oid ? reused.document : parseRecallDocument(path, requireBlob(blobs, oid, path))
    loaded.set(path, { oid, document })
  }
  return corpusOf(revision, loaded)
}

function corpusOf(
  revision: string,
  loaded: LoadedBlobs,
): { readonly corpus: RecallCorpus; readonly loaded: LoadedBlobs } {
  const documents = [...loaded.values()].flatMap(({ document }) => (document === undefined ? [] : [document]))
  documents.sort((left, right) => left.path.localeCompare(right.path))
  return { corpus: { revision, documents }, loaded }
}

function requireBlob(blobs: ReadonlyMap<string, string>, oid: string, path: string): string {
  const content = blobs.get(oid)
  if (content === undefined) throw new Error(`git cat-file did not return blob ${oid} for ${path}`)
  return content
}

function parseRecallDocument(path: string, content: string): RecallDocument | undefined {
  try {
    const parsed = parseMemoryFile(content)
    return { path, description: parsed.frontmatter.description, body: parsed.body }
  } catch {
    // Fail-closed: files without valid frontmatter are silently skipped.
    return undefined
  }
}

interface RecallCorpusCacheEntry {
  readonly revision: string | null
  readonly pending: Promise<RecallCorpus>
}

interface HeadProbe {
  readonly dir: string
  readonly signature: string
}

export interface RecallCorpusCacheOptions {
  /** HEAD resolution seam; the default spawns `git rev-parse` through the repo. Injected in tests. */
  readonly head?: (repo: GitMemoryRepo) => Promise<string | null>
  /**
   * Share one corpus per memory repository with every other shared cache in this process. A
   * multi-session host builds one cache per session, and a private cache per session parsed and
   * indexed the same repository once per live session. The shared state lives while any shared
   * cache that loaded the repository is alive.
   */
  readonly shared?: boolean
  /** Note text kept in the heap before it moves to disk; the default suits production, tests lower it. */
  readonly maxHeapTextUnits?: number
  /** How long a load waits for another session that is writing the same notes to disk; tests shorten it. */
  readonly textFillWaitMs?: number
  /** Told when the persisted recall terms cannot be read or saved; recall itself is unaffected. */
  readonly onTermStoreError?: (error: unknown) => void
  /**
   * Loads the persisted-terms store (`@oh-my-opencode/memory-core/recall-store`) on the first corpus load, so
   * its codec stays out of a host's startup bundle. Without it every new process tokenizes the corpus.
   */
  readonly termStore?: () => Promise<RecallTermStoreModule>
}

/** The recall-store sidecar: the persisted recall terms, the note texts and the persisted compiled memory blocks. */
export interface RecallTermStoreModule extends CompiledBlockStoreModule {
  readonly RecallTermPersistence: typeof RecallTermPersistence
  readonly NoteTexts: typeof NoteTexts
}

/** The live index a persisted store reads and seeds. */
export const recallTermIndex: RecallTermIndex = {
  onEncoded: onRecallDocumentsEncoded,
  access: recallTermAccess,
  terms: recallDocumentTerms,
  encode: (document) => void encodeRecallDocument(document, recallDocumentTerms),
}

const sharedCaches = new Map<string, WeakRef<RecallCorpusCache>>()
const releaseSharedCache = new FinalizationRegistry<{ readonly dir: string; readonly ref: WeakRef<RecallCorpusCache> }>(
  ({ dir, ref }) => {
    if (sharedCaches.get(dir) === ref) sharedCaches.delete(dir)
  },
)

// One repository reached through a symlink, `/tmp` vs `/private/tmp`, or a trailing slash is still one
// corpus; keying by the spelled path gave each spelling its own copy and silently lost the sharing.
function sharedKey(dir: string): string {
  try {
    return realpathSync(dir)
  } catch {
    return dir
  }
}

function acquireSharedCache(dir: string, options: RecallCorpusCacheOptions): RecallCorpusCache {
  const live = sharedCaches.get(dir)?.deref()
  if (live !== undefined) return live
  const cache = new RecallCorpusCache({ ...options, shared: false })
  const ref = new WeakRef(cache)
  sharedCaches.set(dir, ref)
  releaseSharedCache.register(cache, { dir, ref })
  return cache
}

// Every cache in the process, read only when a memory report is taken (oh-my-openagent#9442).
const liveCaches = new Set<WeakRef<RecallCorpusCache>>()
const releaseLiveCache = new FinalizationRegistry<WeakRef<RecallCorpusCache>>((ref) => {
  liveCaches.delete(ref)
})

/** The recall layer's figures in the on-demand memory report. */
export interface RecallMemoryFigures {
  /** Caches holding a parsed corpus; a shared corpus counts once however many sessions hold it. */
  readonly corpusCaches: number
  readonly documents: number
  /** UTF-16 size of every held document's path and description, and of the note text that is in the heap. */
  readonly documentTextBytes: number
  /** Term id and count arrays the BM25 index keeps for those documents. */
  readonly termArrayBytes: number
  /** Terms in the process-wide BM25 dictionary. */
  readonly vocabularyTerms: number
}

/**
 * The recall layer's figures in the on-demand memory report. Without `of`, every live cache in the
 * process counts (the memory report's process-wide view). With `of`, only those caches - and the
 * shared per-repository caches they keep alive - count, so an owner reading its own figures is
 * unaffected by unrelated caches being created or collected around it (#12539).
 */
export function recallMemoryFigures(of?: ReadonlySet<RecallCorpusCache>): RecallMemoryFigures {
  const scope = of === undefined ? undefined : withHeldCaches(of)
  const documents = new Set<RecallDocument>()
  let corpusCaches = 0
  for (const ref of liveCaches) {
    const cache = ref.deref()
    if (cache === undefined) continue
    if (scope !== undefined && !scope.has(cache)) continue
    const held = cache.heldDocuments()
    if (held === undefined) continue
    corpusCaches += 1
    for (const document of held) documents.add(document)
  }
  let documentTextBytes = 0
  for (const document of documents) {
    const text = document instanceof RecallNote ? document.heldUnits : document.body.length
    documentTextBytes += 2 * (document.path.length + document.description.length + text)
  }
  return { corpusCaches, documents: documents.size, documentTextBytes, ...recallTermFigures(documents) }
}

/** A caller's own caches plus the shared per-repository caches they keep alive. */
function withHeldCaches(of: ReadonlySet<RecallCorpusCache>): ReadonlySet<RecallCorpusCache> {
  const all = new Set(of)
  for (const cache of of) for (const held of cache.heldCaches()) all.add(held)
  return all
}

/**
 * Caches the corpus keyed by HEAD sha; a moved HEAD invalidates the entry. Recall collection runs on
 * every prompt and every tool call, and resolving HEAD spawned `git rev-parse` each time (#8335), so
 * the sha is re-resolved only when the git ref files backing it changed. A moved HEAD re-reads only
 * the blobs that changed since the last successful load of the same repository.
 */
export class RecallCorpusCache {
  private entry: RecallCorpusCacheEntry | undefined
  private probe: HeadProbe | undefined
  private blobs: { readonly dir: string; readonly loaded: LoadedBlobs } | undefined
  private terms: RecallTermPersistence | undefined
  private texts: NoteTexts | undefined
  /** The load that replaces a corpus whose text was lost; it is not replaced again while it runs. */
  private recovery: RecallCorpusCacheEntry | undefined
  private lastLoad: Promise<RecallCorpus> | undefined
  /** Every repository's persisted terms this cache attached, so `settled()` covers a save started before a switch. */
  private readonly attached = new Set<RecallTermPersistence>()
  private readonly resolveHead: (repo: GitMemoryRepo) => Promise<string | null>
  private readonly options: RecallCorpusCacheOptions
  /** Shared mode only: the process-wide caches this instance keeps alive, one per repository. */
  private readonly held = new Map<string, RecallCorpusCache>()
  private readonly reads = new InFlightReads()

  constructor(options: RecallCorpusCacheOptions = {}) {
    this.options = options
    this.resolveHead = options.head ?? ((repo) => repo.head())
    const ref = new WeakRef<RecallCorpusCache>(this)
    liveCaches.add(ref)
    releaseLiveCache.register(this, ref)
  }

  /** The parsed documents this cache holds itself, `undefined` before its first load (memory report only). */
  heldDocuments(): Iterable<RecallDocument> | undefined {
    if (this.blobs === undefined) return undefined
    return [...this.blobs.loaded.values()].flatMap((blob) => (blob.document === undefined ? [] : [blob.document]))
  }

  /** The shared per-repository caches this cache keeps alive (memory-report scoping only). */
  heldCaches(): Iterable<RecallCorpusCache> {
    return this.held.values()
  }

  load(repo: GitMemoryRepo): Promise<RecallCorpus> {
    if (this.options.shared === true) return this.sharedFor(repo.dir).load(repo)
    return this.reads.track(() => this.loadOwn(repo))
  }

  /** The corpus with every note's terms made, so that ranking it does not tokenize it in one blocking step. */
  async loadForRanking(repo: GitMemoryRepo): Promise<RecallCorpus> {
    if (this.options.shared === true) return await this.sharedFor(repo.dir).loadForRanking(repo)
    const corpus = await this.load(repo)
    // Not a tracked read: it holds no file or process open between slices, and a shutdown must not wait for it.
    // A smaller memory ranks by substring unless it is CJK, and tokenizing that few notes is not worth a store.
    if (this.terms?.dir === repo.dir && corpus.documents.length >= LARGE_CORPUS_MIN_DOCUMENTS)
      await this.terms.prepare(corpus.documents)
    return corpus
  }

  private async loadOwn(repo: GitMemoryRepo): Promise<RecallCorpus> {
    const signature = await headSignature(repo.dir)
    const isDamaged = this.texts?.isDamaged === true
    if (isDamaged && this.entry !== this.recovery) {
      this.entry = undefined
      this.probe = undefined
    }
    if (
      this.entry !== undefined &&
      signature !== undefined &&
      this.probe?.dir === repo.dir &&
      this.probe.signature === signature
    ) {
      return this.entry.pending
    }

    const revision = await this.resolveHead(repo)
    const probe = signature === undefined ? undefined : { dir: repo.dir, signature }
    if (this.entry?.revision === revision) {
      this.probe = probe
      return this.entry.pending
    }

    const pending =
      revision === null
        ? Promise.resolve<RecallCorpus>({ revision: null, documents: [] })
        : this.loadAfterPrevious(repo, revision, this.lastLoad)
    const entry: RecallCorpusCacheEntry = { revision, pending }
    this.entry = entry
    this.probe = probe
    this.lastLoad = pending
    if (isDamaged) this.recovery = entry
    try {
      return await pending
    } catch (error) {
      if (this.entry === entry) {
        this.entry = undefined
        this.probe = undefined
      }
      throw error
    } finally {
      if (this.recovery === entry) this.recovery = undefined
    }
  }

  /**
   * Settles once no corpus load (its HEAD read and git reads included) or persisted-terms save started by this cache,
   * or a shared cache it holds, is running. A session shutdown waits on this before the identity directory may be
   * removed (#11135).
   */
  async settled(): Promise<void> {
    await this.reads.settled()
    await Promise.all([
      ...[...this.attached].map((terms) => terms.settled()),
      ...[...this.held.values()].map((cache) => cache.settled()),
    ])
  }

  clear(): void {
    this.held.clear()
    this.entry = undefined
    this.probe = undefined
    this.blobs = undefined
    this.texts = undefined
  }

  private sharedFor(dir: string): RecallCorpusCache {
    const key = sharedKey(dir)
    let cache = this.held.get(key)
    if (cache === undefined) {
      cache = acquireSharedCache(key, this.options)
      this.held.set(key, cache)
    }
    return cache
  }

  /**
   * Loads run one after another. A HEAD that moved during the first load of a large memory started a second load beside
   * it, which knew none of the notes the first one was reading and held the whole corpus once more (#17746).
   */
  private async loadAfterPrevious(
    repo: GitMemoryRepo,
    revision: string,
    previous: Promise<RecallCorpus> | undefined,
  ): Promise<RecallCorpus> {
    // Its own caller sees that load fail; this one only waits for it to end.
    await previous?.catch(() => undefined)
    return await this.loadRevision(repo, revision)
  }

  private async loadRevision(repo: GitMemoryRepo, revision: string): Promise<RecallCorpus> {
    const previous = this.blobs?.dir === repo.dir ? this.blobs.loaded : new Map<string, LoadedBlob>()
    if (this.texts?.dir !== repo.dir) this.texts = await this.textsFor(repo.dir)
    const { corpus, loaded } = await loadCorpusAtRevision(repo, revision, previous, this.texts)
    this.blobs = { dir: repo.dir, loaded }
    if (this.terms?.dir !== repo.dir) this.terms = await this.persistenceFor(repo.dir)
    await this.terms?.attach(corpus.documents)
    return corpus
  }

  private async textsFor(dir: string): Promise<NoteTexts | undefined> {
    if (this.options.termStore === undefined) return undefined
    const onError = this.options.onTermStoreError ?? (() => undefined)
    try {
      const store = await this.options.termStore()
      return await store.NoteTexts.open({
        dir,
        onError,
        maxHeapUnits: this.options.maxHeapTextUnits,
        fillWaitMs: this.options.textFillWaitMs,
        Note: RecallNote,
      })
    } catch (error) {
      onError(error)
      return undefined
    }
  }

  private async persistenceFor(dir: string): Promise<RecallTermPersistence | undefined> {
    if (this.options.termStore === undefined) return undefined
    const onError = this.options.onTermStoreError ?? (() => undefined)
    try {
      const store = await this.options.termStore()
      const persistence = new store.RecallTermPersistence(dir, onError, recallTermIndex)
      this.attached.add(persistence)
      return persistence
    } catch (error) {
      onError(error)
      return undefined
    }
  }
}
