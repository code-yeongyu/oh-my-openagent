import { afterEach, beforeAll, describe, expect, setSystemTime, test } from "bun:test"
import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { publicationNotice } from "../git/git-dir"
import { cleanupLinkFixtures, git, read } from "./completion-links.test-support"
import { a, b, first, second, lockFixtures } from "./worktree-publication-lock.test-support"

afterEach(cleanupLinkFixtures)
const setupLock = lockFixtures()
beforeAll(async () => {
  await setupLock(false, "move")
  await cleanupLinkFixtures()
})

for (const stopped of [true, false]) {
  for (const path of [a, b]) {
    test(`#given a move #when an append creates ${path} ${stopped ? "after a stop" : "between replacements"} #then the original survives the next commit`, async () => {
      const { root, run, recover, lock, marker, disk } = await setupLock(false, "move")
      const mine = "My last sentence.\n"
      let saved = false
      function append() {
        expect(existsSync(lock)).toBe(true)
        appendFileSync(join(root, path), mine)
        saved = true
      }
      const result = run({
        afterPublicationWrite() {
          if (saved || existsSync(join(root, path))) return
          if (stopped) throw Error("stopped")
          append()
        },
      })
      if (stopped) {
        await expect(result).rejects.toThrow("stopped")
        append()
        await recover()
        await recover()
      } else expect((await result).outcome).toBe("merged")
      expect(saved).toBe(true)
      expect(existsSync(lock) || existsSync(marker)).toBe(false)
      expect(disk(path)).toBe(mine)
      const copies = readdirSync(join(root, "reference/kept"))
      expect(copies).toHaveLength(1)
      const copy = "reference/kept/" + copies[0]
      expect(publicationNotice(root)).toContain(path)
      expect(publicationNotice(root)).toContain(copy)
      const original = path === a ? first : second
      expect(await read(root, copy)).toBe(original)
      expect(await git(root, "show", "HEAD:" + copy)).toBe(original.trim())
      expect(await git(root, "diff", "--cached", "--name-only")).toBe("")
      if (stopped) await git(root, "commit", "-qam", "Mine")
      else {
        await git(root, "add", "--", path)
        await git(root, "commit", "-qm", "Mine")
      }
      expect(await git(root, "diff", "--numstat", "HEAD^", "HEAD")).toBe("1\t0\t" + path)
      expect(await git(root, "show", "HEAD:" + copy)).toBe(original.trim())
    })
  }
}

const lastWrite = 20
for (let at = 1; at <= lastWrite + 5; at++) {
  describe(`#given an append into the vacant destination #when stopped at write ${at}`, () => {
    let fixture: Awaited<ReturnType<typeof setupLock>>
    beforeAll(async () => {
      fixture = await setupLock(false, "move")
      const { root, run } = fixture
      let interrupted = false
      let writes = 0,
        saved = false
      const result = run({
        afterPublicationWrite() {
          if (!saved && !existsSync(join(root, b))) {
            appendFileSync(join(root, b), "Mine.\n")
            saved = true
          }
          if (saved && ++writes === at) throw Error("stop")
        },
      })
      try {
        await result
      } catch (error) {
        expect((error as Error).message).toBe("stop")
        interrupted = true
      }
      expect(saved).toBe(true)
      expect(interrupted).toBe(at <= lastWrite)
      if (!interrupted) expect(writes).toBe(lastWrite)
    })
    test("#then reopening tomorrow records the copy once", async () => {
      const { root, lock, marker, recover, disk } = fixture
      setSystemTime(new Date(Date.now() + 86400000))
      try {
        await recover()
        await recover()
      } finally {
        setSystemTime()
      }
      expect(existsSync(lock) || existsSync(marker)).toBe(false)
      expect(disk(b)).toBe("Mine.\n")
      const copies = readdirSync(join(root, "reference/kept"))
      expect(copies).toHaveLength(1)
      const copy = "reference/kept/" + copies[0]
      expect(readFileSync(join(root, copy), "utf8")).toBe(second)
      expect(await git(root, "show", "HEAD:" + copy)).toBe(second.trim())
      expect(await git(root, "diff", "--cached", "--name-only")).toBe("")
    })
  })
}
