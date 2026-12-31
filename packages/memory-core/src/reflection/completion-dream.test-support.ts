import { expect } from "bun:test"
import { createNodeGitExec } from "../git"
import { parseCatFileBatch } from "../git/repo-tree"
import { commitAll, git, linkFixture, note as describedNote, put, read } from "./completion-links.test-support"
import { validateCompletion } from "./completion-validation"

export const note = (body: string): string => describedNote("Test note", `${body}\n`)
export const records = (name: string, count: number): string[] =>
  Array.from({ length: count }, (_, index) => `Keep ${name} record number ${index}.`)

type Edits = Readonly<Record<string, string | null>>

export async function applyEdits(dir: string, edits: Edits, message = "chore(dream): tidy the notes"): Promise<void> {
  const removed = Object.keys(edits).filter((path) => edits[path] === null)
  if (removed.length > 0) await git(dir, "rm", "-q", "--", ...removed)
  for (const [path, text] of Object.entries(edits)) if (text !== null) await put(dir, path, text)
  await commitAll(dir, message)
}

/** How often each line stands in the notes at `revision`, by the test's own reading: every non-empty body line. */
async function linesAt(dir: string, revision: string): Promise<Map<string, number>> {
  const ids = (await git(dir, "ls-tree", "-r", revision))
    .split("\n")
    .filter(Boolean)
    .map((record) => record.split(/[ \t]/)[2] ?? "")
  const counts = new Map<string, number>()
  if (ids.length === 0) return counts
  // Every note in one git process: one process for each costs a test of 36 notes seconds on Windows.
  const batch = await createNodeGitExec().run(["cat-file", "--batch"], {
    cwd: dir,
    timeoutMs: 30_000,
    stdin: `${ids.join("\n")}\n`,
  })
  if (batch.code !== 0) throw new Error(batch.stderr)
  const texts = parseCatFileBatch(batch.stdoutBytes ?? Buffer.from(batch.stdout))
  for (const id of ids) {
    const text = texts.get(id)?.trim()
    if (text === undefined) throw new Error(`Cannot read ${id}`)
    for (const line of text.replace(/^---\n[\s\S]*?\n---\n/, "").split("\n")) {
      if (line.trim()) counts.set(line.trim(), (counts.get(line.trim()) ?? 0) + 1)
    }
  }
  return counts
}

/** Runs one dream through the completion check; a note it put back is byte for byte the old one. */
export async function screen(before: Readonly<Record<string, string>>, ...commits: readonly Edits[]) {
  const tree = await linkFixture(before)
  for (const edits of commits) await applyEdits(tree.dir, edits)
  const result = await validateCompletion(tree, tree.baseSha, tree.exec, { kind: "dream" })
  if (result.status !== "valid" && result.status !== "no_changes") throw new Error(JSON.stringify(result))
  for (const { path } of result.dropped ?? []) {
    if (path in before) expect(await read(tree.dir, path)).toBe(before[path] ?? "")
    else expect(await git(tree.dir, "ls-tree", result.tipSha, "--", path)).toBe("")
  }
  return {
    tree,
    result,
    putBack: (result.dropped ?? []).map((entry) => entry.path).sort(),
    changed: [...result.changedPaths].sort(),
  }
}

/** `screen`, and what the check promises: no line stands less often in the notes than before, read as written. */
export async function dream(before: Readonly<Record<string, string>>, ...commits: readonly Edits[]) {
  const screened = await screen(before, ...commits)
  const { dir, baseSha } = screened.tree
  const after = await linesAt(dir, screened.result.tipSha)
  const fewer = [...(await linesAt(dir, baseSha))].filter(([line, count]) => (after.get(line) ?? 0) < count)
  expect(fewer.map(([line]) => line)).toEqual([])
  return screened
}
