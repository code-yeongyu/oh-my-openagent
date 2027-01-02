import { afterEach, expect, test } from "bun:test"
import { appendFileSync, existsSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { publicationNotice } from "../git/git-dir"
import { cleanupLinkFixtures, commitAll, git, linkFixture } from "./completion-links.test-support"
import { note } from "./completion-dream.test-support"
import { a, b, lockFixtures } from "./worktree-publication-lock.test-support"
import { DEFAULT_INDEX_LOCK_RETRY } from "./worktree-integration-git"
import { publish } from "./worktree-publication"

afterEach(cleanupLinkFixtures)
const setupLock = lockFixtures()
for (const size of [10, 200]) {
  test(`#given ${size} notes #when all gain a sentence #then the index and checkout match the new commit`, async () => {
    const seed = Object.fromEntries(
      Array.from({ length: size }, (_, i) => ["reference/" + i + ".md", note("Original " + i)]),
    )
    const tree = await linkFixture(seed)
    for (const path of Object.keys(seed)) appendFileSync(join(tree.dir, path), "Additional line.\n")
    await commitAll(tree.dir, "append")
    const commit = await git(tree.dir, "rev-parse", "HEAD")
    const root = tree.parent.dir
    await git(root, "config", "core.autocrlf", "false")
    let start = 0,
      end = 0
    let reads = 0
    const result = await publish(
      {
        ...tree,
        exec: {
          run(args, options) {
            if (args.includes("cat-file")) reads++
            return tree.exec.run(args, options)
          },
        },
        afterPublicationWrite() {
          if (existsSync(join(root, ".git/index.lock"))) start ||= performance.now()
          else if (start) end ||= performance.now()
        },
      },
      { head: tree.baseSha, commit },
      DEFAULT_INDEX_LOCK_RETRY,
      false,
      "speed",
      async () => false,
    )
    expect(result).toEqual({ landed: commit })
    expect(end).toBeGreaterThan(start)
    expect(reads).toBeLessThan(size)
    console.log(size, "notes held index.lock for", (end - start).toFixed(1), "ms")
    expect(await git(root, "status", "--porcelain")).toBe("")
  })
}

for (const stopped of [false, true]) {
  for (const state of ["as Git left it", "with MERGE_HEAD", "without MERGE_HEAD"]) {
    test(`#given a merge refused during a save ${state} #when ${stopped ? "recovering" : "finishing"} #then advise abort only for an unfinished merge and allow retry`, async () => {
      const { run, root, call, lock, other, recover } = await setupLock(false, "move")
      appendFileSync(join(root, "mine.md"), "Diverge.\n")
      await commitAll(root, "independent")
      const mergeHead = join(dirname(lock), "MERGE_HEAD")
      let attempted = false
      let unfinished = false
      const attempt = () => {
        expect(existsSync(lock)).toBe(true)
        attempted = true
        const merge = call("merge", "--no-edit", other)
        expect(merge.exitCode).not.toBe(0)
        expect(existsSync(lock)).toBe(true)
        if (state === "with MERGE_HEAD") writeFileSync(mergeHead, other + "\n")
        if (state === "without MERGE_HEAD") rmSync(mergeHead, { force: true })
        unfinished = existsSync(mergeHead)
      }
      const save = run({
        afterPublicationWrite() {
          if (!existsSync(lock) || attempted) return
          if (stopped) throw Error("stop")
          attempt()
        },
      })
      if (stopped) {
        await expect(save).rejects.toThrow("stop")
        attempt()
        expect(publicationNotice(root)).toContain("index.lock")
        expect(publicationNotice(root).includes("git merge --abort")).toBe(unfinished)
        await recover()
      } else {
        const result = await save
        expect(result.outcome).toBe(unfinished ? "parent_dirty" : "merged")
      }
      expect(attempted).toBe(true)
      expect(existsSync(mergeHead)).toBe(unfinished)
      expect(publicationNotice(root).includes("git merge --abort")).toBe(unfinished)
      if (unfinished) await git(root, "merge", "--abort")
      expect(publicationNotice(root)).toBe("")
      await git(root, "merge", "--no-edit", other)
      expect(await git(root, "show", "HEAD:other.md")).toContain("Independent merge.")
      expect(await git(root, "show", "HEAD:mine.md")).toContain("Diverge.")
      expect(await git(root, "status", "--porcelain")).toBe("")
    })
  }
}
for (const option of ["split", "sparse", "assume-unchanged", "fsmonitor"]) {
  test(`#given ${option} #when publishing #then respect hidden changes and leave nothing staged`, async () => {
    const { root, run, tree, disk } = await setupLock(false, "move")
    if (option === "split") await git(root, "update-index", "--split-index")
    if (option === "sparse") await git(root, "sparse-checkout", "set", "--cone", "elsewhere")
    if (option === "assume-unchanged") {
      await git(root, "update-index", "--assume-unchanged", a)
      appendFileSync(join(root, a), "Mine.\n")
    }
    if (option === "fsmonitor") await git(root, "config", "core.fsmonitor", "true")
    const result = await run()
    if (option === "sparse" || option === "assume-unchanged") {
      expect(result.reason).toBe("outdated_dream")
      expect(await git(root, "rev-parse", "HEAD")).toBe(tree.baseSha)
      if (option === "sparse") expect(disk(a)).toBe("")
      else expect(disk(a)).toContain("Mine.")
    } else {
      expect(result.outcome).toBe("merged")
      expect(disk(b)).toContain("Moving line.")
    }
    expect(await git(root, "diff", "--cached", "--name-only")).toBe("")
  })
}

for (const option of ["plain", "-a", "--amend", "--allow-empty"]) {
  test(`#given an open ${option} commit editor #when a dream arrives #then Git commits the person's text or refuses the changed parent`, async () => {
    const { root, run, tree, lock, disk } = await setupLock(false, "move")
    const dirty = option === "plain" || option === "-a"
    if (dirty) appendFileSync(join(root, "mine.md"), "Personal.\n")
    if (option === "plain") await git(root, "add", "mine.md")
    const proc = Bun.spawn(["git", "commit", ...(option === "plain" ? [] : [option])], {
      cwd: root,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, GIT_EDITOR: `sh -c 'echo editing; read ready; echo Personal > "$1"' editor` },
    })
    try {
      const first = await proc.stdout.getReader().read()
      expect(new TextDecoder().decode(first.value)).toContain("editing")
      expect(existsSync(lock)).toBe(option === "-a")
      const result = await run()
      proc.stdin.write("ready\n")
      await proc.stdin.end()
      const status = await proc.exited
      if (dirty) {
        expect(status).toBe(0)
        expect(await git(root, "rev-parse", "HEAD^")).toBe(tree.baseSha)
        expect(await git(root, "diff", "--name-only", "HEAD^", "HEAD")).toBe("mine.md")
        expect(disk("mine.md")).toContain("Personal.")
      } else {
        expect(status).not.toBe(0)
        expect(await git(root, "rev-parse", "HEAD")).toBe(result.integrationSha ?? "")
        expect(disk(b)).toContain("Moving line.")
      }
      expect(await git(root, "status", "--porcelain")).toBe("")
    } finally {
      if (proc.exitCode === null) proc.kill()
    }
  })
}

test("#given a same-size edit in the index timestamp second #when publishing #then git commit -a sees the edit", async () => {
  const { root, run, index, lock } = await setupLock(false, "move")
  await git(root, "config", "core.trustctime", "false")
  const file = join(root, "mine.md")
  const stamp = 1700000000
  writeFileSync(file, "[ ] task\n")
  utimesSync(file, stamp, stamp)
  await commitAll(root, "Add a task")
  utimesSync(index, stamp, stamp)
  let saved = false
  const result = await run({
    afterPublicationWrite() {
      if (saved || !existsSync(lock) || existsSync(join(root, b))) return
      saved = true
      writeFileSync(file, "[x] task\n")
      utimesSync(file, stamp, stamp)
    },
  })
  expect(saved).toBe(true)
  expect(result.outcome).toBe("merged")
  await git(root, "commit", "-qam", "Done")
  expect(await git(root, "show", "HEAD:mine.md")).toBe("[x] task")
  expect(await git(root, "diff", "--name-only", "HEAD^", "HEAD")).toBe("mine.md")
})
