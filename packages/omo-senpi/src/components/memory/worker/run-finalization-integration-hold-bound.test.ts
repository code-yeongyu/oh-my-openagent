import { afterEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { readdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { REFLECTION_ORPHAN_GRACE_MS } from "@oh-my-opencode/memory-core"

import { finalizeRecordedOutcome } from "./run-finalization"
import {
  branchExists,
  cleanupFinalizationFixtures,
  finalizationFixture as fixture,
  startLedgerAfterReservation,
} from "./run-finalization.test-support"
import { reconcileReflectionRuns } from "./run-reconciliation"

const BASE = Date.parse("2026-08-11T10:01:00.000Z")
const DIRTY = "local.md"

type Item = Awaited<ReturnType<typeof fixture>>

afterEach(cleanupFinalizationFixtures)

async function holdOnDirtyParent(item: Item): Promise<void> {
  await writeFile(join(item.repo.dir, DIRTY), "uncommitted\n")
  const held = await finalizeRecordedOutcome(
    { identity: item.identity, reservation: item.store, now: () => BASE, withWriterLock: async (op) => op() },
    item.runDir,
    item.ledger,
  )
  expect(held?.integrationPending).toBeDefined()
}

function reconcileAt(item: Item, now: number) {
  return reconcileReflectionRuns({
    identity: item.identity,
    reservation: item.store,
    now: () => now,
    withWriterLock: async (operation) => operation(),
  })
}

async function expectSettledAndCleaned(item: Item, outcome: string): Promise<void> {
  expect(JSON.parse(await readFile(join(item.runDir, "final.json"), "utf8"))).toMatchObject({ outcome })
  const completions = await readdir(join(item.identity.paths.reflection, "completions"))
  expect(completions.filter((name) => name.endsWith(".json"))).toHaveLength(1)
  expect((await item.store.readState()).active).toBeUndefined()
  expect(existsSync(item.worktree.dir)).toBe(false)
  expect(await branchExists(item.repo.dir, item.worktree.branch)).toBe(false)
  expect((await item.journal.getState()).reflected_completed_steps).toBe(0)
}

describe("held reflection integration ends through the normal failure path (#15414)", () => {
  test("#given a run held by a dirty parent #when the hold bound passes and the parent is still dirty #then it settles parent_dirty and cleans up", async () => {
    // given
    const item = await startLedgerAfterReservation(await fixture(false))
    await holdOnDirtyParent(item)

    // when
    const results = await reconcileAt(item, BASE + REFLECTION_ORPHAN_GRACE_MS)

    // then
    expect(results).toEqual([{ runId: "run-1", outcome: "parent_dirty" }])
    await expectSettledAndCleaned(item, "parent_dirty")
    expect(await item.repo.status()).toContain(`?? ${DIRTY}`)
  }, 30_000)

  test("#given a held run #when the parent is cleaned by committing a conflicting change #then the retry settles merge_conflict and cleans up", async () => {
    // given
    const item = await startLedgerAfterReservation(await fixture(false))
    await holdOnDirtyParent(item)
    await rm(join(item.repo.dir, DIRTY))
    await writeFile(join(item.repo.dir, "system", "learned.md"), "---\ndescription: Parent\n---\nparent\n")
    await item.repo.commitWrite(["system/learned.md"], "parent learned", {
      agentId: item.identity.id,
      authorName: "Parent",
    })

    // when
    const results = await reconcileAt(item, BASE + 1)

    // then
    expect(results).toEqual([{ runId: "run-1", outcome: "merge_conflict" }])
    await expectSettledAndCleaned(item, "merge_conflict")
    expect(await item.repo.status()).toBe("")
  }, 30_000)
})
