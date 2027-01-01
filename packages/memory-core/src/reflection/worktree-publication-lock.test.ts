import { afterEach, expect, test } from "bun:test"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { cleanupLinkFixtures, git } from "./completion-links.test-support"
import { a, b, scenarios, lockFixtures } from "./worktree-publication-lock.test-support"

afterEach(cleanupLinkFixtures)
const setupLock = lockFixtures()
for (const separate of [false, true]) {
  test.each(scenarios)(
    `#given a %s (separate ${separate}) #when Git writes during each locked step #then no competing mutation gets through`,
    async (scenario) => {
      // given
      const { root, lock, run, index, call, marker } = await setupLock(separate, scenario)
      const original = readFileSync(index)
      let steps = 0
      // when
      const result = await run({
        afterPublicationWrite() {
          if (!existsSync(lock)) return
          steps++
          const held = readFileSync(lock)
          for (const args of [
            ["add", "--", b],
            ["commit", "-qm", "other"],
            ["commit", "-qam", "other"],
            ["commit", "-qm", "other", "--", b],
            ["reset", "--mixed", "HEAD"],
            ["reset", "--hard", "HEAD"],
            ["update-index", "--chmod=+x", b],
            ["rm", "-f", b],
            ["checkout", "--", b],
          ]) {
            const result = call(...args)
            expect(result.exitCode, args.join(" ")).not.toBe(0)
            expect(readFileSync(lock).equals(held)).toBe(true)
          }
          expect(call("status", "--porcelain").exitCode).toBe(0)
          expect(call("diff", "--", b).exitCode).toBe(0)
          expect(readFileSync(index)).toEqual(
            existsSync(join(index, "..", JSON.parse(readFileSync(marker, "utf8")).prepared)) ? original : held,
          )
        },
      })
      // then
      expect(steps).toBeGreaterThan(2)
      expect(result.outcome).toBe("merged")
      expect(existsSync(lock) || existsSync(marker)).toBe(false)
      expect(await git(root, "status", "--porcelain")).toBe("")
      writeFileSync(join(root, "mine.md"), "personal\n")
      await git(root, "add", "mine.md")
      await git(root, "commit", "-qm", "personal")
      expect(await git(root, "diff", "--name-only", "HEAD^", "HEAD")).toBe("mine.md")
      expect(await git(root, "rev-parse", "HEAD^")).toBe(result.integrationSha ?? "")
      expect(await git(root, "ls-files", "--", a)).toBe(scenario === "delete" ? "" : a)
    },
  )
}

for (const separate of [false, true]) {
  test.each(["revert", "restore", "copy", "manual", "foreign"])(
    `#given an interrupted publication and a %s (separate ${separate}) #when recovering #then respect later work and independent locks`,
    async (action) => {
      // given
      const { root, run, lock, marker, index, recover, tree, call } = await setupLock(separate, "move")
      const { copyFileSync, unlinkSync, statSync } = await import("node:fs")
      const { dirname } = await import("node:path")
      let sawLock = false
      await expect(
        run({
          afterPublicationWrite() {
            if (!existsSync(marker)) return
            const { prepared, commit } = JSON.parse(readFileSync(marker, "utf8"))
            const file = join(dirname(index), prepared)
            if (action === "copy") {
              copyFileSync(file, lock)
              expect(readFileSync(lock)).toEqual(readFileSync(file))
              expect(statSync(lock).ino).not.toBe(statSync(file).ino)
              throw new Error("stop")
            }
            if (existsSync(lock)) {
              sawLock = true
              if (
                (action === "manual" || action === "foreign") &&
                call("rev-parse", "HEAD").stdout.toString().trim() === commit
              )
                throw new Error("stop")
            } else if (sawLock) throw new Error("stop")
          },
        }),
      ).rejects.toThrow("stop")
      if (action === "revert") await git(root, "revert", "-m", "1", "--no-edit", "HEAD")
      if (action === "restore") await git(root, "restore", "--staged", "--worktree", "--source=HEAD^", "--", ".")
      if (action === "manual" || action === "foreign") {
        unlinkSync(lock)
        if (action === "manual") await git(root, "commit", "-qm", "keep the old notes")
        else writeFileSync(lock, "foreign")
      }
      const snapshot = async () => [
        await git(root, "rev-parse", "HEAD"),
        readFileSync(index),
        readFileSync(join(root, a)),
        readFileSync(join(root, b)),
        existsSync(lock) ? readFileSync(lock) : null,
      ]
      const before = await snapshot()
      // when
      await recover()
      await recover()
      // then
      expect(await snapshot()).toEqual(before)
      const waiting = action === "copy" || action === "foreign"
      expect(existsSync(marker)).toBe(waiting)
      if (waiting) {
        unlinkSync(lock)
        await recover()
        expect(existsSync(marker)).toBe(false)
      }
      if (action === "manual" || action === "revert")
        expect(await git(root, "diff", "--name-only", tree.baseSha, "HEAD")).toBe("")
    },
  )
}
