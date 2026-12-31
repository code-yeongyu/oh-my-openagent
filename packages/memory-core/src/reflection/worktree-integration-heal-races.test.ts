import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { chmod, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { cleanupLinkFixtures, commitAll, git, put } from "./completion-links.test-support"
import { legacy } from "./worktree-integration-heal.test-support"

afterEach(cleanupLinkFixtures)

for (const separate of [false, true]) {
  test.each(["staged", "empty"])(
    "#given a %s foreign merge (separate " +
      separate +
      ") #when it starts during recovery #then both runs leave it untouched",
    async (state) => {
      // given
      const { root, tree, index, marker, mergeHead, integrate } = await legacy(separate)
      await git(root, "merge", "--abort")
      const head = await git(root, "rev-parse", "HEAD")
      await git(tree.dir, "reset", "--hard", head)
      await put(tree.dir, "other.md", "foreign edit")
      await commitAll(tree.dir, "foreign")
      const content = state === "empty" ? "HEAD" : tree.branch
      const tip = await git(root, "commit-tree", content + "^{tree}", "-p", head, "-m", "foreign edit")
      const snapshot = async () => ({
        head: await git(root, "rev-parse", "HEAD"),
        files: await Promise.all(
          [mergeHead, index, join(root, "rule.md"), join(root, "other.md"), join(root, "next.md")].map((file) =>
            existsSync(file) ? readFile(file) : undefined,
          ),
        ),
      })
      let before: Awaited<ReturnType<typeof snapshot>> | undefined
      // when a staged merge starts after the file checks, or an empty one just after marker removal
      const result = await integrate("next", {
        run: async (args, options) => {
          const answer = await tree.exec.run(args, options)
          if (!before && (state === "empty" ? !existsSync(marker) : args[0] === "hash-object")) {
            await git(root, "merge", "--no-ff", "--no-commit", tip)
            before = await snapshot()
          }
          return answer
        },
      })
      // then
      if (!before) throw new Error("Foreign merge did not start")
      expect(result.outcome).toBe("parent_dirty")
      expect(existsSync(marker)).toBe(state === "staged")
      expect(await snapshot()).toEqual(before)
      expect((await integrate("later")).outcome).toBe("parent_dirty")
      expect(await snapshot()).toEqual(before)
    },
  )

  test.each(["unmerged", "mode", "submodule"])(
    "#given a hidden %s change (separate " + separate + ") #when Git reports the old paths clean #then keep the marker",
    async (state) => {
      // given
      const { root, tree, marker, index, integrate } = await legacy(separate)
      await git(root, "merge", "--abort")
      if (state === "mode") {
        await git(root, "update-index", "--chmod=+x", "rule.md")
        await git(root, "commit", "-qm", "executable")
        await git(root, "update-index", "--assume-unchanged", "rule.md")
        await chmod(join(root, "rule.md"), 0o644)
      } else if (state === "submodule") {
        await git(root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", tree.dir, "module")
        await git(root, "config", "submodule.module.ignore", "all")
        await commitAll(root, "add module")
        const head = await git(root, "rev-parse", "HEAD")
        await git(tree.dir, "reset", "--hard", head)
        await git(tree.dir, "update-index", "--add", "--cacheinfo", "160000," + tree.baseSha + ",module")
        await git(tree.dir, "commit", "-qm", "change module")
        const tipSha = await git(tree.dir, "rev-parse", "HEAD")
        await writeFile(marker, JSON.stringify({ head, tipSha, runId: "run-1" }))
        await git(join(root, "module"), "checkout", "-q", tree.baseSha)
      } else {
        await put(tree.dir, "other.md", "incoming")
        await commitAll(tree.dir, "incoming")
        await put(root, "other.md", "current")
        await commitAll(root, "current")
        await expect(git(root, "merge", "--no-commit", tree.branch)).rejects.toThrow()
        await git(root, "merge", "--quit")
        await git(root, "restore", "--source=HEAD", "--staged", "--worktree", "--", "rule.md", "system/draft.md")
        expect(await git(root, "ls-files", "-u")).toContain("other.md")
      }
      const snapshot = () => Promise.all([index, marker].map((file) => readFile(file)))
      const before = await snapshot()
      // when
      const result = await integrate("next")
      // then
      expect(result.outcome).toBe("parent_dirty")
      expect(existsSync(marker)).toBe(true)
      expect(await snapshot()).toEqual(before)
    },
  )
}
