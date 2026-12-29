import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { hostname, tmpdir } from "node:os"
import { join } from "node:path"

import { git } from "../concurrency/two-process-kit.test-support"
import { buildIdentityPaths } from "../identity"
import { acquireLock, createLockRecord, memoryWriterLockPath, releaseLock } from "../locks"
import { exitedWithin, probeUntil } from "../locks/process-liveness.test-support"
import { withStrandedGitLockRecovery } from "./repo-lock-sweep"

// A holder scan answers within LSOF_ANSWER_BOUND_MS (60 s) on a loaded macOS host; the default 20 s
// test budget would cut a correct but slow answer short.
setDefaultTimeout(90_000)

type IdentityPaths = ReturnType<typeof buildIdentityPaths>

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function identityWithDeadWriter(agentId: string): Promise<IdentityPaths> {
  const root = await mkdtemp(join(tmpdir(), "memory-sweep-retry-"))
  roots.push(root)
  const paths = buildIdentityPaths(root, agentId)
  await mkdir(paths.repo, { recursive: true })
  await mkdir(paths.locks, { recursive: true })
  await git(paths.repo, ["init", "-b", "main"])
  const dead = spawn(process.execPath, ["-e", ""], { stdio: "ignore" })
  expect(await exitedWithin(dead, 5_000)).toBe(true)
  if (dead.pid === undefined) throw new Error("dead child has no pid")
  await writeFile(
    memoryWriterLockPath(paths.locks),
    JSON.stringify({
      pid: dead.pid,
      process_start: "unavailable",
      hostname: hostname(),
      nonce: randomUUID(),
      created_at: new Date().toISOString(),
      purpose: "memory-write",
      git_activity_lock: true,
    }),
    "utf8",
  )
  return paths
}

async function strandIndexLock(repoDir: string): Promise<string> {
  const holder = spawn("git", ["-C", repoDir, "update-index", "--stdin"], { stdio: ["pipe", "ignore", "ignore"] })
  const lockPath = join(repoDir, ".git", "index.lock")
  expect(await probeUntil(() => existsSync(lockPath), 10_000)).toBe(true)
  holder.kill("SIGKILL")
  expect(await exitedWithin(holder, 5_000)).toBe(true)
  return lockPath
}

async function withWriterLock<T>(paths: IdentityPaths, run: () => Promise<T>): Promise<T> {
  const record = await createLockRecord("memory-write")
  await acquireLock(memoryWriterLockPath(paths.locks), record, { waitTimeoutMs: 5_000, retryDelayMs: 5 })
  try {
    return await run()
  } finally {
    await releaseLock(memoryWriterLockPath(paths.locks), record)
  }
}

describe("stranded git lock recovery after the sweep (omo review)", () => {
  test.skipIf(process.platform === "win32")(
    "#given a sweep reclaimed the stranded lock #when the retry meets a competing writer's lock #then it retries within the lock budget and lands",
    async () => {
      // #given: a repo whose writer lock was taken over from a proven-dead owner and a stranded index.lock
      const paths = await identityWithDeadWriter("recovery-retry")
      const lockPath = await strandIndexLock(paths.repo)
      await writeFile(join(paths.repo, "later.md"), "later\n", "utf8")
      let attempts = 0
      const run = async (): Promise<void> => {
        attempts += 1
        if (attempts === 6) {
          // #when: the post-sweep retry meets a competing git writer holding the index lock for one attempt
          await writeFile(lockPath, "", "utf8")
          try {
            await git(paths.repo, ["add", "--", "later.md"])
          } catch (error) {
            await rm(lockPath, { force: true })
            throw error
          }
          await rm(lockPath, { force: true })
          throw new Error("expected the competing index lock to fail git add")
        }
        await git(paths.repo, ["add", "--", "later.md"])
      }

      await withWriterLock(paths, () => withStrandedGitLockRecovery(paths.repo, run))

      // #then: the lock budget retried the transient contention instead of failing on the first attempt
      expect(attempts).toBe(7)
      expect(existsSync(lockPath)).toBe(false)
    },
  )
})
