import { expect } from "bun:test"
import { commitAll, git, linkFixture, note as describedNote, put, read } from "./completion-links.test-support"
import { validateCompletion } from "./completion-validation"

export const note = (body: string): string => describedNote("Test note", `${body}\n`)
export const records = (name: string, count: number): string[] =>
  Array.from({ length: count }, (_, index) => `Keep ${name} record number ${index}.`)

type Edits = Readonly<Record<string, string | null>>

export async function applyEdits(dir: string, edits: Edits, message = "chore(dream): tidy the notes"): Promise<void> {
  for (const [path, text] of Object.entries(edits)) {
    if (text === null) await git(dir, "rm", "-q", "--", path)
    else await put(dir, path, text)
  }
  await commitAll(dir, message)
}

/** The sentences of the notes at `revision`, by the test's own reading: every non-empty body line, as written. */
async function sentencesAt(dir: string, revision: string): Promise<Set<string>> {
  const paths = (await git(dir, "ls-tree", "-r", "--name-only", revision)).split("\n").filter(Boolean)
  const sentences = new Set<string>()
  for (const path of paths) {
    const text = await git(dir, "cat-file", "blob", `${revision}:${path}`)
    for (const line of text.replace(/^---\n[\s\S]*?\n---\n/, "").split("\n"))
      if (line.trim()) sentences.add(line.trim())
  }
  return sentences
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

/** `screen`, and what the check promises: no sentence of the old notes is gone, read as written. */
export async function dream(before: Readonly<Record<string, string>>, ...commits: readonly Edits[]) {
  const screened = await screen(before, ...commits)
  const { dir, baseSha } = screened.tree
  const after = await sentencesAt(dir, screened.result.tipSha)
  expect([...(await sentencesAt(dir, baseSha))].filter((sentence) => !after.has(sentence))).toEqual([])
  return screened
}
