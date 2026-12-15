import { afterEach, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { cp, open, readFile, rename, stat, utimes, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { appendMemoryReceiptOnce, readMemoryReceipts, type MemoryReceiptInput } from "@oh-my-opencode/memory-core"

import { reconcileReflectionRuns } from "./run-reconciliation"
import { writeRunJsonAtomic } from "./run-artifacts"
import {
  cleanupReconciliationFixtures,
  reconciliationFixture as fixture,
  retireRunGeneration,
} from "./run-reconciliation.test-support"

afterEach(cleanupReconciliationFixtures)

// Incremental recovery (#12355): a terminal run never changes again, so a pass must not re-read and
// re-append the receipt of every run the identity ever kept.
async function finalizedRuns(count: number) {
  const item = await fixture()
  await retireRunGeneration(item, "2026-08-10T00:10:00.000Z")
  const runsDir = join(item.identity.paths.reflection, "runs")
  const runIds: string[] = []
  for (let index = 0; index < count; index += 1) {
    const runId = `run-finished-${index}`
    const runDir = join(runsDir, runId)
    await cp(item.runDir, runDir, { recursive: true })
    for (const file of ["ledger.json", "final.json"]) {
      const path = join(runDir, file)
      await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")), runId }))
    }
    runIds.push(runId)
  }
  const appended: string[] = []
  const passes: number[] = []
  const pass = () =>
    reconcileReflectionRuns({
      identity: item.identity,
      reservation: item.store,
      deferOnSchedulerContention: true,
      receipts: {
        append: async (_runtimeDir: string, input: MemoryReceiptInput) => {
          appended.push(input.kind === "facts" ? input.batchId : input.runId)
          return true
        },
      },
      onPassComplete: ({ unsettledRuns }) => {
        passes.push(unsettledRuns)
      },
    })
  return { item, runsDir, runIds, appended, passes, pass }
}

test("#given terminal runs whose receipts a pass backfilled #when the next pass runs #then it does no backfill work", async () => {
  // given
  const runs = await finalizedRuns(3)
  await runs.pass()
  expect(runs.appended.toSorted()).toEqual([...runs.runIds, runs.item.ledger.runId].toSorted())

  // when
  runs.appended.length = 0
  await runs.pass()

  // then
  expect(runs.appended).toEqual([])
  expect(runs.passes).toEqual([0, 0])
})

test("#given a reconciled run whose ledger is rewritten by a new generation #when the next pass runs #then that run is backfilled again", async () => {
  // given
  const runs = await finalizedRuns(2)
  await runs.pass()
  runs.appended.length = 0
  const [rewritten] = runs.runIds
  if (rewritten === undefined) throw new Error("fixture has no run")
  const ledgerPath = join(runs.runsDir, rewritten, "ledger.json")
  const ledger: unknown = JSON.parse(await readFile(ledgerPath, "utf8"))
  await writeRunJsonAtomic(ledgerPath, { ...(ledger as object), startedAt: "2026-08-11T00:00:00.000Z" })

  // when
  await runs.pass()

  // then
  expect(runs.appended).toEqual([rewritten])
})

// Review 4875313677: a new generation that lands while the previous one's receipt is being appended must not be
// certified by the marker the pass publishes for the generation it appended.
test("#given a run rewritten to a new generation while its receipt is appended #when two full passes run #then both generations have a receipt", async () => {
  // given
  const runs = await finalizedRuns(1)
  const [runId] = runs.runIds
  if (runId === undefined) throw new Error("fixture has no run")
  const runDir = join(runs.runsDir, runId)
  const nextGeneration = "2026-08-12T10:00:00.000Z"
  let rewritten = false
  const pass = () =>
    reconcileReflectionRuns({
      identity: runs.item.identity,
      reservation: runs.item.store,
      deferOnSchedulerContention: true,
      receipts: {
        append: async (runtimeDir: string, input: MemoryReceiptInput) => {
          if (!rewritten && input.kind !== "facts" && input.runId === runId) {
            rewritten = true
            for (const [file, field] of [
              ["ledger.json", "startedAt"],
              ["final.json", "generation"],
            ] as const) {
              const path = join(runDir, file)
              await writeRunJsonAtomic(path, { ...JSON.parse(await readFile(path, "utf8")), [field]: nextGeneration })
            }
          }
          return appendMemoryReceiptOnce(runtimeDir, input)
        },
      },
    })

  // when
  await pass()
  await pass()

  // then
  expect(rewritten).toBe(true)
  const { receipts } = await readMemoryReceipts(runs.item.identity.paths.runtime, {})
  const generations = receipts
    .filter((receipt) => receipt.kind !== "facts" && receipt.runId === runId)
    .map((receipt) => Reflect.get(receipt, "generation"))
  expect(generations).toContain(nextGeneration)
  expect(new Set(generations).size).toBe(2)
})

// writeRunJsonAtomic's own steps, with the rename handed back to the caller: the temporary is written and synced now,
// and published whenever the caller renames it.
async function prepareAtomicRewrite(path: string, value: unknown): Promise<() => Promise<void>> {
  const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`
  const file = await open(temporary, "wx", 0o600)
  try {
    await file.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8")
    await file.sync()
  } finally {
    await file.close()
  }
  return () => rename(temporary, path)
}

// Review 6288686758: an atomic rewrite whose temporary was written before the marker and renamed after the pass
// keeps the temporary's mtime, so the published files look older than the marker that certified the old generation.
test("#given a new generation prepared during the receipt append and renamed after the pass #when the next full pass runs #then both generations have a receipt", async () => {
  // given
  const runs = await finalizedRuns(1)
  const [runId] = runs.runIds
  if (runId === undefined) throw new Error("fixture has no run")
  const runDir = join(runs.runsDir, runId)
  const nextGeneration = "2026-08-12T10:00:00.000Z"
  const publications: Array<() => Promise<void>> = []
  const pass = () =>
    reconcileReflectionRuns({
      identity: runs.item.identity,
      reservation: runs.item.store,
      deferOnSchedulerContention: true,
      receipts: {
        append: async (runtimeDir: string, input: MemoryReceiptInput) => {
          if (publications.length === 0 && input.kind !== "facts" && input.runId === runId) {
            for (const [file, field] of [
              ["ledger.json", "startedAt"],
              ["final.json", "generation"],
            ] as const) {
              const path = join(runDir, file)
              publications.push(
                await prepareAtomicRewrite(path, {
                  ...JSON.parse(await readFile(path, "utf8")),
                  [field]: nextGeneration,
                }),
              )
            }
          }
          return appendMemoryReceiptOnce(runtimeDir, input)
        },
      },
    })
  await pass()
  expect(publications).toHaveLength(2)
  for (const publish of publications) await publish()

  // when
  await pass()

  // then
  const { receipts } = await readMemoryReceipts(runs.item.identity.paths.runtime, {})
  const generations = receipts
    .filter((receipt) => receipt.kind !== "facts" && receipt.runId === runId)
    .map((receipt) => Reflect.get(receipt, "generation"))
  expect(generations).toContain(nextGeneration)
  expect(new Set(generations).size).toBe(2)
})

test("#given a reconciled run whose ledger is rewritten at the marker's own mtime #when the next pass runs #then that run is backfilled again", async () => {
  // given
  const runs = await finalizedRuns(1)
  await runs.pass()
  runs.appended.length = 0
  const [rewritten] = runs.runIds
  if (rewritten === undefined) throw new Error("fixture has no run")
  const ledgerPath = join(runs.runsDir, rewritten, "ledger.json")
  const ledger: unknown = JSON.parse(await readFile(ledgerPath, "utf8"))
  await writeRunJsonAtomic(ledgerPath, { ...(ledger as object), startedAt: "2026-08-12T00:00:00.000Z" })
  const markerPath = join(runs.runsDir, rewritten, "reconciled.json")
  const markedAt = new Date(Math.floor((await stat(markerPath)).mtimeMs))
  await utimes(ledgerPath, markedAt, markedAt)
  await utimes(markerPath, markedAt, markedAt)
  expect((await stat(ledgerPath)).mtimeMs).toBe((await stat(markerPath)).mtimeMs)

  // when
  await runs.pass()

  // then
  expect(runs.appended).toEqual([rewritten])
})
