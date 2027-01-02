import { afterEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { readdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { REFLECTION_ORPHAN_GRACE_MS } from "@oh-my-opencode/memory-core"

import { REFLECTION_COMPLETION_ENTRY_TYPE, type ReflectionLiveSession } from "./completion"
import { pending } from "./run-dream-disabled.test-support"
import { finalizeRecordedOutcome } from "./run-finalization"
import {
  branchExists,
  cleanupFinalizationFixtures,
  startLedgerAfterReservation,
  finalizationFixture as fixture,
  runReceiptCount,
} from "./run-finalization.test-support"
import { reconcileReflectionRuns } from "./run-reconciliation"
import { parseReservationRunLedger } from "./reservation-run-ledger"
import { publishFinalizedReflectionRun } from "./runner-completion-publication"
import { requireFinalizedResult } from "./runner-finalization-result"

// Branch epochs come from the real clock, so the pass runs an hour later to put them past the sweep's grace.
const BASE = Date.now() + 60 * 60_000
const DIRTY = "local.md"

type Item = Awaited<ReturnType<typeof fixture>>

afterEach(cleanupFinalizationFixtures)

function context(item: Item, now: number) {
  return {
    identity: item.identity,
    reservation: item.store,
    now: () => now,
    withWriterLock: async <T>(operation: () => Promise<T>) => operation(),
  }
}

async function heldFirst(item: Item) {
  await writeFile(join(item.repo.dir, DIRTY), "uncommitted\n")
  return await finalizeRecordedOutcome(context(item, BASE), item.runDir, item.ledger)
}

async function completionFiles(item: Item): Promise<readonly string[]> {
  const dir = join(item.identity.paths.reflection, "completions")
  return existsSync(dir) ? (await readdir(dir)).filter((name) => name.endsWith(".json")) : []
}

async function expectHeld(item: Item): Promise<void> {
  expect((await item.store.readState()).active?.runId).toBe("run-1")
  expect(existsSync(join(item.runDir, "final.json"))).toBe(false)
  expect(await completionFiles(item)).toEqual([])
  expect(existsSync(item.worktree.dir)).toBe(true)
  expect(await branchExists(item.repo.dir, item.worktree.branch)).toBe(true)
}

describe("reflection integration held by a dirty parent (#15414)", () => {
  test("#given a validated reflection and a dirty parent #when it finalizes #then the run stays open and the next pass after cleanup only integrates it", async () => {
    // given
    const item = await startLedgerAfterReservation(await fixture(false))
    const first = await heldFirst(item)
    expect(first?.outcome).toBe("parent_dirty")
    expect(first?.integrationPending?.notice?.detail).toContain(`?? ${DIRTY}`)
    await expectHeld(item)
    await rm(join(item.repo.dir, DIRTY))

    // when
    const results = await reconcileReflectionRuns({
      identity: item.identity,
      reservation: item.store,
      now: () => BASE + 1,
      withWriterLock: async (operation) => operation(),
    })

    // then
    expect(results).toEqual([{ runId: "run-1", outcome: "merged" }])
    expect(JSON.parse(await readFile(join(item.runDir, "final.json"), "utf8"))).toMatchObject({ outcome: "merged" })
    expect((await item.journal.getState()).reflected_completed_steps).toBe(1)
    expect(await runReceiptCount(item.repo.dir)).toBe(1)
    expect((await item.store.readState()).active).toBeUndefined()
    expect(existsSync(item.worktree.dir)).toBe(false)
    expect(await branchExists(item.repo.dir, item.worktree.branch)).toBe(false)
  })

  test("#given a held run #when it is finalized again while still dirty #then only the first deferral publishes the parent_dirty notice", async () => {
    // given
    const item = await startLedgerAfterReservation(await fixture(false))
    const entries: { readonly type: string; readonly data: unknown }[] = []
    const live: ReflectionLiveSession = {
      sessionId: "session-1",
      api: {
        appendEntry: (type, data) => {
          entries.push({ type, data })
        },
        registerEntryRenderer: () => undefined,
      },
    }
    const publish = (result: Awaited<ReturnType<typeof finalizeRecordedOutcome>>) =>
      publishFinalizedReflectionRun({
        result: requireFinalizedResult(result),
        options: {
          identity: item.identity,
          reservation: item.store,
          resolveModelRegistry: () => undefined,
          liveSession: () => live,
        },
        ensureRenderer: () => undefined,
        mergedMetadata: async () => ({}),
        warnedHealth: () => true,
      })

    // when
    const first = await publish(await heldFirst(item))
    const second = await publish(await finalizeRecordedOutcome(context(item, BASE + 1), item.runDir, item.ledger))

    // then
    expect(first).toMatchObject({ runId: "run-1", outcome: "parent_dirty", integrationPending: true })
    expect(second).toMatchObject({ runId: "run-1", outcome: "parent_dirty", integrationPending: true })
    expect(entries).toHaveLength(1)
    expect(entries[0]?.type).toBe(REFLECTION_COMPLETION_ENTRY_TYPE)
    expect(entries[0]?.data).toMatchObject({ runId: "run-1", outcome: "parent_dirty" })
    expect(JSON.stringify(entries[0]?.data)).toContain(`?? ${DIRTY}`)
    const ledger = parseReservationRunLedger(JSON.parse(await readFile(join(item.runDir, "ledger.json"), "utf8")))
    expect(ledger.integrationDeferredAt).toBe(BASE)
    await expectHeld(item)
  })

  test("#given a held run past the orphan grace of its branch #when reconciliation sweeps #then the open run keeps its validated worktree and branch", async () => {
    // given
    const item = await startLedgerAfterReservation(await fixture(false))
    await heldFirst(item)

    // when
    const results = await reconcileReflectionRuns({
      identity: item.identity,
      reservation: item.store,
      now: () => BASE + REFLECTION_ORPHAN_GRACE_MS - 1,
      withWriterLock: async (operation) => operation(),
    })

    // then
    expect(results).toEqual([{ runId: "run-1", outcome: "parent_dirty" }])
    await expectHeld(item)
  })
})

for (const overlaps of [false, true]) {
  test(`#given an idle dream and an unsaved ${overlaps ? "overlapping" : "unrelated"} edit #when the person saves it #then retry the held tip against that save and release the slot`, async () => {
    const item = await pending("idle")
    const path = overlaps ? "system/learned.md" : DIRTY
    const text = "---\ndescription: Draft\n---\nmine\n"
    await writeFile(join(item.repo.dir, path), text)
    const first = await reconcileReflectionRuns(context(item, BASE))
    expect(first).toEqual([{ runId: "run-1", outcome: "parent_dirty" }])
    await expectHeld(item)
    const active = (await item.store.readState()).active
    if (!active) throw new Error("Expected a held reservation")
    await item.repo.commitWrite([path], "my edit", { agentId: item.identity.id, authorName: "Author" })
    const second = await reconcileReflectionRuns(context(item, BASE + 1))
    expect(second).toEqual([{ runId: "run-1", outcome: overlaps ? "no_changes" : "merged" }])
    if (overlaps) expect((await item.final()).reason).toBe("outdated_dream")
    expect(await readFile(join(item.repo.dir, path), "utf8")).toBe(text)
    expect(await runReceiptCount(item.repo.dir)).toBe(overlaps ? 0 : 1)
    expect((await item.store.readState()).active).toBeUndefined()
    expect((await item.store.tryReserve(active.request)).status).toBe("active")
  })
}

test("#given a saved conflict and a draft #when a dream would be outdated #then wait for the draft first", async () => {
  const item = await pending("idle")
  const path = "system/learned.md"
  await writeFile(join(item.repo.dir, path), "mine\n")
  await item.repo.commitWrite([path], "my version", { agentId: item.identity.id, authorName: "Author" })
  await writeFile(join(item.repo.dir, DIRTY), "unfinished\n")
  expect(await reconcileReflectionRuns(context(item, BASE))).toEqual([{ runId: "run-1", outcome: "parent_dirty" }])
  await expectHeld(item)
  await rm(join(item.repo.dir, DIRTY))
  await reconcileReflectionRuns(context(item, BASE + 1))
  expect((await item.final()).reason).toBe("outdated_dream")
})
