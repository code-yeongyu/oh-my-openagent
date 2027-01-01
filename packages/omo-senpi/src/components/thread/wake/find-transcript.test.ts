import { afterEach, describe, expect, test } from "bun:test"
import {
  statSync,
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { findTranscript, type TranscriptFiles, transcriptFiles } from "./find-transcript"

const ID = "01a2cb2a-5250-7875-9d1a-c5e3abe98484"
const OTHER = "01a2cb2a-5250-7875-9d1a-aaaaaaaaaaaa"
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
function sessions() {
  const root = mkdtempSync(join(tmpdir(), "find-transcript-"))
  roots.push(root)
  const a = join(root, "--a--")
  const b = join(root, "--b--")
  mkdirSync(a)
  mkdirSync(b)
  return { root, a, b }
}
const hourAgo = Date.now() / 1000 - 3600
/** A folder's change mark cannot be set back, so this waits until the last change is old enough to be told from a new one. */
const settle = (...folders: string[]) => {
  const last = Math.max(...folders.map((folder) => statSync(folder).ctimeMs))
  while (Date.now() < last + 25) Bun.sleepSync(1)
}
const header = (id: string) =>
  `${JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-12-31T00:00:00.000Z", cwd: "/w" })}\n`
/** `fromLast`: the file system names the folders in any order, so a test of one order names it. */
const moving = (move: (seen: number) => void, fromLast = false): TranscriptFiles => {
  let seen = 0
  return {
    folders: (path, suffix) => {
      const folders = transcriptFiles.folders(path, suffix).toSorted((one, two) => (one.path < two.path ? -1 : 1))
      return fromLast ? folders.reverse() : folders
    },
    header: (path, id) => {
      move(++seen)
      return transcriptFiles.header(path, id)
    },
  }
}

test("#given a transcript renamed between the listing and its open #then it is found, not absent", () => {
  const { root, a, b } = sessions()
  writeFileSync(join(a, "one.jsonl"), header(ID))
  const files = moving((seen) => {
    if (seen === 1) renameSync(join(a, "one.jsonl"), join(b, "two.jsonl"))
  })
  expect(findTranscript(root, ID, files)).toMatchObject({ kind: "found", session_path: join(b, "two.jsonl") })
})

test("#given a transcript that moves ahead of every look #then the answer is unclear, not absent", () => {
  const { root, a, b } = sessions()
  writeFileSync(join(a, "one.jsonl"), header(OTHER))
  writeFileSync(join(b, "s.jsonl"), header(ID))
  settle(a, b, root)
  let at = b
  const files: TranscriptFiles = {
    ...transcriptFiles,
    folders: (directory) =>
      transcriptFiles
        .folders(directory)
        .map((folder) => ({ ...folder, names: folder.names.filter(({ name }) => name !== "s.jsonl") })),
    header: (path, id) => {
      const to = at === a ? b : a
      renameSync(join(at, "s.jsonl"), join(to, "s.jsonl"))
      at = to
      return transcriptFiles.header(path, id)
    },
  }
  expect(findTranscript(root, ID, files)).toEqual({ kind: "unreadable" })
})

test.each([
  [
    "an unreadable transcript named for another session",
    (a: string) => {
      writeFileSync(join(a, `t_${OTHER}.jsonl`), header(ID))
      chmodSync(join(a, `t_${OTHER}.jsonl`), 0)
    },
  ],
  [
    "an unfinished header under another name",
    (a: string) => writeFileSync(join(a, "renamed.jsonl"), header(ID).slice(0, 40)),
  ],
])("#given %s #then the answer is unclear, not absent", (name, place) => {
  // Windows and root read a file whatever its mode says.
  if (name.startsWith("an unreadable") && (process.platform === "win32" || process.getuid?.() === 0)) return
  const { root, a } = sessions()
  place(a)
  expect(findTranscript(root, ID)).toEqual({ kind: "unreadable" })
})

test("#given old broken files, a folder, a dangling link and other sessions #then an unknown id is still absent", () => {
  const { root, a, b } = sessions()
  writeFileSync(join(a, "crashed.jsonl"), '{"type":"session","id":')
  utimesSync(join(a, "crashed.jsonl"), hourAgo, hourAgo)
  writeFileSync(join(a, "note.jsonl"), "{}\n")
  writeFileSync(join(b, `t_${OTHER}.jsonl`), header(OTHER))
  mkdirSync(join(b, "folder.jsonl"))
  if (process.platform !== "win32") symlinkSync(join(root, "gone"), join(b, `product_${OTHER}.jsonl`))
  if (process.platform !== "win32") symlinkSync(join(b, "circle.jsonl"), join(b, "circle.jsonl"))
  if (process.platform !== "win32") symlinkSync(join(a, "note.jsonl", "lane.jsonl"), join(b, "under-a-file.jsonl"))
  settle(a, b, root)
  expect(findTranscript(root, ID)).toEqual({ kind: "gone" })
  expect(findTranscript(join(root, "never"), ID)).toEqual({ kind: "gone" })
})

test("#given a folder that changed a moment ago #then its mark proves nothing yet", () => {
  const { root, a, b } = sessions()
  settle(a, b, root)
  // Newer than any look, so a slow machine sees it as a fast one does.
  const changedNs = BigInt(Date.now() + 60_000) * 1_000_000n
  const folders = (path: string) =>
    transcriptFiles.folders(path).map((folder) => (folder.path === a ? { ...folder, changedNs } : folder))
  expect(findTranscript(root, ID)).toEqual({ kind: "gone" })
  expect(findTranscript(root, ID, { ...transcriptFiles, folders })).toEqual({ kind: "unreadable" })
})

test.each(["folder", "broken file"])("#given a %s named for the session #then it is not called absent", (kind) => {
  const { root, a, b } = sessions()
  const path = join(a, `t_${ID}.jsonl`)
  if (kind === "folder") mkdirSync(path)
  else writeFileSync(path, "x\n")
  settle(a, b, root)
  expect(findTranscript(root, ID)).toEqual({ kind: "unreadable" })
})

test.each([
  ["links to files elsewhere", "one is read first", false],
  ["links to files elsewhere", "two is read first", true],
  ["ordinary files rewritten in place", "one is read first", false],
  ["ordinary files rewritten in place", "two is read first", true],
  ["a file that is renamed", "one is read first", false],
  ["a file that is renamed", "two is read first", true],
])(
  "#given %s and %s #when the transcript moves from two to one between the reads #then it is found where it is now",
  (kind, _order, fromLast) => {
    if (kind.startsWith("links") && process.platform === "win32") return
    const { root, a, b } = sessions()
    const elsewhere = mkdtempSync(join(tmpdir(), "find-elsewhere-"))
    roots.push(elsewhere)
    const [x, y] = kind.startsWith("links")
      ? [join(elsewhere, "x"), join(elsewhere, "y")]
      : [join(a, "one.jsonl"), join(b, "two.jsonl")]
    writeFileSync(x, header(OTHER))
    writeFileSync(y, header(ID))
    if (kind.startsWith("links")) {
      symlinkSync(x, join(a, "one.jsonl"))
      symlinkSync(y, join(b, "two.jsonl"))
    }
    settle(a, b, root)
    const files = moving((seen) => {
      if (seen !== 2) return
      if (kind.startsWith("ordinary")) {
        writeFileSync(x, header(ID))
        writeFileSync(y, header(OTHER))
      } else renameSync(y, x)
    }, fromLast)
    const now = kind.startsWith("links") ? realpathSync(elsewhere) + "/x" : x
    expect(findTranscript(root, ID, files)).toMatchObject({ kind: "found", session_path: now })
  },
)

test.each([
  ["a byte order mark", (id: string) => `\uFEFF${header(id)}`],
  ["a first line over 64 KiB", (id: string) => header(id).replace('"cwd"', `"note":"${"x".repeat(70_000)}","cwd"`)],
])("#given a renamed transcript with %s #then it is found as the engine finds it", (_name, content) => {
  const { root, a, b } = sessions()
  writeFileSync(join(a, "renamed.jsonl"), content(ID))
  settle(a, b, root)
  expect(findTranscript(root, ID)).toMatchObject({ kind: "found", session_path: join(a, "renamed.jsonl") })
  expect(findTranscript(root, OTHER)).toEqual({ kind: "gone" })
})

test("#given an old file with a broken first line #then it stands in the way only of the session it names", () => {
  const { root, a, b } = sessions()
  const path = join(a, "torn.jsonl")
  writeFileSync(path, `{"torn\n${header(ID)}`)
  utimesSync(path, hourAgo, hourAgo)
  settle(a, b, root)
  expect(findTranscript(root, ID)).toEqual({ kind: "unreadable" })
  expect(findTranscript(root, OTHER)).toEqual({ kind: "gone" })
})

test("#given another session that writes all the time #then an unknown id is still absent", () => {
  const { root, a, b } = sessions()
  const busy = join(a, `t_${OTHER}.jsonl`)
  writeFileSync(busy, header(OTHER))
  settle(a, b, root)
  expect(
    findTranscript(
      root,
      ID,
      moving(() => appendFileSync(busy, "{}\n")),
    ),
  ).toEqual({ kind: "gone" })
})

test.skipIf(process.platform === "win32")(
  "#given links whose files change places and come back #when each is looked at in the other's moment #then the session is not absent",
  () => {
    const { root, a, b } = sessions()
    const elsewhere = mkdtempSync(join(tmpdir(), "find-elsewhere-"))
    roots.push(elsewhere)
    const [x, y, spare] = ["x", "y", "spare"].map((name) => join(elsewhere, name)) as [string, string, string]
    writeFileSync(x, header(OTHER))
    writeFileSync(y, header(ID))
    symlinkSync(x, join(a, "one.jsonl"))
    symlinkSync(y, join(b, "two.jsonl"))
    settle(a, b, root)
    const swap = () => {
      renameSync(x, spare)
      renameSync(y, x)
      renameSync(spare, y)
    }
    const files = {
      ...transcriptFiles,
      header: (path: string, id: string) => {
        const isSecond = path.endsWith("two.jsonl")
        if (isSecond) swap()
        const seen = transcriptFiles.header(path, id)
        if (isSecond) swap()
        return seen
      },
    }
    expect(findTranscript(root, ID, files)).toEqual({ kind: "unreadable" })
  },
)

test("#given a parked transcript in any folder of the sessions directory #then it is found, as the engine finds it", () => {
  const { root, a, b } = sessions()
  const archive = join(root, "archive")
  mkdirSync(archive)
  writeFileSync(join(archive, `t_${ID}.jsonl`), header(ID))
  if (process.platform !== "win32") symlinkSync(join(archive, `t_${ID}.jsonl`), join(root, "note.txt"))
  settle(a, b, archive, root)
  expect(findTranscript(root, ID)).toMatchObject({ kind: "found", session_path: join(archive, `t_${ID}.jsonl`) })
  expect(findTranscript(root, OTHER)).toEqual({ kind: "gone" })
})

test.skipIf(process.platform === "win32")(
  "#given links into folders that change places and come back #when each is looked at in the other's moment #then the session is not absent",
  () => {
    const { root, a, b } = sessions()
    const elsewhere = mkdtempSync(join(tmpdir(), "find-elsewhere-"))
    roots.push(elsewhere)
    const [x, y, spare] = ["x", "y", "spare"].map((name) => join(elsewhere, name)) as [string, string, string]
    for (const [folder, id, link] of [
      [x, OTHER, join(a, "one.jsonl")],
      [y, ID, join(b, "two.jsonl")],
    ] as const) {
      mkdirSync(folder)
      writeFileSync(join(folder, "lane.jsonl"), header(id))
      symlinkSync(join(folder, "lane.jsonl"), link)
    }
    settle(a, b, root, x, y)
    const swap = () => {
      renameSync(x, spare)
      renameSync(y, x)
      renameSync(spare, y)
    }
    const files = {
      ...transcriptFiles,
      header: (path: string, id: string) => {
        const isSecond = path.endsWith("two.jsonl")
        if (isSecond) swap()
        const seen = transcriptFiles.header(path, id)
        if (isSecond) swap()
        return seen
      },
    }
    expect(findTranscript(root, ID, files)).toEqual({ kind: "unreadable" })
  },
)

test.skipIf(process.platform === "win32")(
  "#given a link that goes up from a linked folder #when its file changes names and comes back between reads #then the session is not absent",
  () => {
    const { root, a, b } = sessions()
    const elsewhere = mkdtempSync(join(tmpdir(), "find-elsewhere-"))
    roots.push(elsewhere)
    const real = join(elsewhere, "real")
    mkdirSync(join(real, "sub"), { recursive: true })
    symlinkSync(join(real, "sub"), join(elsewhere, "alias"))
    // The system goes from alias to real/sub and up to real. The text alone would say elsewhere.
    symlinkSync(`${elsewhere}/alias/../one.jsonl`, join(a, "one.jsonl"))
    symlinkSync(`${elsewhere}/alias/../two.jsonl`, join(b, "two.jsonl"))
    writeFileSync(join(real, "two.jsonl"), header(ID))
    settle(a, b, root, real, elsewhere)
    const files = {
      ...transcriptFiles,
      header: (path: string, id: string) => {
        const isSecond = path.endsWith("two.jsonl")
        if (isSecond) renameSync(join(real, "two.jsonl"), join(real, "one.jsonl"))
        const seen = transcriptFiles.header(path, id)
        if (isSecond) renameSync(join(real, "one.jsonl"), join(real, "two.jsonl"))
        return seen
      },
    }
    expect(findTranscript(root, ID, files)).toEqual({ kind: "unreadable" })
  },
)

test.skipIf(process.platform === "win32")(
  "#given links into two places and a folder that is always at the other one #when each is looked at #then the session is not absent",
  () => {
    const { root, a, b } = sessions()
    const elsewhere = mkdtempSync(join(tmpdir(), "find-elsewhere-"))
    roots.push(elsewhere)
    const [x, y] = [join(elsewhere, "x"), join(elsewhere, "y")]
    mkdirSync(y)
    writeFileSync(join(y, "lane.jsonl"), header(ID))
    symlinkSync(join(x, "lane.jsonl"), join(a, "one.jsonl"))
    symlinkSync(join(y, "lane.jsonl"), join(b, "two.jsonl"))
    settle(a, b, root, elsewhere, y)
    let at = y
    const moveTo = (place: string) => {
      if (at !== place) renameSync(at, place)
      at = place
    }
    const files: TranscriptFiles = {
      folders: (path) => {
        moveTo(y)
        const withoutX = transcriptFiles.folders(path)
        moveTo(x)
        const withoutY = transcriptFiles.folders(path)
        const first = withoutX.findIndex((folder) => folder.path === a)
        return withoutX.map((folder, index) =>
          index === first || index === first + 1 ? folder : (withoutY[index] ?? folder),
        )
      },
      header: (path, id) => {
        moveTo(path.endsWith("one.jsonl") ? y : x)
        return transcriptFiles.header(path, id)
      },
    }
    expect(findTranscript(root, ID, files)).toEqual({ kind: "unreadable" })
    moveTo(y)
    expect(findTranscript(root, ID)).toMatchObject({ kind: "found" })
  },
)

const ordinary = (folder: string) => join(folder, `2026-12-31T00-00-00-000Z_${ID}.jsonl`)

test.each([false, true])(
  "#given a session under the engine's own name #when it moves between the reads, last folder first: %p #then it is one session",
  (fromLast) => {
    const { root, a, b } = sessions()
    const [from, to] = fromLast ? [b, a] : [a, b]
    writeFileSync(ordinary(from), header(ID))
    settle(a, b, root)
    let listed = 0
    const steady = moving(() => {}, fromLast)
    // It is listed in the first folder, and in the second as well, as a listing that takes a while shows it.
    const files: TranscriptFiles = {
      ...steady,
      folders: (path, suffix) => {
        const before = steady.folders(path, suffix)
        if (listed++ > 0) return before
        renameSync(ordinary(from), ordinary(to))
        const now = steady.folders(path, suffix)
        return before.map((folder, at) => (folder.path === to ? (now[at] ?? folder) : folder))
      },
    }
    expect(findTranscript(root, ID, files)).toMatchObject({ kind: "found", session_path: ordinary(to) })
  },
)

describe("two copies of one session", () => {
  const copies = () => {
    const { root, a, b } = sessions()
    for (const folder of [a, b]) writeFileSync(ordinary(folder), header(ID))
    settle(a, b, root)
    return { root, a, b }
  }
  test("#given both at rest #then the answer names both", () => {
    const { root, a, b } = copies()
    expect(findTranscript(root, ID)).toEqual({
      kind: "ambiguous",
      session_paths: expect.arrayContaining([a, b].map(ordinary)),
    })
  })

  test.each([false, true])(
    "#given one that is half written whenever it is read, last folder first: %p #then it is not hidden",
    (fromLast) => {
      const { root, b } = copies()
      const steady = moving(() => {}, fromLast)
      const files: TranscriptFiles = {
        ...steady,
        header: (path, id) => {
          if (path === ordinary(b)) writeFileSync(path, "")
          const seen = steady.header(path, id)
          writeFileSync(ordinary(b), header(ID))
          return seen
        },
      }
      expect(findTranscript(root, ID, files)).toEqual({ kind: "unreadable" })
      expect(findTranscript(root, ID)).toMatchObject({ kind: "ambiguous" })
    },
  )

  test("#given one that goes from folder to folder at each look #then it is not hidden", () => {
    const { root, a, b } = copies()
    const [here, there] = [join(a, `second_${ID}.jsonl`), join(b, `second_${ID}.jsonl`)]
    renameSync(ordinary(b), there)
    settle(a, b, root)
    const files = moving((seen) => (seen % 2 === 1 ? renameSync(there, here) : renameSync(here, there)))
    expect(findTranscript(root, ID, files)).toEqual({ kind: "unreadable" })
  })
})

test.skipIf(process.platform === "win32")(
  "#given a linked transcript that goes away after its last read #then the lookup looks again and does not throw",
  () => {
    const { root, a, b } = sessions()
    const elsewhere = mkdtempSync(join(tmpdir(), "find-elsewhere-"))
    roots.push(elsewhere)
    const lane = join(elsewhere, "lane.jsonl")
    writeFileSync(lane, header(ID))
    symlinkSync(lane, ordinary(a))
    settle(a, b, root, elsewhere)
    // A name with a fresh mark is read again after the second listing, which is the last read of a look.
    const changedNs = BigInt(Date.now() + 60_000) * 1_000_000n
    let reads = 0
    const files: TranscriptFiles = {
      folders: (path, suffix) =>
        transcriptFiles
          .folders(path, suffix)
          .map((folder) => ({ ...folder, names: folder.names.map((at) => ({ ...at, changedNs })) })),
      header: (path, id) => {
        const seen = transcriptFiles.header(path, id)
        if (++reads === 2) rmSync(lane)
        return seen
      },
    }
    expect(["unreadable", "gone"]).toContain(findTranscript(root, ID, files).kind)
    expect(reads).toBeGreaterThan(2)
  },
)
