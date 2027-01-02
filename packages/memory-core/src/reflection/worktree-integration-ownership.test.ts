import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { readFile, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { cleanupLinkFixtures, git, read } from "./completion-links.test-support"
import { legacyFixtures, writeLedger } from "./worktree-integration-heal.test-support"

afterEach(cleanupLinkFixtures)
const legacy = legacyFixtures()

for (const separate of [false, true]) {
  test.each(["marked", "markerless", "publication", "cleanup"])(
    `#given a second merge head at %s (separate ${separate}) #when recovering #then leave both heads alone`,
    async (stage) => {
      // given
      const marked = stage !== "markerless"
      const { root, tree, marker, mergeHead, index, integrate, tipSha } = await legacy(separate, "reflection", marked)
      const extra = await git(root, "commit-tree", "HEAD^{tree}", "-p", tree.baseSha, "-m", "another branch")
      const heads = tipSha + "\n" + extra + "\n"
      if (stage === "marked" || stage === "markerless") {
        await git(root, "merge", "--abort")
        await git(root, "merge", "--no-ff", "--no-commit", tipSha, extra)
        expect(await readFile(mergeHead, "utf8")).toBe(heads)
      }
      const files = [join(dirname(mergeHead), "MERGE_MSG"), index, ...(marked ? [marker] : [])]
      const snapshot = () => Promise.all(files.map((file) => readFile(file)))
      const before = await snapshot()
      // when
      const result = await integrate(marked ? "later" : "run-1", {
        run: async (args, options) => {
          const answer = await tree.exec.run(args, options)
          if (
            (stage === "publication" && args.includes("--raw")) ||
            (stage === "cleanup" && args.includes("update-ref"))
          )
            await writeFile(mergeHead, heads)
          return answer
        },
      })
      // then
      expect(result.outcome).toBe("parent_dirty")
      expect(await readFile(mergeHead, "utf8")).toBe(heads)
      expect(await snapshot()).toEqual(before)
      if (stage !== "cleanup") expect(await git(root, "rev-parse", "HEAD")).toBe(tree.baseSha)
    },
  )

  test.each(["dream", "missing", "wrong tip"])(
    `#given a pending marker with a %s ledger (separate ${separate}) #when another run merges #then discard only the marker`,
    async (proof) => {
      // given
      const { root, tree, ledger, marker, tipSha, integrate } = await legacy(separate)
      await git(root, "merge", "--abort")
      if (proof === "missing") await rm(ledger)
      if (proof === "wrong tip") await writeLedger(tree, "run-1", "reflection", tree.baseSha)
      await writeFile(marker, JSON.stringify({ head: tree.baseSha, tipSha, runId: "run-1", pending: true }))
      // when
      const result = await integrate("later")
      // then
      expect(result.outcome).toBe("merged")
      expect(existsSync(marker)).toBe(false)
      expect(await git(root, "rev-parse", "HEAD^1")).toBe(tree.baseSha)
      expect(await read(root, "rule.md")).toBe("original\n")
      expect(existsSync(join(root, "system/draft.md"))).toBe(false)
      expect(await read(root, "later.md")).toBe("later")
    },
  )
}
