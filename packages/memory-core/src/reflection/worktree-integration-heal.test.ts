import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { cp, readFile, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { cleanupLinkFixtures, commitAll, git, put, read } from "./completion-links.test-support"
import { legacy } from "./worktree-integration-heal.test-support"

afterEach(cleanupLinkFixtures)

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
  test.each([true, false])(
    "#given a dream mislabeled as reflection (marked %s, separate " +
      separate +
      ") #when integrating #then reject the inconsistent ledger",
    async (marked) => {
      // given
      const { root, ledger, integrate, marker, mergeHead, index } = await legacy(separate, "dream", marked)
      const original = JSON.parse(await readFile(ledger, "utf8"))
      await writeFile(ledger, JSON.stringify({ ...original, kind: "reflection" }))
      const before = await git(root, "rev-parse", "HEAD")
      const snapshot = () => Promise.all([index, mergeHead, ...(marked ? [marker] : [])].map((file) => readFile(file)))
      const held = await snapshot()
      // when
      const result = await integrate(marked ? "later" : "run-1")
      // then
      expect(result.outcome).toBe("parent_dirty")
      expect(await git(root, "rev-parse", "HEAD")).toBe(before)
      expect(await snapshot()).toEqual(held)
    },
  )

  test.each(["truncated", "pruned"])(
    "#given a %s legacy marker (separate " +
      separate +
      ") #when the last leftover disappears #then release only the clean checkout",
    async (state) => {
      // given
      const { root, marker, tree, index, tipSha, integrate } = await legacy(separate)
      await git(root, "reset", "--merge")
      if (state === "truncated") await writeFile(marker, '{"head":')
      else {
        await git(root, "worktree", "remove", tree.dir)
        await git(root, "branch", "-D", tree.branch)
        await git(root, "reflog", "expire", "--expire=now", "--all")
        await git(root, "gc", "--prune=now")
        await expect(git(root, "cat-file", "-t", tipSha)).rejects.toThrow()
      }
      const snapshot = () => Promise.all([index, marker, join(root, "rule.md")].map((file) => readFile(file)))
      // when
      for (const state of ["index", "file", "hidden", "untracked"]) {
        const path = state === "untracked" ? "new.md" : "rule.md"
        if (state === "hidden") await git(root, "update-index", "--assume-unchanged", path)
        await put(root, path, "unresolved\n")
        if (state === "index") {
          await git(root, "add", path)
          await put(root, path, "original\n")
        }
        const before = await snapshot()
        const held = await integrate(state)
        // then
        expect(held.outcome).toBe("parent_dirty")
        expect(await snapshot()).toEqual(before)
        if (state === "untracked") {
          expect(await read(root, path)).toBe("unresolved\n")
          await rm(join(root, path))
        } else {
          if (state === "hidden") await git(root, "update-index", "--no-assume-unchanged", path)
          await git(root, "restore", "--staged", "--worktree", "--", path)
        }
      }
      expect((await integrate("clean")).outcome).toBe("merged")
      expect(existsSync(marker)).toBe(false)
    },
  )

  test("#given a failed ancestry check (separate " + separate + ") #when retrying #then leave the marker", async () => {
    // given
    const { root, tree, marker, integrate } = await legacy(separate)
    await git(root, "reset", "--merge")
    const before = await readFile(marker)
    // when
    const result = await integrate("failed", {
      run: (args, options) =>
        args[0] === "merge-base"
          ? Promise.resolve({ code: 128, stdout: "", stderr: "cannot read ancestry" })
          : tree.exec.run(args, options),
    })
    // then
    expect(result.outcome).toBe("parent_dirty")
    expect(await readFile(marker)).toEqual(before)
  })

  for (const merging of [true, false])
    test.each(["undo", "keep"])(
      "#given a hand-resolved UU file (separate " +
        separate +
        ", merging " +
        merging +
        ") #when following the %s instructions #then preserve the resolution and unblock the next reflection",
      async (action) => {
        // given
        const { root, tipSha, marker, integrate } = await legacy(separate)
        await git(root, "merge", "--abort")
        await put(root, "rule.md", "parent\n")
        await commitAll(root, "independent edit")
        const head = await git(root, "rev-parse", "HEAD")
        await expect(git(root, "merge", "--no-ff", "--no-commit", tipSha)).rejects.toThrow()
        if (!merging) await git(root, "merge", "--quit")
        await writeFile(marker, JSON.stringify({ head, tipSha, runId: "run-1" }))
        const text = "resolved by hand\n"
        await put(root, "rule.md", text)
        expect(await git(root, "status", "--porcelain")).toContain("UU rule.md")
        const held = await integrate("waiting")
        expect(held.outcome).toBe("parent_dirty")
        const advice = held.detail ?? ""
        const copy = join(dirname(root), "backup")
        // when
        if (action === "undo") {
          if (/\bcopy\b/i.test(advice.split("git reset --merge")[0] ?? "")) await cp(root, copy, { recursive: true })
          await git(root, "reset", "--merge")
        } else {
          if (advice.includes("git add")) await git(root, "add", "rule.md")
          await git(root, "commit", "-qm", "keep resolution")
        }
        // then
        expect(await read(action === "undo" ? copy : root, "rule.md")).toBe(text)
        expect((await integrate("next")).outcome).toBe("merged")
        expect(await read(root, "rule.md")).toBe(action === "undo" ? "parent\n" : text)
      },
    )
}
