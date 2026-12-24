import { afterAll, afterEach, describe, expect, it, spyOn } from "bun:test"
import { realpathSync } from "node:fs"
import { cp, mkdir, mkdtemp, open, readdir, rename, rm, truncate, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { removeTree } from "../../../../test-support/remove-tree"
import * as resilient from "../fs/resilient"
import { GitMemoryRepo } from "../git"
import { acquireLock, createLockRecord, releaseLock } from "../locks"
import { RecallTermPersistence } from "./bm25-persist"
import { withRecallTermSavesExcluded } from "./bm25-persist-gate"
import { isRecallTextLost, RecallNote, retryLostRecallText } from "./note"
import { qualifyProjectDocuments } from "./project-corpus"
import {
  loadRecallCorpus,
  RecallCorpusCache,
  type RecallDocument,
  recallMemoryFigures,
  recallTermIndex,
} from "./provider"
import { selectRecallCandidates } from "./select"
import type { RecallStrategy } from "./strategy"
import { RECALL_TEXT_STORE_NAME, SEGMENT_GRACE_MS } from "./text-store"

const AUTHOR = { agentId: "recall-agent", authorName: "Recall Agent" }
const tempDirs: string[] = []
const templateDirs: string[] = []
const remove = (dirs: string[]): Promise<unknown> =>
  Promise.all(dirs.splice(0).map((dir) => removeTree(dir, { maxRetries: 10, retryDelay: 200 })))
const caches: RecallCorpusCache[] = []
afterEach(async () => {
  // A ranking starts a term save; it must not write into a directory that is being removed.
  await Promise.all(caches.splice(0).map((cache) => cache.settled()))
  await remove(tempDirs)
})
afterAll(() => remove(templateDirs))

// 24 notes, 7 of them larger, above the lowered limit of what a process keeps in its heap. The words cover what byte
// offsets and UTF-16 offsets disagree on: two-, three- and four-byte characters, and letters whose lowercase form
// has another length.
const FILLER = "steady harbour lantern — İstanbul 배포 기록 🚢 東京 plain words follow here\n"
const LARGE = FILLER.repeat(80)
const MAX_HEAP_TEXT_UNITS = 16_384

function noteContent(note: number): string {
  const lead = note % 3 === 0 ? "ordinary ascii opening " : "— 도입부 🚢 İ "
  const answer = `needle${note} rollback "blue green" 데이터베이스를 ${note % 2 === 0 ? "deploy window" : "window deploy"}`
  return `---\ndescription: note ${note} about ${note % 5 === 0 ? "deploy" : "harbours"}\n---\n${lead}${answer}\n${note < 7 ? LARGE : FILLER}`
}

let template: Promise<string> | undefined
async function createRepo(): Promise<{ readonly dir: string; readonly repo: GitMemoryRepo; readonly texts: string }> {
  template ??= (async () => {
    const dir = realpathSync.native(await mkdtemp(join(tmpdir(), "recall-text-template-")))
    templateDirs.push(dir)
    const seedFiles = Array.from({ length: 24 }, (_, note) => ({
      relativePath: `reference/n${String(note).padStart(2, "0")}.md`,
      content: noteContent(note),
    }))
    seedFiles.push({ relativePath: "reference/broken.md", content: "no frontmatter\n" })
    // Two notes of the same content are one git blob.
    for (const path of ["reference/twin-a.md", "reference/twin-b.md"])
      seedFiles.push({ relativePath: path, content: "---\ndescription: twins\n---\nmirrored paragraph twice\n" })
    await new GitMemoryRepo({ dir, agentId: "recall-agent" }).init({ seedFiles })
    return dir
  })()
  const source = await template
  const dir = realpathSync.native(await mkdtemp(join(tmpdir(), "recall-text-")))
  tempDirs.push(dir)
  await cp(source, dir, { recursive: true })
  const repo = new GitMemoryRepo({ dir, agentId: "recall-agent" })
  await repo.init()
  return { dir, repo, texts: join(dir, ".git", RECALL_TEXT_STORE_NAME) }
}

function newCache(onTermStoreError?: (error: unknown) => void, textFillWaitMs = 5_000): RecallCorpusCache {
  const cache = new RecallCorpusCache({
    termStore: () => import("./bm25-persist"),
    maxHeapTextUnits: MAX_HEAP_TEXT_UNITS,
    textFillWaitMs,
    onTermStoreError:
      onTermStoreError ??
      ((error) => {
        throw error
      }),
  })
  caches.push(cache)
  return cache
}

const QUERIES: readonly (readonly string[])[] = [
  ["needle3"],
  ["deploy rollback"],
  ['"blue green"', "needle11"],
  ["데이터베이스"],
  ["東京 배포"],
  ["i̇stanbul"],
  ["🚢"],
  ["\ud83d"],
  ["absent-word"],
  ['"mirrored paragraph"'],
]
const STRATEGIES: readonly (RecallStrategy | undefined)[] = [undefined, "bm25", "hybrid", "substring"]

const LARGE_PATHS = Array.from({ length: 7 }, (_, note) => `reference/n0${note}.md`)

// Building an excerpt costs the length of the note, so the large notes take part in two selections only.
function rankAll(documents: readonly RecallDocument[]): unknown {
  const expansions = { synonyms: ["lantern"], noteLine: "window for the database" }
  const small = STRATEGIES.flatMap((strategy) =>
    QUERIES.map((queries) =>
      selectRecallCandidates(documents, queries, {
        maxItems: 30,
        surfaced: new Set([...LARGE_PATHS, "reference/n09.md"]),
        ...(strategy === undefined ? {} : { strategy }),
        expansions,
      }),
    ),
  )
  const all = [["needle3"], ["데이터베이스 window"]].map((queries) =>
    selectRecallCandidates(documents, queries, { maxItems: 3, surfaced: new Set(), strategy: "hybrid" }),
  )
  return [...small, ...all]
}

async function segments(texts: string): Promise<string[]> {
  return (await readdir(texts).catch(() => [])).filter((name) => name.endsWith(".seg")).sort()
}

const isStored = (document: RecallDocument): boolean => document instanceof RecallNote && document.stored !== undefined

describe("recall text store", () => {
  it("#given a memory larger than the heap limit #when it is loaded and ranked #then no note text stays in the process", async () => {
    const { repo } = await createRepo()
    const cache = newCache()

    const { documents } = await cache.loadForRanking(repo)
    rankAll(documents)

    expect(documents).toHaveLength(26)
    expect(recallMemoryFigures(new Set([cache])).documentTextBytes).toBeLessThan(4_096)
  })

  it("#given stored note text #when ranked #then candidates, scores and excerpts equal the ones from text in the heap", async () => {
    const { repo } = await createRepo()
    const inHeap = (await loadRecallCorpus(repo)).documents
    const cache = newCache()
    const { documents } = await cache.load(repo)

    expect(documents.every(isStored)).toBe(true)
    expect(documents.map(({ path, description, body }) => ({ path, description, body }))).toEqual([...inHeap])
    expect(rankAll(documents)).toEqual(rankAll(inHeap))
    expect(qualifyProjectDocuments("p", documents)[3]?.body).toBe(inHeap[3]?.body)
  })

  it("#given a small memory #when it is loaded #then its text stays in the heap and nothing is written", async () => {
    const dir = realpathSync.native(await mkdtemp(join(tmpdir(), "recall-text-small-")))
    tempDirs.push(dir)
    const repo = new GitMemoryRepo({ dir, agentId: "recall-agent" })
    await repo.init({ seedFiles: [{ relativePath: "reference/a.md", content: noteContent(8) }] })

    const { documents } = await newCache().load(repo)

    expect(documents.map(isStored)).toEqual([false])
    expect(await readdir(join(dir, ".git"))).not.toContain(RECALL_TEXT_STORE_NAME)
  })

  it("#given a small memory of many notes #when it is loaded #then its text stays in the heap and nothing is written", async () => {
    const dir = realpathSync.native(await mkdtemp(join(tmpdir(), "recall-text-many-")))
    tempDirs.push(dir)
    const repo = new GitMemoryRepo({ dir, agentId: "recall-agent" })
    const seedFiles = Array.from({ length: 300 }, (_, note) => ({
      relativePath: `reference/m${note}.md`,
      content: `---\ndescription: m${note}\n---\nshort\n`,
    }))
    await repo.init({ seedFiles })

    const { documents } = await newCache().load(repo)

    expect(documents).toHaveLength(300)
    expect(documents.some(isStored)).toBe(false)
    expect(await readdir(join(dir, ".git"))).not.toContain(RECALL_TEXT_STORE_NAME)
  })

  it("#given a segment another process wrote #when a second cache loads #then it reads that file and writes none", async () => {
    const { repo, texts } = await createRepo()
    await newCache().load(repo)
    const written = await segments(texts)

    const { documents } = await newCache().load(repo)

    expect(written).toHaveLength(1)
    expect(await segments(texts)).toEqual(written)
    expect(documents.every(isStored)).toBe(true)
  })

  it("#given two caches that load at once #when both need the text #then one segment is written and both rank alike", async () => {
    const { repo, texts } = await createRepo()

    const corpora = await Promise.all([newCache().load(repo), newCache().load(repo)])

    expect(await segments(texts)).toHaveLength(1)
    expect(rankAll(corpora[1].documents)).toEqual(rankAll(corpora[0].documents))
  })

  it("#given the write lock is held #when a memory is loaded #then recall works from the heap and the next load stores it", async () => {
    const { dir, repo, texts } = await createRepo()
    await newCache().load(repo)
    await rm(join(texts, (await segments(texts))[0] ?? ""))
    const lock = join(texts, "write.lock")
    const holder = await createLockRecord("test-holder")
    await acquireLock(lock, holder)
    const cache = newCache(undefined, 0)

    const held = (await cache.load(repo)).documents
    const heldInHeap = !held.some(isStored)
    await releaseLock(lock, holder)
    await writeFile(join(dir, "reference/n20.md"), "---\ndescription: changed\n---\nchanged body\n")
    await repo.commitWrite(["reference/n20.md"], "edit", AUTHOR)
    const later = (await cache.load(repo)).documents

    expect(heldInHeap).toBe(true)
    expect(held).toHaveLength(26)
    expect(later.every(isStored)).toBe(true)
    // The same objects, because the BM25 terms are cached by identity.
    expect(later.filter((document) => held.includes(document))).toHaveLength(25)
  })

  it("#given another session is writing the notes #when a memory passes the limit in its only batch #then the load waits for that session before it keeps the text", async () => {
    const { repo, texts } = await createRepo()
    await mkdir(texts, { recursive: true })
    const lock = join(texts, "write.lock")
    const holder = await createLockRecord("test-holder")
    await acquireLock(lock, holder)
    const started = performance.now()

    const { documents } = await newCache(undefined, 1_000).load(repo)
    const waited = performance.now() - started
    await releaseLock(lock, holder)

    expect(waited).toBeGreaterThanOrEqual(1_000)
    expect(documents).toHaveLength(26)
  })

  it.each([
    ["removed", (path: string) => rm(path)],
    ["truncated", (path: string) => truncate(path, 9_000)],
    ["overwritten", (path: string) => writeFile(path, Buffer.alloc(100_000))],
  ])(
    "#given a segment that was %s under a loaded corpus #when it is read #then the read fails by name and the next load answers from git",
    async (_, damage) => {
      const { repo, texts } = await createRepo()
      const expected = rankAll((await loadRecallCorpus(repo)).documents)
      const cache = newCache()
      const { documents } = await cache.load(repo)
      await damage(join(texts, (await segments(texts))[0] ?? ""))

      let failure: unknown
      try {
        for (const document of documents) expect(document.body).not.toBe("")
      } catch (error) {
        failure = error
      }
      const reloaded = await cache.load(repo)

      expect(isRecallTextLost(failure)).toBe(true)
      expect(rankAll(reloaded.documents)).toEqual(expected)
      expect(rankAll((await newCache().load(repo)).documents)).toEqual(expected)
    },
  )

  it("#given a normalized text that was altered at the same length #when ranked #then the damage is noticed and the answer comes from git", async () => {
    const { repo, texts } = await createRepo()
    const expected = rankAll((await loadRecallCorpus(repo)).documents)
    const cache = newCache()
    await cache.load(repo)
    // The first chunk starts with the normalized texts; the index stays valid.
    const file = await open(join(texts, (await segments(texts))[0] ?? ""), "r+")
    await file.write(Buffer.alloc(3_000, 0x20), 0, 3_000, 200)
    await file.close()
    const rank = (from: RecallCorpusCache): Promise<unknown> =>
      retryLostRecallText(async () => rankAll((await from.load(repo)).documents))

    expect(await rank(newCache())).toEqual(expected)
    expect(await rank(cache)).toEqual(expected)
  })

  it("#given a file that could not be opened for a moment #when the corpus is loaded again #then the shared file is still there and used", async () => {
    const { repo, texts } = await createRepo()
    const cache = newCache()
    const { documents } = await cache.load(repo)
    const [name = ""] = await segments(texts)
    await rename(join(texts, name), join(texts, "away"))
    expect(() => documents[0]?.body).toThrow("cannot be read")
    await rename(join(texts, "away"), join(texts, name))

    const reloaded = (await cache.load(repo)).documents

    expect(await segments(texts)).toEqual([name])
    expect(reloaded.every(isStored)).toBe(true)
    expect(reloaded[0]?.body).toContain("needle0")
  })

  it("#given an entry in the store that cannot be read #when a memory is loaded #then it is reported and the notes still load", async () => {
    const { repo, texts } = await createRepo()
    await mkdir(join(texts, "unreadable.seg"), { recursive: true })
    const errors: unknown[] = []

    const { documents } = await newCache((error) => errors.push(error)).load(repo)

    expect(documents).toHaveLength(26)
    expect(documents.every(isStored)).toBe(true)
    expect(errors.length).toBeGreaterThan(0)
  })

  it("#given a damaged index #when this process writes the same notes again #then it uses the file it wrote", async () => {
    const { repo, texts } = await createRepo()
    await newCache().load(repo)
    const [name = ""] = await segments(texts)
    await truncate(join(texts, name), 9_000)

    const { documents } = await newCache().load(repo)

    expect(await segments(texts)).toEqual([name])
    expect(documents.every(isStored)).toBe(true)
  })

  it("#given files of another store version #when a write runs #then only the one unused for a week is removed", async () => {
    const { repo, texts } = await createRepo()
    await mkdir(texts, { recursive: true })
    for (const name of ["old.seg", "recent.seg"])
      await writeFile(join(texts, name), "another version of this store, longer than a header and a footer")
    const old = new Date(Date.now() - 8 * 24 * 60 * 60_000)
    await utimes(join(texts, "old.seg"), old, old)

    await newCache().load(repo)

    const left = await segments(texts)
    expect(left).toContain("recent.seg")
    expect(left).not.toContain("old.seg")
  })

  it("#given a corpus whose text was lost #when several callers load it at once #then they share one new load", async () => {
    const { repo, texts } = await createRepo()
    const cache = newCache()
    const { documents } = await cache.load(repo)
    await rm(join(texts, (await segments(texts))[0] ?? ""))
    expect(() => documents[0]?.body).toThrow("cannot be read")

    const corpora = await Promise.all([cache.load(repo), cache.load(repo), cache.load(repo)])

    expect(new Set(corpora.map((corpus) => corpus.documents)).size).toBe(1)
    expect(corpora[0]?.documents[0]?.body).toContain("needle0")
  })

  it("#given a segment most of whose notes changed #when the next one is written #then it takes over the live notes and the old file goes after the grace period", async () => {
    const { dir, repo, texts } = await createRepo()
    const cache = newCache()
    await cache.load(repo)
    const [first = ""] = await segments(texts)
    const rewrite = async (round: number): Promise<void> => {
      for (const path of LARGE_PATHS)
        await writeFile(join(dir, path), `---\ndescription: round ${round}\n---\n${path} ${LARGE}`)
      await repo.commitWrite(LARGE_PATHS, `round ${round}`, AUTHOR)
    }

    await rewrite(1)
    await cache.load(repo)
    const kept = await segments(texts)
    const old = new Date(Date.now() - SEGMENT_GRACE_MS - 60_000)
    for (const name of kept) await utimes(join(texts, name), old, new Date(old.getTime() - (name === first ? 1000 : 0)))
    await rewrite(2)
    const { documents } = await cache.load(repo)

    expect(kept).toContain(first)
    expect(await segments(texts)).not.toContain(first)
    expect(rankAll(documents)).toEqual(rankAll((await loadRecallCorpus(repo)).documents))
  })

  async function sparseSegments(rounds: number) {
    const { dir, repo, texts } = await createRepo()
    const errors: unknown[] = []
    const cache = newCache((error) => errors.push(error))
    const rewrite = async (round: number): Promise<void> => {
      for (const path of LARGE_PATHS)
        await writeFile(join(dir, path), `---\ndescription: round ${round}\n---\n${path} ${LARGE}`)
      await repo.commitWrite(LARGE_PATHS, `round ${round}`, AUTHOR)
    }
    await cache.load(repo)
    for (let round = 1; round < rounds; round += 1) {
      await rewrite(round)
      await cache.load(repo)
    }
    await rewrite(rounds)
    return { repo, texts, cache, errors }
  }

  it("#given several segments that hold the same live notes #when the next one is written #then one of them is read, and without blocking the process", async () => {
    const { repo, texts, cache, errors } = await sparseSegments(2)
    const earlier = await segments(texts)
    const blocking = spyOn(resilient, "openSync")
    const opening = spyOn(resilient, "open")
    let opened: string[] = []
    let blocked: string[] = []
    try {
      await cache.load(repo)
      const names = (calls: readonly (readonly unknown[])[]): string[] => calls.map(([path]) => basename(String(path)))
      opened = names(opening.mock.calls).filter((name) => earlier.includes(name))
      blocked = names(blocking.mock.calls).filter((name) => name.endsWith(".seg"))
    } finally {
      blocking.mockRestore()
      opening.mockRestore()
    }

    expect(earlier).toHaveLength(2)
    expect(await segments(texts)).toHaveLength(3)
    expect(blocked).toEqual([])
    expect(opened).toHaveLength(1)
    expect(errors).toEqual([])
    expect(rankAll((await newCache().load(repo)).documents)).toEqual(rankAll((await loadRecallCorpus(repo)).documents))
  })

  // Every normalized text of a chunk lies before the bodies, so a word of one note is found there first and in its body last.
  const overwrite = async (path: string, find: (bytes: Buffer) => number): Promise<void> => {
    const file = await open(path, "r+")
    await file.write(Buffer.from("altered!"), 0, 8, find(await file.readFile()))
    await file.close()
  }
  const damages: Record<string, (path: string) => Promise<void>> = {
    "that ends early": (path) => truncate(path, 9_000),
    "with an altered normalized text": (path) => overwrite(path, (bytes) => bytes.indexOf("needle10")),
    "with an altered body": (path) => overwrite(path, (bytes) => bytes.lastIndexOf("needle10")),
  }
  it.each(Object.keys(damages))(
    "#given a segment %s #when its live notes are carried over #then no partial file is left and the notes come from git",
    async (damage) => {
      const { repo, texts, cache, errors } = await sparseSegments(1)
      const [only = ""] = await segments(texts)
      await damages[damage]?.(join(texts, only))

      const { documents } = await cache.load(repo)

      expect(errors.some(isRecallTextLost)).toBe(true)
      expect((await readdir(texts)).filter((name) => name.endsWith(".tmp"))).toEqual([])
      expect(await segments(texts)).not.toContain(only)
      expect(await retryLostRecallText(async () => rankAll((await cache.load(repo)).documents))).toEqual(
        rankAll((await loadRecallCorpus(repo)).documents),
      )
      expect(documents).toHaveLength(26)
    },
  )

  it("#given a read that a signal interrupts #when live notes are carried over #then it is tried again", async () => {
    const { repo, texts, cache, errors } = await sparseSegments(1)
    const [only = ""] = await segments(texts)
    const openFile = resilient.open
    let interruptions = 0
    const opening = spyOn(resilient, "open").mockImplementation(async (...args) => {
      const handle = await openFile(...args)
      if (basename(String(args[0])) !== only) return handle
      const read = handle.read.bind(handle)
      return Object.assign(Object.create(handle), {
        stat: handle.stat.bind(handle),
        close: handle.close.bind(handle),
        read: async (...range: Parameters<typeof read>) => {
          interruptions += 1
          if (interruptions === 1) throw Object.assign(new Error("interrupted"), { code: "EINTR" })
          return read(...range)
        },
      })
    })
    try {
      await cache.load(repo)
    } finally {
      opening.mockRestore()
    }

    expect(interruptions).toBeGreaterThan(1)
    expect(errors).toEqual([])
    expect(await segments(texts)).toHaveLength(2)
  })

  it("#given HEAD moves while the first load runs #when the corpus is loaded again #then the second load reuses the notes of the first", async () => {
    const { dir, repo, texts } = await createRepo()
    const cache = newCache()

    const first = cache.load(repo)
    await writeFile(join(dir, "reference/n21.md"), "---\ndescription: moved\n---\nmoved body\n")
    await repo.commitWrite(["reference/n21.md"], "edit", AUTHOR)
    const [before, after] = await Promise.all([first, cache.load(repo)])

    expect(after.documents.filter((document) => before.documents.includes(document)).length).toBeGreaterThanOrEqual(25)
    expect(await segments(texts)).toHaveLength(1)
  })

  it("#given a repository a restore is replacing #when a memory is loaded #then no text file is written into it", async () => {
    const { dir, repo, texts } = await createRepo()

    await withRecallTermSavesExcluded(dir, async () => {
      expect((await newCache().load(repo)).documents).toHaveLength(26)
    })

    expect(await segments(texts)).toEqual([])
  })
})

describe("recall terms and note text", () => {
  it("#given prepared terms that a replaced dictionary voided #when the corpus is prepared again #then every note has terms", async () => {
    const persistence = new RecallTermPersistence(
      join(tmpdir(), "recall-text-no-repository"),
      () => undefined,
      recallTermIndex,
    )
    const documents = [{ path: "a.md", description: "", body: "prepared words stay" }]
    const rank = (body: string): unknown =>
      selectRecallCandidates([{ path: "b.md", description: "", body }], ["x"], {
        maxItems: 1,
        surfaced: new Set(),
        strategy: "bm25",
      })
    await persistence.prepare(documents)
    rank(Array.from({ length: 70_000 }, (_, word) => `w${word}`).join(" "))
    // The dictionary is replaced once the last eight builds were all far smaller than it.
    for (let build = 0; build < 9; build += 1) rank(`small ${build}`)
    expect(documents.map((document) => recallTermIndex.access.current(document))).toEqual([undefined])

    await persistence.prepare(documents)

    expect(documents.every((document) => recallTermIndex.access.current(document) !== undefined)).toBe(true)
  })

  it("#given notes that were tokenized #when only their terms are still in use #then the note text can be collected", async () => {
    // A process of its own, because the heap of a test run holds whatever ran before.
    const script = `
      const { heapStats } = await import("bun:jsc")
      const { selectRecallCandidates } = await import(${JSON.stringify(join(import.meta.dir, "select.ts"))})
      const collect = () => { for (let round = 0; round < 3; round += 1) Bun.gc(true); return heapStats().heapSize }
      const before = collect()
      for (let note = 0; note < 8; note += 1) {
        const word = "데이터베이스" + String.fromCharCode(0xac00 + note) + "를배포했다"
        const body = word + " " + "\u2014 filler text ".repeat(70_000) + word
        selectRecallCandidates([{ path: note + ".md", description: "", body }], ["filler"], { maxItems: 1, surfaced: new Set(), strategy: "bm25" })
      }
      console.log(collect() - before)
    `
    const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "inherit" })
    const grown = Number(await new Response(child.stdout).text())

    // Eight notes of about 2 MB each: a dictionary term that is still a slice of its note keeps all of it.
    expect(await child.exited).toBe(0)
    expect(grown).toBeLessThan(4 * 1024 * 1024)
  })
})
