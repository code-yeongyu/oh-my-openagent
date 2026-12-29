import { afterEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises"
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
  machine: { readonly hostname?: string; readonly machineId?: string | null } = {},
) {
  const launched: ReservedRun[] = []
  const results = await reconcileReflectionRuns({
    identity: item.identity,
    reservation: item.store,
    now: () => now,
    hostname: () => machine.hostname ?? "fixture-host",
    ...(machine.machineId === undefined ? {} : { machineId: async () => machine.machineId ?? null }),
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
    const item = await loneQueueWrittenDaysAgo()
    await rm(item.runDir, { recursive: true })

    const { launched, state } = await reconcileAt(item, Date.now())

    expect(launched).toEqual([])
    expect(state).toEqual({})
    expect(await setAside(item.identity.paths.reflection)).toHaveLength(1)
  })

  test("#given a queued run over a day old behind a still-running reservation whose launcher is on another host #when the session reconciles #then the reservation and the queued run are kept", async () => {
    const item = await staleDreamWithQueuedRun({ hardDeadlineAt: RESERVED_AT + 15 * 60_000 })
    const activePath = join(item.identity.paths.reflection, "active.lock")
    const active = JSON.parse(await readFile(activePath, "utf8")) as ReservedRun
    await writeFile(activePath, `${JSON.stringify({ ...active, launcherHostname: "other-host" }, null, 2)}\n`)
    const written = new Date(RESERVED_AT)
    await utimes(join(item.identity.paths.reflection, "pending.json"), written, written)

    const { launched, state } = await reconcileAt(item, RESERVED_AT + 19 * DAY, new Set([SUPERVISOR_PID]))

    expect(launched).toEqual([])
    expect(state.active?.runId).toBe(item.ledger.runId)
    expect(state.pending?.runId).toBe("run-pending")
    expect(await setAside(item.identity.paths.reflection)).toEqual([])
  })

  test("#given a lone queued run over a day old while a run dir still holds an unfinished run #when the session reconciles #then the queued run is not set aside", async () => {
    const item = await loneQueueWrittenDaysAgo()
    const unfinished = join(item.identity.paths.reflection, "runs", "run-elsewhere")
    await mkdir(unfinished, { recursive: true })
    await writeRunJsonAtomic(join(unfinished, "ledger.json"), { ...item.ledger, runId: "run-elsewhere" })

    await reconcileAt(item, Date.now(), new Set([SUPERVISOR_PID]))

    expect(await setAside(item.identity.paths.reflection)).toEqual([])
  })
})

describe("the stale-queue check uses the machine-aware launcher ownership rule (#11818, #11822)", () => {
  // The reservation's launcher is dead by PID and its lease ended 19 days ago; only who owns the launcher differs.
  async function stalePendingWithMachineId(launcherMachineId: string) {
    const item = await staleDreamWithQueuedRun({ hardDeadlineAt: RESERVED_AT + 15 * 60_000 })
    await rm(item.runDir, { recursive: true })
    const activePath = join(item.identity.paths.reflection, "active.lock")
    const active = JSON.parse(await readFile(activePath, "utf8")) as ReservedRun
    await writeFile(activePath, `${JSON.stringify({ ...active, launcherMachineId }, null, 2)}\n`)
    return item
  }

  test("#given the same hostname but a different machine id #when the session reconciles #then the foreign reservation and its queued run are kept", async () => {
    const item = await stalePendingWithMachineId("machine-a")

    const { launched, state } = await reconcileAt(item, RESERVED_AT + 19 * DAY, new Set(), { machineId: "machine-b" })

    expect(launched).toEqual([])
    expect(state.active?.runId).toBe(item.ledger.runId)
    expect(state.pending?.runId).toBe("run-pending")
    expect(await setAside(item.identity.paths.reflection)).toEqual([])
  })

  test("#given a reservation with a machine id while this machine's id is unavailable #when the session reconciles #then the reservation and its queued run are kept", async () => {
    const item = await stalePendingWithMachineId("machine-a")

    const { launched, state } = await reconcileAt(item, RESERVED_AT + 19 * DAY, new Set(), { machineId: null })

    expect(launched).toEqual([])
    expect(state.active?.runId).toBe(item.ledger.runId)
    expect(state.pending?.runId).toBe("run-pending")
    expect(await setAside(item.identity.paths.reflection)).toEqual([])
  })

  test("#given the same machine id under a changed hostname #when the session reconciles #then the stale queued run is set aside and nothing launches", async () => {
    const item = await stalePendingWithMachineId("machine-a")

    const { launched } = await reconcileAt(item, RESERVED_AT + 19 * DAY, new Set(), {
      hostname: "renamed-host",
      machineId: "machine-a",
    })

    expect(launched).toEqual([])
    expect(existsSync(join(item.identity.paths.reflection, "pending.json"))).toBe(false)
    expect(await setAside(item.identity.paths.reflection)).toHaveLength(1)
  })
})

async function loneQueueWrittenDaysAgo() {
  const item = await reconciliationFixture("dream")
  await rm(join(item.identity.paths.reflection, "active.lock"))
  await queuePendingReservation(item)
  const written = new Date(Date.now() - 2 * DAY)
  await utimes(join(item.identity.paths.reflection, "pending.json"), written, written)
  return item
}
