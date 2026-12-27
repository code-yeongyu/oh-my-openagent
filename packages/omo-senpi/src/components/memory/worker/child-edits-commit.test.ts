import { afterEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createReflectionWorktree, GitMemoryRepo } from "@oh-my-opencode/memory-core"

import { commitReflectionChildEdits } from "./child-edits-commit"

const roots: string[] = []
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))))

/** What a reflection child leaves behind: one new note, not committed. */
async function commitNote(description: string) {
  const root = await mkdtemp(join(tmpdir(), "child-edits-"))
  roots.push(root)
  const repo = new GitMemoryRepo({ dir: join(root, "repo"), agentId: "agent-test" })
  await repo.init({
    seedFiles: [{ relativePath: "system/base.md", content: "---\ndescription: Base\n---\nbase\n" }],
  })
  const worktree = await createReflectionWorktree(repo, "run-1", join(root, "worktrees"))
  await writeFile(join(worktree.dir, "system", "brief.md"), `---\ndescription: ${description}\n---\nlearned\n`)
  const result = await commitReflectionChildEdits(worktree, {
    runDir: root,
    agentId: "agent-test",
    kind: "reflection",
  })
  const shown = await worktree.exec.run(["show", "HEAD:system/brief.md"], { cwd: worktree.dir, timeoutMs: 30_000 })
  return { result, committed: shown.stdout }
}

describe("a reflection child's edits (#17959)", () => {
  test("#given a description with an unquoted colon #when they are committed #then it is quoted and the run is kept", async () => {
    const { result, committed } = await commitNote("Release work (2026-12-24) - brief: step-1 objective")

    expect(result).toEqual({ status: "committed" })
    expect(committed).toBe('---\ndescription: "Release work (2026-12-24) - brief: step-1 objective"\n---\nlearned\n')
  })

  test("#given a description whose meaning is not clear #when they are committed #then it stays as the child wrote it", async () => {
    const { committed } = await commitNote('"brief": step 1')

    expect(committed).toBe('---\ndescription: "brief": step 1\n---\nlearned\n')
  })
})

test("#given a child that empties a note and an own draft #when its edits are committed #then the note has its text back and no empty file lands (#16207)", async () => {
  const root = await mkdtemp(join(tmpdir(), "child-edits-"))
  roots.push(root)
  const repo = new GitMemoryRepo({ dir: join(root, "repo"), agentId: "agent-test" })
  const base = "---\ndescription: Base\n---\nbase\n"
  await repo.init({ seedFiles: [{ relativePath: "system/[base].md", content: base }] })
  const worktree = await createReflectionWorktree(repo, "run-1", join(root, "worktrees"))
  await writeFile(join(worktree.dir, "system", "[base].md"), "")
  await writeFile(join(worktree.dir, "system", "draft.md"), "")

  const result = await commitReflectionChildEdits(worktree, { runDir: root, agentId: "agent-test", kind: "dream" })

  expect(result).toEqual({ status: "untouched" })
  expect(await readFile(join(worktree.dir, "system", "[base].md"), "utf8")).toBe(base)
  expect(existsSync(join(worktree.dir, "system", "draft.md"))).toBe(false)
})
