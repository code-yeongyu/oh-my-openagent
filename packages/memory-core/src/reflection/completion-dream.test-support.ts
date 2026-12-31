import { expect } from "bun:test"
import { renderMemoryFile } from "../memfs/frontmatter"
import { commitAll, git, linkFixture, put, read } from "./completion-links.test-support"
import { validateCompletion } from "./completion-validation"
import { integrateValidatedReflection } from "./worktree-integration"

export const note = (body: string) => renderMemoryFile({ description: "Project note" }, body + "\n")

export async function land(
  before: Record<string, string>,
  edits: Record<string, string | null> | ((dir: string) => Promise<void>),
  concurrent?: Record<string, string>,
) {
  const tree = await linkFixture(before)
  const parent = tree.parent.dir
  if (typeof edits === "function") await edits(tree.dir)
  else {
    for (const [path, text] of Object.entries(edits)) {
      if (text === null) await git(tree.dir, "rm", "-q", "--", path)
      else await put(tree.dir, path, text)
    }
  }
  const independent = "notes/independent.md"
  await put(tree.dir, independent, note("A separate update."))
  await commitAll(tree.dir, "consolidate notes")
  if (concurrent) {
    for (const [path, text] of Object.entries(concurrent)) await put(parent, path, text)
    await commitAll(parent, "record a newer observation")
  }
  const validated = await validateCompletion(tree, tree.baseSha, tree.exec, { kind: "dream" })
  if (validated.status !== "valid") throw new Error(JSON.stringify(validated))
  const result = await integrateValidatedReflection(tree, {
    mode: "auto",
    runId: "run-1",
    summary: "consolidate notes",
    validated,
    withWriterLock: (operation) => operation(),
  })
  if (concurrent) {
    expect(result).toEqual({ outcome: "no_changes", reason: "outdated_dream" })
    expect(await git(parent, "ls-files", "--", independent)).toBe("")
  } else {
    expect(result.outcome).toBe("merged")
    expect(await read(parent, independent)).toBe(note("A separate update."))
  }
  return {
    text: (path: string) => read(parent, path),
    dropped: (validated.dropped ?? []).map(({ path }) => path).sort(),
  }
}
