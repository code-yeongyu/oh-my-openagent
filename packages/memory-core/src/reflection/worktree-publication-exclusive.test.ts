import { afterEach, expect, spyOn, test } from "bun:test"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as fs from "../fs/resilient"
import { inspectStrandedGitLock, unlockStrandedGitLock } from "../git/repo-lock-unlock"
import { isPublicationLock, publicationNotice } from "../git/git-dir"
import { cleanupLinkFixtures, git } from "./completion-links.test-support"
import { a, b, lockFixtures, second } from "./worktree-publication-lock.test-support"

afterEach(cleanupLinkFixtures)
const setup = lockFixtures()
function denyLinks(code: string) {
  return spyOn(fs, "link").mockImplementation(async () => {
    throw Object.assign(new Error(code), { code })
  })
}
for (const code of ["EPERM", "EACCES", "EXDEV", "ENOSYS", "EOPNOTSUPP", "ENOTSUP"]) {
  test(`#given link fails with ${code} #when publishing #then move the sentence and leave a clean checkout`, async () => {
    // given
    const { root, run, lock, marker, disk } = await setup(false, "move")
    const spy = denyLinks(code)
    try {
      // when
      const result = await run()
      // then
      expect(result.outcome).toBe("merged")
      expect(disk(a)).not.toContain("Moving line.")
      expect(disk(b)).toContain("Moving line.")
      expect(existsSync(marker) || existsSync(lock)).toBe(false)
      expect(await git(root, "status", "--porcelain")).toBe("")
    } finally {
      spy.mockRestore()
    }
  })
}

for (const stage of ["created", "identified", "changed identity", "published"]) {
  test(`#given a copied lock at stage ${stage} #when restarting #then only a proven lock is released`, async () => {
    // given
    const { root, run, lock, marker, recover, tree, call } = await setup(true, "move")
    const spy = denyLinks("EPERM")
    try {
      await expect(
        run({
          afterPublicationWrite() {
            if (!existsSync(lock)) return
            const known = isPublicationLock(root, lock)
            if (stage === "created" && !known) throw Error("stop")
            if (stage === "identified" && known && !readFileSync(lock).length) throw Error("stop")
            if (!readFileSync(lock).length) return
            if (stage === "changed identity") {
              const record = JSON.parse(readFileSync(marker, "utf8"))
              record.exclusive.ino = "0"
              writeFileSync(marker, JSON.stringify(record))
              throw Error("stop")
            }
            if (stage === "published" && call("rev-parse", "HEAD").stdout.toString().trim() !== tree.baseSha)
              throw Error("stop")
          },
        }),
      ).rejects.toThrow("stop")
      const before = readFileSync(lock)
      // when
      await recover()
      await recover()
      // then
      expect(existsSync(marker)).toBe(false)
      if (stage === "created" || stage === "changed identity") {
        expect(readFileSync(lock)).toEqual(before)
        expect(publicationNotice(root)).toContain("/memory unlock " + lock)
        const nobody = { findHolders: async () => [], findRepoUsers: async () => [] }
        const check = await inspectStrandedGitLock(root, lock, nobody)
        if (check.kind !== "found") throw Error(check.kind)
        expect((await unlockStrandedGitLock(root, check, nobody)).kind).toBe("removed")
      }
      if (stage !== "published") expect(await git(root, "rev-parse", "HEAD")).toBe(tree.baseSha)
      else expect(await git(root, "show", "HEAD:" + b)).toContain("Moving line.")
      expect(existsSync(lock)).toBe(false)
      expect(publicationNotice(root)).toBe("")
      expect(await git(root, "status", "--porcelain")).toBe("")
    } finally {
      spy.mockRestore()
    }
  })
}

for (const obstruction of ["directory", "symlink"]) {
  test(`#given a stop with a vacant note #when a ${obstruction} occupies it #then explain and resume after removal`, async () => {
    // given
    const { root, run, recover, lock, marker } = await setup(false, "move")
    const path = join(root, a)
    await expect(
      run({
        afterPublicationWrite() {
          if (!existsSync(path)) throw Error("stop")
        },
      }),
    ).rejects.toThrow("stop")
    if (obstruction === "directory") mkdirSync(path)
    else symlinkSync(root, path, "junction")
    // when
    const error = await recover().then(
      () => "",
      (err: Error) => err.message,
    )
    // then
    for (const message of [error, publicationNotice(root)]) {
      expect(message).toContain(path)
      expect(message).toContain(obstruction)
    }
    expect(existsSync(marker)).toBe(true)
    rmSync(path, { recursive: true })
    await recover()
    expect(existsSync(lock) || existsSync(marker)).toBe(false)
    expect(publicationNotice(root)).toBe("")
    expect(await git(root, "status", "--porcelain")).toBe("")
  })
}

