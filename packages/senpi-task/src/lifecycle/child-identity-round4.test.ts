import { afterEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"

import { seedRecord, tempStore } from "./__fixtures__/lifecycle-fakes"
import {
  addArtifact,
  alive,
  bootField,
  cleanupRound4,
  currentBoot,
  engineFor,
  expired,
  fakeSignaller,
  lifecycleFor,
  pidOf,
  spawnReal,
  startOf,
  stamp,
  waitUntil,
} from "./__fixtures__/round4-child-fakes"

afterEach(cleanupRound4)

describe("child identity round 4 — identity and restart", () => {
  test("(a) a reused id with another start leaves the stranger alive and the TTL record ends", async () => {
    const child = await spawnReal(process.execPath)
    const pid = pidOf(child)
    const store = tempStore()
    const id = "st_14550001"
    const artifact = addArtifact(store, id)
    expired(store, id, pid)
    stamp(store, id, { child_start: startOf(process.pid), ...bootField() })

    const result = await lifecycleFor(store).cleanupExpiredRecords()

    expect(alive(pid)).toBe(true)
    expect(result.deleted).toContain(id)
    expect(store.load(id)).toBeNull()
    expect(existsSync(artifact)).toBe(false)
  })

  test("(a) a reused id with another start is ended, not signalled, during reconcile", async () => {
    const child = await spawnReal(process.execPath)
    const store = tempStore()
    const id = "st_14550002"
    seedRecord(store, {
      task_id: id,
      status: "running",
      execution_mode: "process",
      pid: child.pid,
      residency_state: "rpc_detached",
    })
    stamp(store, id, { child_start: startOf(process.pid), ...bootField() })

    const outcomes = await lifecycleFor(store).reconcileOnSessionStart("parent-1")

    expect(alive(pidOf(child))).toBe(true)
    expect(store.load(id)?.status).toBe("lost")
    expect(outcomes.outcomes.find((outcome) => outcome.task_id === id)?.kind).toBe("lost")
  })

  test.skipIf(process.platform !== "linux")(
    "(a) same id and same ticks on another boot end the record without a signal",
    async () => {
      const store = tempStore()
      const id = "st_14550003"
      const fake = fakeSignaller(700001)
      expired(store, id, 700001)
      stamp(store, id, { child_start: "linux-proc-start-ticks:12345", child_boot: "another-boot" })
      expect(currentBoot()).toBeDefined()

      const result = await lifecycleFor(store, { signaller: fake.signaller }).cleanupExpiredRecords()

      expect(fake.signals).toEqual([])
      expect(result.deleted).toContain(id)
      expect(store.load(id)).toBeNull()
    },
  )

  test("(b) our own orphan after a restart is ended: real Node child with process.title set", async () => {
    const child = await spawnReal("node")
    const store = tempStore()
    const id = "st_14550004"
    seedRecord(store, {
      task_id: id,
      status: "running",
      execution_mode: "process",
      pid: child.pid,
      residency_state: "rpc_detached",
    })
    stamp(store, id, { child_start: startOf(pidOf(child)), ...bootField() })

    const lifecycle = lifecycleFor(store)
    const outcome = await engineFor(store, lifecycle).cancelTask(id)
    await waitUntil(() => !alive(pidOf(child)))

    expect(outcome).toMatchObject({ kind: "cancelled", task_id: id })
    if (outcome.kind === "cancelled") expect(outcome.unproved_child).toBeUndefined()
    expect(alive(pidOf(child))).toBe(false)
    expect(store.load(id)?.pid).toBeUndefined()
  })

  test("(b) our own orphan after a restart is ended: real Bun child by TTL in one sweep", async () => {
    const child = await spawnReal(process.execPath)
    const pid = pidOf(child)
    const store = tempStore()
    const id = "st_14550005"
    const artifact = addArtifact(store, id)
    expired(store, id, pid)
    stamp(store, id, { child_start: startOf(pid), ...bootField() })

    const result = await lifecycleFor(store).cleanupExpiredRecords()
    await waitUntil(() => !alive(pid))

    expect(alive(pid)).toBe(false)
    expect(result.deleted).toContain(id)
    expect(store.load(id)).toBeNull()
    expect(existsSync(artifact)).toBe(false)
  })
})
