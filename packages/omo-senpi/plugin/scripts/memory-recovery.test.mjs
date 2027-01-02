import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { factsRecordsHash, StrandedWorktreeSwapError } from "@oh-my-opencode/memory-core"

const author = { agentId: "agent", authorName: "Facts Extractor" }
const records = [{ kind: "fact", date: "2027-01-02", text: "The kiln opens at nine." }]
const batch = { batchId: "3f0c2b9e-6d1a-4c57-9b1e-2a7d5e8f4c10", records }

const dir = mkdtempSync(join(tmpdir(), "memory-recovery-"))
Bun.spawnSync(["git", "init", "-q", dir])
afterAll(() => rmSync(dir, { recursive: true, force: true }))

function repoFailingWith(error) {
  return {
    dir,
    head: async () => "base",
    log: async () => [],
    statusAfterSwapRecovery: async () => {
      throw error
    },
  }
}

test("#given a repository error in the main entry #when the lazy facts recovery runs #then it distinguishes manual repair from a live owner", async () => {
  // given
  const { applyFactsUnderLock } = await import("#omo-memory-commands-runtime")
  const manual = new StrandedWorktreeSwapError([{ path: "system/agreements.md", reason: "ambiguous" }])
  const busy = new StrandedWorktreeSwapError([{ path: "system/agreements.md", reason: "owner-alive" }])
  const recovery = {
    version: 1,
    batchId: batch.batchId,
    recordsHash: factsRecordsHash(records, undefined),
    headBeforeApply: "base",
    paths: [],
  }
  // when
  const recover = (error) => applyFactsUnderLock(repoFailingWith(error), batch, author, { recovery })
  // then
  expect(await recover(manual)).toEqual({ outcome: "parent_dirty", detail: manual.message })
  await expect(recover(busy)).rejects.toBe(busy)
})

test("#given a repository error in the main entry #when the lazy planning step meets it #then the batch waits as parent_dirty", async () => {
  // given
  const { applyFactsUnderLock } = await import("#omo-memory-commands-runtime")
  const kept = new StrandedWorktreeSwapError([{ path: "system/agreements.md", reason: "ambiguous" }])
  // when
  const result = await applyFactsUnderLock(repoFailingWith(kept), batch, author, {})
  // then
  expect(result).toEqual({ outcome: "parent_dirty", detail: kept.message })
})