test("#given no links and a save in a vacancy #when interrupted after rescue #then recognize the rescued copy once", async () => {
  // given
  const { root, run, recover, disk } = await setup(false, "move")
  const folder = join(root, "reference/kept")
  const spy = denyLinks("EPERM")
  try {
    // when
    await expect(
      run({
        afterPublicationWrite() {
          if (!existsSync(join(root, b))) writeFileSync(join(root, b), "Personal.\n")
          if (existsSync(folder) && readdirSync(folder).length) throw Error("stop")
        },
      }),
    ).rejects.toThrow("stop")
    await recover()
    // then
    expect(disk(b)).toBe("Personal.\n")
    expect(readdirSync(folder)).toHaveLength(1)
    expect(await git(root, "diff", "--cached", "--name-only")).toBe("")
  } finally {
    spy.mockRestore()
  }
})

test("#given an unwritable Git directory #when the fallback cannot create the lock #then name the OS error and leave HEAD", async () => {
  // given
  const { root, tree, run, lock, recover } = await setup(false, "move")
  const spy = denyLinks("EACCES")
  const open = fs.open
  const denied = spyOn(fs, "open").mockImplementation(async (path, flags, mode) => {
    if (path === lock) throw Object.assign(new Error("Access denied"), { code: "EACCES", path })
    return open(path, flags, mode)
  })
  try {
    // when
    const message = await run().then(
      () => "",
      (e: Error) => e.message,
    )
    // then
    expect(message).toContain("EACCES")
    expect(message).toContain(lock)
    expect(await git(root, "rev-parse", "HEAD")).toBe(tree.baseSha)
    await recover()
  } finally {
    denied.mockRestore()
    spy.mockRestore()
  }
})

test("#given an interrupted copy to a new name #when edited before recovery #then the diff contains just the edit", async () => {
  // given
  const { root, tree, recover } = await setup(false, "move")
  const { publish } = await import("./worktree-publication")
  const name = "reference/new.md"
  await git(root, "mv", a, name)
  await git(root, "commit", "-qm", "rename")
  const commit = await git(root, "rev-parse", "HEAD")
  await git(root, "reset", "--hard", tree.baseSha)
  const spy = denyLinks("EPERM")
  try {
    const target = join(root, name)
    const stop = () => {
      if (existsSync(target)) throw Error("stop")
    }
    const retry = { attempts: 1, delayMs: 0, sleep: async () => {} }
    await expect(
      publish(
        { ...tree, afterPublicationWrite: stop },
        { head: tree.baseSha, commit },
        retry,
        false,
        "test",
        async () => false,
      ),
    ).rejects.toThrow("stop")
    // when
    writeFileSync(target, readFileSync(target, "utf8") + "Edit.\n")
    await recover()
    // then
    expect(await git(root, "diff", "--numstat", "--", name)).toBe("1\t0\t" + name)
  } finally {
    spy.mockRestore()
  }
})

test("#given no hard links #when a copy stops partway #then the notice leads with the complete copy and names the partial note", async () => {
  const { root, run, recover, disk } = await setup(false, "move")
  const spy = denyLinks("EPERM")
  const partial = second.slice(0, 8)
  const copy = fs.copyFile
  const interrupted = spyOn(fs, "copyFile").mockImplementation(async (source, target, mode) => {
    if (target !== join(root, b)) return copy(source, target, mode)
    writeFileSync(target, partial, { flag: "wx" })
    throw Error("stop")
  })
  try {
    await expect(run()).rejects.toThrow("stop")
    await recover()
    const copies = readdirSync(join(root, "reference/kept"))
    expect(copies).toHaveLength(1)
    const full = "reference/kept/" + copies[0]
    expect(disk(full)).toBe(second)
    expect(disk(b)).toBe(partial)
    const notice = publicationNotice(root)
    expect(notice).toContain(full)
    expect(notice).toContain(b)
    expect(notice.indexOf(full)).toBeLessThan(notice.indexOf(b))
  } finally {
    interrupted.mockRestore()
    spy.mockRestore()
  }
})
