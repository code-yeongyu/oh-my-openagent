import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { cleanupLinkFixtures, commitAll, git, linkFixture, put, read } from "./completion-links.test-support"
import { createReflectionWorktree } from "./worktree"
import { integrateValidatedReflection } from "./worktree-integration"

afterEach(cleanupLinkFixtures)

async function legacy(separate: boolean, kind = "dream", marked = true) {
  let tree = await linkFixture({ "rule.md": "original\n", "other.md": "independent\n" })
  const repo = tree.parent
  const root = repo.dir
  const worktrees = dirname(tree.dir)
  if (separate) {
    await git(root, "init", "-q", "--separate-git-dir", join(dirname(root), "git data"))
    await git(root, "worktree", "repair", tree.dir)
    tree = { ...tree, commonConfigPath: await git(root, "rev-parse", "--path-format=absolute", "--git-path", "config") }
  }
  const runId = "run-1"
  const run = join(dirname(worktrees), "reflection", "runs", runId)
  await mkdir(run, { recursive: true })
  await put(tree.dir, "rule.md", "changed\n")
  await put(tree.dir, "added.md", "addition\n")
  await commitAll(tree.dir, "legacy edit")
  const tipSha = await git(tree.dir, "rev-parse", "HEAD")
  await writeFile(join(run, "ledger.json"), JSON.stringify({ kind, runId, validatedTipSha: tipSha }))
  await git(
    root,
    "merge",
    "--no-ff",
    "--no-commit",
    tipSha,
    "-m",
    "merge(reflection): fixture",
    "-m",
    "Omo-Run: " + runId,
  )
  const path = (name: string) => git(root, "rev-parse", "--path-format=absolute", "--git-path", name)
  const marker = await path("omo-stranded-reflection-merge.json")
  const mergeHead = await path("MERGE_HEAD")
  if (marked) await writeFile(marker, JSON.stringify({ head: tree.baseSha, tipSha, runId }))
  const integrate = async (id: string) => {
    const next = id === runId ? tree : await createReflectionWorktree(repo, id, worktrees)
    if (id !== runId) {
      await put(next.dir, id + ".md", id)
      await commitAll(next.dir, id)
    }
    return integrateValidatedReflection(next, {
      mode: "auto",
      runId: id,
      summary: id,
      withWriterLock: (op) => op(),
      validated: { tipSha: await git(next.dir, "rev-parse", "HEAD"), changedPaths: [id + ".md"] },
    })
  }
  return { root, marker, mergeHead, integrate, tipSha, index: await path("index") }
}

for (const separate of [false, true]) {
  test.each(["reflection", "commit", "abort", "undo", "undo without MERGE_HEAD", "commit without MERGE_HEAD"])(
    "#given a legacy %s (separate " +
      separate +
      ") #when two more reflections run #then clear only the settled marker and merge both",
    async (action) => {
      // given
      const { root, marker, mergeHead, integrate, tipSha } = await legacy(
        separate,
        action === "reflection" ? "reflection" : "dream",
      )
      // An older version stops the merge before it puts the index back, so the marker can be all that is left.
      if (action.endsWith("without MERGE_HEAD")) await git(root, "merge", "--quit")
      if (action.startsWith("commit")) await commitAll(root, "manual resolution")
      if (action.startsWith("undo")) await git(root, "reset", "--merge")
      if (action === "abort") await git(root, "merge", "--abort")
      // when
      for (const id of ["next", "later"]) {
        const result = await integrate(id)
        // then
        expect(result.outcome).toBe("merged")
        expect(existsSync(marker)).toBe(false)
        expect(existsSync(mergeHead)).toBe(false)
        expect(await read(root, id + ".md")).toBe(id)
      }
      expect(await read(root, "rule.md")).toBe(/^(abort|undo)/.test(action) ? "original\n" : "changed\n")
      expect((await git(root, "rev-list", "HEAD")).split("\n").includes(tipSha)).toBe(
        action === "reflection" || action === "commit",
      )
    },
  )

  test.each(["staged", "file", "hidden", "aborted", "markerless"])(
    "#given %s residue beside other edits (separate " +
      separate +
      ") #when retrying #then preserve the index and all files",
    async (state) => {
      // given
      const { root, marker, mergeHead, index, integrate } = await legacy(separate, "dream", state !== "markerless")
      if (state === "staged") await git(root, "merge", "--quit")
      if (state === "aborted" || state === "file" || state === "hidden") await git(root, "merge", "--abort")
      if (state === "hidden") {
        await git(root, "update-index", "--assume-unchanged", "rule.md")
        await put(root, "rule.md", "changed\n")
      }
      if (state === "file") await put(root, "added.md", "addition\n")
      await put(root, "other.md", "staged\n")
      await git(root, "add", "other.md")
      await put(root, "other.md", "unsaved\n")
      await put(root, "new.md", "private\n")
      const files = [
        index,
        marker,
        mergeHead,
        ...["other.md", "new.md", "rule.md", "added.md"].map((p) => join(root, p)),
      ]
      const snapshot = () => Promise.all(files.map((file) => (existsSync(file) ? readFile(file) : undefined)))
      const before = await snapshot()
      // when
      const result = await integrate(state === "markerless" ? "run-1" : "next")
      // then
      expect(result.outcome).toBe("parent_dirty")
      if (state === "aborted") before[1] = undefined
      else expect(result.detail).toContain(root)
      expect(await snapshot()).toEqual(before)
    },
  )
}
