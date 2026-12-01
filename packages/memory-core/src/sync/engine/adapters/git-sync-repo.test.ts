import { afterEach, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { GitAbortedError } from "../../../git/errors"
import { createNodeGitExec, type GitExec } from "../../../git/exec"
import { StrandedGitLockError } from "../../../git/repo-lock-sweep"
import { holdSignal } from "../hold-signal"
import { createGitSyncRepo } from "./git-sync-repo"
import { initGitSyncTestRepo } from "./git-sync-repo.test-support"

const dirs: string[] = []
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
})

const exec = createNodeGitExec()
async function git(cwd: string, ...argv: string[]): Promise<string> {
  const r = await exec.run(argv, { cwd, timeoutMs: 20_000 })
  if (r.code !== 0) throw new Error(`git ${argv.join(" ")}: ${r.stderr}`)
  return r.stdout.trim()
}

async function porcelain(cwd: string): Promise<string> {
  const r = await exec.run(["status", "--porcelain"], { cwd, timeoutMs: 20_000 })
  return r.stdout.replace(/\n$/, "")
}

async function repo(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "omo-sync-repo-"))
  dirs.push(root)
  await initGitSyncTestRepo(root)
  return root
}

test("the sync commit takes exactly its paths, as OmO Sync, leaving unrelated edits dirty and unstaged", async () => {
  const root = await repo()
  const sync = createGitSyncRepo({ root })
  await writeFile(join(root, "synced.md"), "from sync\n")
  await writeFile(join(root, "base.md"), "a person's uncaptured edit\n")
  await writeFile(join(root, "draft.md"), "untracked draft\n")
  const tree = await sync.stageTree(["synced.md"])
  await sync.commit(["synced.md"], "sync: 1 memories updated\n\nSync-Seq: 1-1\nSync-Principals: device:a")
  await sync.syncIndex(["synced.md"])
  expect(await git(root, "rev-parse", "HEAD^{tree}")).toBe(tree)
  expect(await git(root, "log", "-1", "--format=%an <%ae>|%cn")).toBe("OmO Sync <sync@omo.invalid>|OmO Sync")
  expect(await git(root, "show", "--name-only", "--format=", "HEAD")).toBe("synced.md")
  expect(await porcelain(root)).toBe(" M base.md\n?? draft.md")
  expect(await sync.hasSyncCommit("1-1")).toBe(true)
  expect(await sync.hasSyncCommit("2-2")).toBe(false)
})

test("computing the intended tree leaves the shared index untouched", async () => {
  const root = await repo()
  const sync = createGitSyncRepo({ root })
  await writeFile(join(root, "synced.md"), "from sync\n")
  await sync.stageTree(["synced.md"])
  expect(await porcelain(root)).toBe("?? synced.md")
  expect(await sync.headTree()).toBe(await git(root, "rev-parse", "HEAD^{tree}"))
})

test("an agent commit landing while the sync commits is kept: HEAD moves by compare-and-swap and the sync retries on top", async () => {
  const root = await repo()
  let raced = false
  const racing: GitExec = {
    run: async (argv, options) => {
      if (argv[0] === "update-ref" && !raced) {
        raced = true
        await writeFile(join(root, "agent.md"), "agent\n")
        await git(root, "add", "agent.md")
        await git(root, "commit", "-q", "-m", "agent: write")
      }
      return exec.run(argv, options)
    },
  }
  const sync = createGitSyncRepo({ root, exec: racing })
  await writeFile(join(root, "synced.md"), "from sync\n")
  await sync.commit(["synced.md"], "sync: 1 memories updated\n\nSync-Seq: 3-3")
  await sync.syncIndex(["synced.md"])
  expect(await git(root, "log", "--format=%s", "-3")).toBe("sync: 1 memories updated\nagent: write\ninit")
  expect((await git(root, "ls-tree", "--name-only", "HEAD")).split("\n").sort()).toEqual([
    "agent.md",
    "base.md",
    "synced.md",
  ])
  expect(await porcelain(root)).toBe("")
})

test("a stranded .git/HEAD.lock whose owner cannot be proven dead stops the sync commit as StrandedGitLockError naming it, and HEAD does not move (omo #10637)", async () => {
  const root = await repo()
  const sync = createGitSyncRepo({ root })
  const head = await git(root, "rev-parse", "HEAD")
  await writeFile(join(root, "synced.md"), "from sync\n")
  const lock = join(root, ".git", "HEAD.lock")
  await writeFile(lock, "")
  const failure = await sync.commit(["synced.md"], "sync: 1 memories updated\n\nSync-Seq: 1-1").then(
    () => null,
    (error: unknown) => error,
  )
  expect(failure).toBeInstanceOf(StrandedGitLockError)
  expect((failure as StrandedGitLockError).paths).toContain(lock)
  expect(await git(root, "rev-parse", "HEAD")).toBe(head)
})

test("a stranded .git/index.lock whose owner cannot be proven dead stops the index update as StrandedGitLockError naming it (omo #10637)", async () => {
  const root = await repo()
  const sync = createGitSyncRepo({ root })
  await writeFile(join(root, "synced.md"), "from sync\n")
  const lock = join(root, ".git", "index.lock")
  await writeFile(lock, "")
  await sync.commit(["synced.md"], "sync: 1 memories updated\n\nSync-Seq: 1-1")
  const failure = await sync.syncIndex(["synced.md"]).then(
    () => null,
    (error: unknown) => error,
  )
  expect(failure).toBeInstanceOf(StrandedGitLockError)
  expect((failure as StrandedGitLockError).paths).toContain(lock)
})

test("#given a stopped memory-write lock hold #when the sync repo commits inside it #then git is stopped with GitAbortedError and HEAD stays (#16063)", async () => {
  const root = await repo()
  const sync = createGitSyncRepo({ root })
  const before = await git(root, "rev-parse", "HEAD")
  await writeFile(join(root, "late.md"), "a write a stalled sync must not commit\n")
  const stop = new AbortController()
  stop.abort()

  const error = await holdSignal
    .run(stop.signal, () =>
      sync.commit(["late.md"], "sync: 1 memories updated\n\nSync-Seq: 1-1\nSync-Principals: device:a"),
    )
    .catch((failure: unknown) => failure)

  expect(error).toBeInstanceOf(GitAbortedError)
  expect(await git(root, "rev-parse", "HEAD")).toBe(before)
})
