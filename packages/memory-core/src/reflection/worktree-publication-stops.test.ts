import { afterEach, expect, spyOn, test } from "bun:test"
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as fs from "../fs/resilient"
import { publicationNotice } from "../git/git-dir"
import { sweepStrandedGitLockFiles } from "../git/repo-lock-sweep"
import { inspectStrandedGitLock, unlockStrandedGitLock } from "../git/repo-lock-unlock"
import { cleanupLinkFixtures, git } from "./completion-links.test-support"
import { a, b, first, lockFixtures } from "./worktree-publication-lock.test-support"

afterEach(cleanupLinkFixtures)
const setupLock = lockFixtures()
const nobody = { findHolders: async () => [], findRepoUsers: async () => [] }

for (const failing of ["mkdir", "rename"] as const) {
  test(`#given a new note in place #when ${failing} fails once while the old one is filed #then the save lands whole`, async () => {
    // given
    const { root, run, lock, marker, disk } = await setupLock(false, "move")
    let failed = false
    const original: (...args: unknown[]) => Promise<unknown> = (failing === "mkdir" ? fs.mkdir : fs.rename) as never
    const spy = spyOn(fs, failing).mockImplementation((async (...args: unknown[]) => {
      const target = String(args[failing === "mkdir" ? 0 : 1])
      if (!failed && target.includes(".1" + join("/", "reference"))) {
        failed = true
        throw Object.assign(new Error("full"), { code: "ENOSPC" })
      }
      return original(...args)
    }) as never)
    try {
      // when
      const result = await run()
      // then
      expect(failed).toBe(true)
      expect(await git(root, "rev-parse", "HEAD")).toBe(result.integrationSha ?? "")
      expect(await git(root, "log", "-1", "--format=%s")).not.toContain("Keep notes")
    } finally {
      spy.mockRestore()
    }
    expect(await git(root, "status", "--porcelain")).toBe("")
    expect(disk(a)).not.toContain("Moving line.")
    expect(disk(b)).toContain("Moving line.")
    expect(existsSync(lock) || existsSync(marker)).toBe(false)
  })
}

for (const links of [true, false])
  test(
    "#given links=" +
      links +
      " and a stop with a note in flight #when recovery stops right after returning it #then the next start finishes the save",
    async () => {
      // given
      const { root, tree, run, disk, lock, marker, recover } = await setupLock(false, "move")
      const { resumePublication } = await import("./worktree-publication")
      const spy = links
        ? undefined
        : spyOn(fs, "link").mockRejectedValue(Object.assign(Error("EPERM"), { code: "EPERM" }))
      try {
        const stopWhen = (reached: () => boolean) => () => {
          if (reached()) throw new Error("stop")
        }
        await expect(run({ afterPublicationWrite: stopWhen(() => !existsSync(join(root, a))) })).rejects.toThrow("stop")
        const again = { ...tree, afterPublicationWrite: stopWhen(() => existsSync(join(root, a))) }
        await expect(resumePublication(again)).rejects.toThrow("stop")
        expect(disk(a)).toBe(first)
        // when
        await recover()
        // then
        expect(await git(root, "status", "--porcelain")).toBe("")
        expect(disk(a)).not.toContain("Moving line.")
        expect(disk(b)).toContain("Moving line.")
        expect(existsSync(lock) || existsSync(marker)).toBe(false)
      } finally {
        spy?.mockRestore()
      }
    },
  )

test("#given a save that stopped before its lock #when another program left index.lock #then unlock frees it and the save closes", async () => {
  // given
  const { root, run, lock, marker, recover, disk } = await setupLock(false, "move")
  await expect(
    run({
      afterPublicationWrite() {
        if (existsSync(marker)) throw new Error("stop")
      },
    }),
  ).rejects.toThrow("stop")
  writeFileSync(lock, "")
  await recover()
  expect(existsSync(marker)).toBe(true)
  expect(publicationNotice(root)).toContain("/memory unlock " + lock)
  // when
  const found = await inspectStrandedGitLock(root, lock, nobody)
  if (found.kind !== "found") throw new Error(found.kind)
  expect(found.verdict).toBe("confirm")
  expect((await unlockStrandedGitLock(root, found, nobody)).kind).toBe("removed")
  await recover()
  // then
  expect(existsSync(lock) || existsSync(marker)).toBe(false)
  expect(disk(a)).toBe(first)
  expect(await git(root, "status", "--porcelain")).toBe("")
})

test("#given a stop while a person's edit is kept #when a dead git left HEAD.lock #then recovery names it and finishes once it is gone", async () => {
  // given
  const { root, run, marker, recover, disk } = await setupLock(false, "move")
  let saved = false
  await expect(
    run({
      afterPublicationWrite() {
        if (!saved && !existsSync(join(root, a))) {
          appendFileSync(join(root, a), "Mine.\n")
          saved = true
        }
        if (saved && readFileSync(marker, "utf8").includes('"child"')) throw new Error("stop")
      },
    }),
  ).rejects.toThrow("stop")
  const lock = join(root, ".git", "HEAD.lock")
  writeFileSync(lock, "")
  await expect(recover()).rejects.toThrow("/memory unlock " + lock)
  expect(publicationNotice(root)).toContain("/memory unlock " + lock)
  // when
  const found = await inspectStrandedGitLock(root, lock, nobody)
  if (found.kind !== "found") throw new Error(found.kind)
  expect((await unlockStrandedGitLock(root, found, nobody)).kind).toBe("removed")
  await recover()
  // then
  expect(existsSync(marker)).toBe(false)
  expect(disk(a)).toBe("Mine.\n")
  expect(await git(root, "diff", "--cached", "--name-only")).toBe("")
})

test("#given a save that stopped with its own lock #when unlock and the sweep look at it #then both leave it to recovery", async () => {
  // given
  const { root, run, lock, recover } = await setupLock(false, "move")
  await expect(
    run({
      afterPublicationWrite() {
        if (existsSync(lock)) throw new Error("stop")
      },
    }),
  ).rejects.toThrow("stop")
  // when
  const found = await inspectStrandedGitLock(root, lock, nobody)
  const swept = await sweepStrandedGitLockFiles(root, 0, nobody)
  // then
  expect(found.kind === "found" && found.verdict).toBe("refuse")
  expect(swept).toEqual({ removed: [], kept: [{ path: lock, reason: "repo-in-use" }] })
  expect(publicationNotice(root)).not.toContain("/memory unlock")
  await recover()
  expect(existsSync(lock)).toBe(false)
})
