import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { chmod, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { cleanupLinkFixtures, commitAll, git, put } from "./completion-links.test-support"
import { legacyFixtures } from "./worktree-integration-heal.test-support"

afterEach(cleanupLinkFixtures)
const legacy = legacyFixtures()

for (const separate of [false, true]) {
  test.each(["staged", "empty", "late empty"])(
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
      const content = state === "staged" ? tree.branch : "HEAD"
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
          const start =
            state === "late empty"
              ? args.includes("--raw")
              : state === "empty"
                ? !existsSync(marker)
                : args[0] === "hash-object"
          if (!before && start) {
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

  test.each(["merge-base", "ls-files", "config"])(
    `#given a failed %s check (separate ${separate}) #when retrying #then leave and identify the marker`,
    async (command) => {
      // given
      const { root, tree, marker, integrate } = await legacy(separate)
      await git(root, "reset", "--merge")
      const before = await readFile(marker)
      // when
      const result = await integrate("failed", {
        run: (args, options) =>
          args[0] === command && (command !== "config" || args.includes("core.fileMode"))
            ? Promise.resolve({ code: 128, stdout: "", stderr: "cannot read" })
            : tree.exec.run(args, options),
      })
      // then
      expect(result.outcome).toBe("parent_dirty")
      expect(result.detail).toContain(marker)
      expect(await readFile(marker)).toEqual(before)
    },
  )

  test.each(["false", "true", "unset"])(
    `#given core.fileMode=%s (separate ${separate}) #when a reset leaves a 100755 script without its bit #then respect the repository mode policy`,
    async (setting) => {
      // given
      const { root, tree, marker, integrate } = await legacy(separate)
      await git(root, "merge", "--abort")
      await git(root, "config", "core.fileMode", "false")
      await put(root, "script.sh", "#!/bin/sh\n")
      await git(root, "add", "--chmod=+x", "script.sh")
      await git(root, "commit", "-qm", "executable")
      const head = await git(root, "rev-parse", "HEAD")
      await git(tree.dir, "reset", "--hard", head)
      await put(tree.dir, "script.sh", "#!/bin/sh\nexit 0\n")
      await commitAll(tree.dir, "edit executable")
      const tipSha = await git(tree.dir, "rev-parse", "HEAD")
      await git(root, "merge", "--no-ff", "--no-commit", tipSha)
      await writeFile(marker, JSON.stringify({ head, tipSha, runId: "run-1" }))
      await git(root, "reset", "--merge")
      if (setting === "unset") await git(root, "config", "--unset", "core.fileMode")
      else await git(root, "config", "core.fileMode", setting)
      expect(await git(root, "ls-tree", "HEAD", "script.sh")).toStartWith("100755")
      await chmod(join(root, "script.sh"), 0o755)
      if (setting === "true" || process.platform === "win32")
        await git(root, "update-index", "--assume-unchanged", "script.sh")
      await chmod(join(root, "script.sh"), 0o644)
      // when
      if (setting !== "false" && process.platform !== "win32") {
        const held = await integrate("held")
        expect(held.outcome).toBe("parent_dirty")
        expect(held.detail).toContain(marker)
        await chmod(join(root, "script.sh"), 0o755)
        await rm(marker)
      }
      // then
      for (const id of ["next", "later"]) expect((await integrate(id)).outcome).toBe("merged")
      expect(existsSync(marker)).toBe(false)
    },
  )

  test.each(["unmerged", "submodule"])(
    "#given a hidden %s change (separate " + separate + ") #when Git reports the old paths clean #then keep the marker",
    async (state) => {
      // given
      const { root, tree, marker, index, integrate } = await legacy(separate)
      await git(root, "merge", "--abort")
      if (state === "submodule") {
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
      if (state === "submodule") {
        expect(result.detail).toContain(marker)
        await rm(marker)
        for (const id of ["first", "second"]) expect((await integrate(id)).outcome).toBe("merged")
      } else expect(result.detail).not.toContain(marker)
    },
  )
}
