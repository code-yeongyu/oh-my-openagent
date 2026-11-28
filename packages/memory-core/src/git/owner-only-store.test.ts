import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { chmodSync, lstatSync, readdirSync, realpathSync } from "node:fs"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"

import { applyFactsBatch } from "../facts/extraction"
import { installHooks } from "../memfs/hooks"
import { buildDefaultSeedFiles } from "../seeds"
import { removeTree } from "../../../../test-support/remove-tree"
import { GitMemoryRepo } from "./repo"

// omo#15455 (S22): a memory store is owner-only whatever the process umask. Measured on a real engine: a facts note
// created 0644 and the repository's git hooks readable by others. The contract is checked by walking every entry of
// the repository (worktree and .git), never by listing known files.
const AUTHOR = { agentId: "owner-only-agent", authorName: "Owner Only" }
const dirs: string[] = []
let previousUmask = 0

beforeEach(() => {
  previousUmask = process.umask(0o022)
})

afterEach(async () => {
  process.umask(previousUmask)
  await Promise.all(dirs.splice(0).map((dir) => removeTree(dir, { maxRetries: 10, retryDelay: 200 })))
})

function readableByOthers(root: string): string[] {
  const open: string[] = []
  const walk = (path: string): void => {
    const info = lstatSync(path)
    if (info.isSymbolicLink()) return
    if ((info.mode & 0o077) !== 0) open.push(`${relative(root, path) || "."} ${(info.mode & 0o777).toString(8)}`)
    if (info.isDirectory()) for (const name of readdirSync(path)) walk(join(path, name))
  }
  walk(root)
  return open
}

async function store(): Promise<{ readonly dir: string; readonly repo: GitMemoryRepo }> {
  const parent = realpathSync.native(await mkdtemp(join(tmpdir(), "memory-owner-only-")))
  dirs.push(parent)
  const dir = join(parent, "repo")
  const repo = new GitMemoryRepo({ dir, agentId: AUTHOR.agentId, installHooks: (path) => void installHooks(path) })
  await repo.init({ seedFiles: buildDefaultSeedFiles() })
  return { dir, repo }
}

describe.skipIf(process.platform === "win32")("memory store modes under umask 022", () => {
  test("#given a new store #when it is created #then nothing in it is readable by others", async () => {
    const { dir } = await store()
    expect(readableByOthers(dir)).toEqual([])
  })

  test("#given a store #when a facts write lands #then the new note and every git object stay owner-only", async () => {
    const { dir, repo } = await store()
    const result = await applyFactsBatch(
      repo,
      {
        batchId: "33333333-3333-4333-8333-333333333333",
        records: [{ scope: "project", text: "The project uses Bun.", date: "2026-11-28" }],
      },
      AUTHOR,
    )
    expect(result.outcome).toBe("committed")
    expect(readableByOthers(dir)).toEqual([])
  })

  test("#given a store an older engine left readable #when it is opened again #then the open repairs it", async () => {
    const { dir, repo } = await store()
    await repo.configSet("omo.ownerOnly", "")
    chmodSync(join(dir, ".git", "config"), 0o644)
    chmodSync(join(dir, ".git", "objects"), 0o755)
    expect(readableByOthers(dir).length).toBeGreaterThan(0)

    await new GitMemoryRepo({ dir, agentId: AUTHOR.agentId }).init({ seedFiles: buildDefaultSeedFiles() })

    expect(readableByOthers(dir)).toEqual([])
  })
})
