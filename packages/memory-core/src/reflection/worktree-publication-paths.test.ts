import { afterEach, expect, test } from "bun:test"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { win32 } from "node:path"
import { isIndexLockPath, listedWorktreePaths, resolveGitPath } from "../git/git-dir"
import { cleanupLinkFixtures, git } from "./completion-links.test-support"
import { b, lockFixtures } from "./worktree-publication-lock.test-support"

afterEach(cleanupLinkFixtures)
const setupLock = lockFixtures()

test("#given Git and Node spell a Windows path differently #when checking locks #then only this repository's index lock matches", () => {
  const repo = win32.resolve("C:/Users/A B/repo")
  const common = win32.join(repo, ".git")
  const lock = "C:/Users/A B/repo/.git/index.lock"
  expect(isIndexLockPath(common, lock, win32)).toBe(true)
  expect(isIndexLockPath("C:/Users/A B/repo/.git", win32.normalize(lock), win32)).toBe(true)
  expect(isIndexLockPath(common, lock.replace("index", "HEAD"), win32)).toBe(false)
  expect(isIndexLockPath(common, lock.replace("repo", "another"), win32)).toBe(false)
  expect(resolveGitPath(repo, lock, win32)).toBe(win32.join(common, "index.lock"))
  expect(resolveGitPath(repo, ".git/MERGE_HEAD\r\n", win32)).toBe(win32.join(common, "MERGE_HEAD"))
})

test("#given Git still lists a Windows worktree #when checking for leftovers #then the Node directory is still registered", () => {
  const dir = win32.resolve("C:/Users/A B/worktrees/run-1")
  const listed = listedWorktreePaths("worktree C:/Users/A B/worktrees/run-1\r\nHEAD abc\r\n", win32)
  expect(listed.has(dir)).toBe(true)
  expect(listed.has(dir + "0")).toBe(false)
})

test("#given a publication marker with backslashes #when recovery finds HEAD moved #then finish the checkout and release the lock", async () => {
  const { root, run, marker, lock, recover, disk, call } = await setupLock(false, "move")
  await expect(
    run({
      afterPublicationWrite() {
        if (!existsSync(lock)) return
        const saved = JSON.parse(readFileSync(marker, "utf8"))
        if (call("rev-parse", "HEAD").stdout.toString().trim() === saved.commit) throw new Error("stop")
      },
    }),
  ).rejects.toThrow("stop")
  const saved = JSON.parse(readFileSync(marker, "utf8"))
  saved.folder = saved.folder.replaceAll("/", "\\")
  writeFileSync(marker, JSON.stringify(saved))
  await recover()
  expect(existsSync(marker)).toBe(false)
  expect(existsSync(lock)).toBe(false)
  expect(disk(b)).toContain("Moving line.")
  expect(await git(root, "status", "--porcelain")).toBe("")
})
