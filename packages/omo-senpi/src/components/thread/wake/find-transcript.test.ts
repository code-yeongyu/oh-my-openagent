import { afterEach, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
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
/** Folders nobody touched lately: the state a real miss is judged in. */
const settle = (...folders: string[]) => {
  for (const folder of folders) utimesSync(folder, hourAgo, hourAgo)
}
const header = (id: string) =>
  `${JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-12-31T00:00:00.000Z", cwd: "/w" })}\n`
const moving = (move: (seen: number) => void): TranscriptFiles => {
  let seen = 0
  return {
    ...transcriptFiles,
    header: (path) => {
      move(++seen)
      return transcriptFiles.header(path)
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
        .map((folder) => ({ ...folder, names: folder.names.filter((name) => name !== "s.jsonl") })),
    header: (path) => {
      const to = at === a ? b : a
      renameSync(join(at, "s.jsonl"), join(to, "s.jsonl"))
      at = to
      return transcriptFiles.header(path)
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
  settle(a, b, root)
  expect(findTranscript(root, ID)).toEqual({ kind: "gone" })
  expect(findTranscript(join(root, "never"), ID)).toEqual({ kind: "gone" })
})

test("#given a folder that changed a moment ago #then its mark proves nothing yet", () => {
  const { root, a, b } = sessions()
  settle(b, root)
  utimesSync(a, new Date(), new Date())
  expect(findTranscript(root, ID)).toEqual({ kind: "unreadable" })
})

test.each(["folder", "broken file"])("#given a %s named for the session #then it is not called absent", (kind) => {
  const { root, a, b } = sessions()
  const path = join(a, `t_${ID}.jsonl`)
  if (kind === "folder") mkdirSync(path)
  else writeFileSync(path, "x\n")
  settle(a, b, root)
  expect(findTranscript(root, ID)).toEqual({ kind: "unreadable" })
})
