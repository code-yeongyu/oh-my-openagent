import { afterEach, describe, expect, test } from "bun:test"
import { realpathSync } from "node:fs"
import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { GitMemoryRepo, installHooks, resolveHooksDir } from "@oh-my-opencode/memory-core"

import { reachableAfterCollection } from "../../../test-support/retention"
import { loadedMemoryConfig, memorySettings } from "./memory.test-support"
import { rmEfaultTolerant } from "./teardown.test-support"
import { createMemoryWiring, type MemorySessionStateLike } from "./wiring"

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rmEfaultTolerant(root)
})

const STALE_KEYS = 'ALL_KNOWN_KEYS="description"'

function retiredWiring(cwd: string): WeakRef<object>[] {
  const sessions = new Map<string, MemorySessionStateLike>()
  createMemoryWiring({ sessions, loadConfig: () => loadedMemoryConfig(memorySettings()), cwd: () => cwd, env: {} })
  return [new WeakRef(sessions)]
}

describe("the memory hook migration a wiring registers for the process", () => {
  test("#given a wiring registered the migration and nothing holds it any more #when a memory repository prepares a write #then the stale omo hook is migrated and the wiring is not kept", async () => {
    const root = realpathSync.native(await mkdtemp(join(tmpdir(), "omo-memory-hook-migration-")))
    roots.push(root)
    const repo = new GitMemoryRepo({ dir: join(root, "repo"), agentId: "agent" })
    await repo.init({ authorName: "OmO Agent" })
    installHooks(repo.dir)
    const preCommit = join(resolveHooksDir(repo.dir), "pre-commit")
    await writeFile(preCommit, (await readFile(preCommit, "utf8")).replace(/^ALL_KNOWN_KEYS=.*$/m, STALE_KEYS))
    const retired = retiredWiring(root)

    await repo.cleanCheck()

    expect(await readFile(preCommit, "utf8")).not.toContain(STALE_KEYS)
    expect(await reachableAfterCollection(retired)).toBe(0)
  })
})
