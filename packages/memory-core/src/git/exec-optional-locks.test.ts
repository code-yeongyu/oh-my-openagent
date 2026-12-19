import { describe, expect, onTestFinished, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { removeTreeSync } from "../../../../test-support/remove-tree"
import { createNodeGitExec } from "./exec"
import { withNoOptionalLocks } from "./exec-environment"
import { spawnGitSync } from "./git-sync-spawn"
import { GitMemoryRepo } from "./repo"

const OLD_INDEX_TIME = new Date("2000-01-01T00:00:00.000Z")
const CLEAN_TREE_STATUS = ["-c", "core.quotePath=false", "status", "--porcelain", "--untracked-files=all"] as const

interface StatDirtyRepo {
  readonly dir: string
  readonly indexPath: string
  readonly env: NodeJS.ProcessEnv
}

function createStatDirtyRepo(): StatDirtyRepo {
  const root = mkdtempSync(join(tmpdir(), "omo-git-optional-locks-"))
  onTestFinished(() => removeTreeSync(root, { maxRetries: 10, retryDelay: 200 }))

  const dir = join(root, "repo")
  mkdirSync(dir)
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: join(root, "empty-gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  }
  const run = (argv: readonly string[]) => {
    const result = spawnSync("git", [...argv], { cwd: dir, env, encoding: "utf8", timeout: 30_000 })
    if (result.error !== undefined) throw result.error
    if (result.status !== 0) throw new Error(`git ${argv.join(" ")} failed: ${result.stderr}`)
  }

  run(["init", "--quiet"])
  run(["config", "user.name", "Memory Test"])
  run(["config", "user.email", "memory-test@example.com"])
  const notePath = join(dir, "note.md")
  writeFileSync(notePath, "---\ndescription: test note\n---\nhello\n")
  run(["add", "note.md"])
  run(["commit", "--quiet", "-m", "init"])

  // Advance note.md's mtime without changing its contents so git status has to re-hash it and would
  // opportunistically lock and rewrite .git/index unless optional locks are disabled (#17213).
  const futureTime = new Date(Date.now() + 60_000)
  utimesSync(notePath, futureTime, futureTime)

  const indexPath = join(dir, ".git", "index")
  utimesSync(indexPath, OLD_INDEX_TIME, OLD_INDEX_TIME)

  return { dir, indexPath, env }
}

describe("memory git optional locks (#17213)", () => {
  test("#given a stat-dirty tracked file #when plain git status runs outside the memory boundary #then git rewrites .git/index (positive control)", () => {
    const fixture = createStatDirtyRepo()
    const before = statSync(fixture.indexPath)

    const result = spawnSync("git", [...CLEAN_TREE_STATUS], {
      cwd: fixture.dir,
      env: fixture.env,
      encoding: "utf8",
      timeout: 30_000,
    })

    expect(result.status).toBe(0)
    expect(result.stdout).toBe("")
    const after = statSync(fixture.indexPath)
    expect(after.mtimeMs).not.toBe(before.mtimeMs)
  })

  test("#given a stat-dirty tracked file and GIT_OPTIONAL_LOCKS=1 in env #when createNodeGitExec runs status #then .git/index is not rewritten", async () => {
    const fixture = createStatDirtyRepo()
    const before = statSync(fixture.indexPath)
    const exec = createNodeGitExec()

    const result = await exec.run(CLEAN_TREE_STATUS, {
      cwd: fixture.dir,
      timeoutMs: 30_000,
      env: { ...fixture.env, GIT_OPTIONAL_LOCKS: "1" },
    })

    expect(result.code).toBe(0)
    expect(result.stdout).toBe("")
    const after = statSync(fixture.indexPath)
    expect(after.mtimeMs).toBe(before.mtimeMs)
    if (process.platform !== "win32") expect(after.ino).toBe(before.ino)
  })

  test("#given a stat-dirty memory repo #when GitMemoryRepo.status runs #then .git/index is untouched while commitWrite still commits", async () => {
    const fixture = createStatDirtyRepo()
    const before = statSync(fixture.indexPath)
    const repo = new GitMemoryRepo({
      dir: fixture.dir,
      agentId: "test-agent",
      installHooks: () => {},
    })

    expect(await repo.status()).toBe("")
    const afterStatus = statSync(fixture.indexPath)
    expect(afterStatus.mtimeMs).toBe(before.mtimeMs)
    if (process.platform !== "win32") expect(afterStatus.ino).toBe(before.ino)

    writeFileSync(join(fixture.dir, "note.md"), "---\ndescription: test note\n---\nupdated\n")
    const commit = await repo.commitWrite(["note.md"], "update note", {
      agentId: "test-agent",
      authorName: "Memory Test",
      authorEmail: "memory-test@example.com",
    })
    expect(commit.sha).toMatch(/^[0-9a-f]{40}$/)
    expect(await repo.status()).toBe("")
  })

  test("#given a stat-dirty tracked file and GIT_OPTIONAL_LOCKS=1 in env #when spawnGitSync runs status #then .git/index is not rewritten", () => {
    const fixture = createStatDirtyRepo()
    const before = statSync(fixture.indexPath)

    const result = spawnGitSync(CLEAN_TREE_STATUS, {
      cwd: fixture.dir,
      env: { ...fixture.env, GIT_OPTIONAL_LOCKS: "1" },
    })

    expect(result.status).toBe(0)
    expect(result.stdout).toBe("")
    const after = statSync(fixture.indexPath)
    expect(after.mtimeMs).toBe(before.mtimeMs)
    if (process.platform !== "win32") expect(after.ino).toBe(before.ino)
  })

  test("#given Windows mixed-case Git_Optional_Locks=1 #when withNoOptionalLocks runs #then only GIT_OPTIONAL_LOCKS=0 remains", () => {
    const env = withNoOptionalLocks({ PATH: "C:\\Windows", Git_Optional_Locks: "1" }, "win32")

    expect(env).toEqual({ PATH: "C:\\Windows", GIT_OPTIONAL_LOCKS: "0" })
  })
})
