import { afterEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { readdir, rm, utimes } from "node:fs/promises"
import { join } from "node:path"

import { readMemoryReceipts, type ReservedRun } from "@oh-my-opencode/memory-core"

import { writeRunJsonAtomic } from "./run-artifacts"
import { reconcileReflectionRuns } from "./run-reconciliation"
import {
  cleanupReconciliationFixtures,
  queuePendingReservation,
  reconciliationFixture,
} from "./run-reconciliation.test-support"

afterEach(cleanupReconciliationFixtures)

const RESERVED_AT = Date.parse("2026-08-10T00:00:00.000Z")
const HOUR = 60 * 60_000
const DAY = 24 * HOUR
const FIXTURE_LAUNCHER_PID = 111
const SUPERVISOR_PID = 222

async function staleDreamWithQueuedRun(options: { readonly hardDeadlineAt: number }) {
  const item = await reconciliationFixture("dream")
  await writeRunJsonAtomic(join(item.runDir, "ledger.json"), {
    ...item.ledger,
    hardDeadlineAt: options.hardDeadlineAt,
    deadlineAt: options.hardDeadlineAt + 100,
    pid: SUPERVISOR_PID,
    processStart: "supervisor-start",
  })
  await queuePendingReservation(item)
  return item
}

async function reconcileAt(
  item: Awaited<ReturnType<typeof reconciliationFixture>>,
  now: number,
  alive: ReadonlySet<number> = new Set(),
) {
  const launched: ReservedRun[] = []
  const results = await reconcileReflectionRuns({
    identity: item.identity,
    reservation: item.store,
    now: () => now,
    hostname: () => "fixture-host",
    getPidLiveness: (pid) => (alive.has(pid) ? "alive" : "dead"),
    getProcessStartIdentity: async (pid) =>
      pid === FIXTURE_LAUNCHER_PID ? "launcher-start" : pid === SUPERVISOR_PID ? "supervisor-start" : null,
    waitPolicy: "none",
    launch: (run) => launched.push(run),
  })
  return { launched, results, state: await item.store.readState() }
}

async function setAside(reflectionDir: string): Promise<string[]> {
  return (await readdir(reflectionDir)).filter((name) => name.startsWith("pending.json.stale-"))
}

describe("a run queued behind a stale reservation (#15917)", () => {
  test("#given a dead launcher whose run's lease ended over a day ago and a run queued behind it #when the session reconciles #then the stale run is released, the queued run is set aside with a receipt and nothing launches", async () => {
    const item = await staleDreamWithQueuedRun({ hardDeadlineAt: RESERVED_AT + 15 * 60_000 })

    const { launched, results, state } = await reconcileAt(item, RESERVED_AT + 19 * DAY)

    expect(launched).toEqual([])
    expect(results).toEqual([{ runId: item.ledger.runId, outcome: "failed" }])
    expect(state).toEqual({})
    expect(existsSync(join(item.identity.paths.reflection, "pending.json"))).toBe(false)
    expect(await setAside(item.identity.paths.reflection)).toHaveLength(1)
    const { receipts } = await readMemoryReceipts(item.identity.paths.runtime, {})
    expect(receipts.filter((receipt) => "runId" in receipt && receipt.runId === "run-pending")).toMatchObject([
      { kind: "reflection", runId: "run-pending", event: "abandoned", reason: "queue_stale", trigger: "manual" },
    ])
  })

  test("#given a live launcher and supervisor days past the lease #when the session reconciles #then the reservation and the queued run are kept", async () => {
    const item = await staleDreamWithQueuedRun({ hardDeadlineAt: RESERVED_AT + 15 * 60_000 })

    const { launched, state } = await reconcileAt(
      item,
      RESERVED_AT + 19 * DAY,
      new Set([FIXTURE_LAUNCHER_PID, SUPERVISOR_PID]),
    )

    expect(launched).toEqual([])
    expect(state.active?.runId).toBe(item.ledger.runId)
    expect(state.pending?.runId).toBe("run-pending")
    expect(await setAside(item.identity.paths.reflection)).toEqual([])
  })

  test("#given a dead launcher whose supervisor still runs inside its lease #when the session reconciles #then the reservation and the queued run are kept", async () => {
    const now = RESERVED_AT + 19 * DAY
    const item = await staleDreamWithQueuedRun({ hardDeadlineAt: now + 10 * 60_000 })

    const { launched, state } = await reconcileAt(item, now, new Set([SUPERVISOR_PID]))

    expect(launched).toEqual([])
    expect(state.active?.runId).toBe(item.ledger.runId)
    expect(state.pending?.runId).toBe("run-pending")
    expect(await setAside(item.identity.paths.reflection)).toEqual([])
  })

  test("#given a dead launcher whose run's lease ended an hour ago #when the session reconciles #then the queued run is promoted and launched as before", async () => {
    const now = RESERVED_AT + 19 * DAY
    const item = await staleDreamWithQueuedRun({ hardDeadlineAt: now - HOUR })

    const { launched } = await reconcileAt(item, now)

    expect(launched.map((run) => run.runId)).toEqual(["run-pending"])
    expect(await setAside(item.identity.paths.reflection)).toEqual([])
  })

  test("#given a lone queued run whose file was last written over a day ago #when the session reconciles #then it is set aside with a receipt, not launched", async () => {
    const item = await reconciliationFixture("dream")
    await rm(join(item.identity.paths.reflection, "active.lock"))
    await rm(item.runDir, { recursive: true })
    await queuePendingReservation(item)
    const now = Date.now()
    const written = new Date(now - 2 * DAY)
    await utimes(join(item.identity.paths.reflection, "pending.json"), written, written)

    const { launched, state } = await reconcileAt(item, now)

    expect(launched).toEqual([])
    expect(state).toEqual({})
    expect(await setAside(item.identity.paths.reflection)).toHaveLength(1)
  })
})
