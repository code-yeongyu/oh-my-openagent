import { afterEach, describe, expect, test } from "bun:test"

import { baseSpec, cleanupProjects, flush, makeManager } from "./__fixtures__/manager-fakes"
import type { SpawnAdmission } from "./types"

afterEach(() => {
  cleanupProjects()
})

describe("manager wiring seams (W1-V F3/F7)", () => {
  test("#given a launched task #when forget is called #then the live handle is pruned", async () => {
    // given
    const { manager } = makeManager()
    const started = await manager.start(baseSpec({ run_in_background: true }))
    if (started.kind !== "started") throw new Error("expected started")
    await flush()
    expect(manager.residentTaskIds()).toContain(started.task_id)
    expect(manager.getResidentHandle(started.task_id)).not.toBeUndefined()

    // when
    manager.forget(started.task_id, { path: "end" })

    // then
    expect(manager.residentTaskIds()).not.toContain(started.task_id)
    expect(manager.getResidentHandle(started.task_id)).toBeUndefined()
  })

  test("#given a background spawn #when queried #then wasBackground reflects the spec", async () => {
    // given
    const { manager } = makeManager()
    const bg = await manager.start(baseSpec({ run_in_background: true, name: "bg" }))
    const sync = await manager.start(baseSpec({ run_in_background: false, name: "sync" }))
    if (bg.kind !== "started" || sync.kind !== "started") throw new Error("expected started")

    // then
    expect(manager.wasBackground(bg.task_id)).toBe(true)
    expect(manager.wasBackground(sync.task_id)).toBe(false)
  })

  test("#given a foreground spawn #when promoted twice #then the first call flips live background state and the second is idempotent", async () => {
    // given
    const { manager } = makeManager()
    const started = await manager.start(baseSpec({ run_in_background: false }))
    if (started.kind !== "started") throw new Error("expected started")
    expect(manager.wasBackground(started.task_id)).toBe(false)

    // when
    const first = manager.promoteToBackground(started.task_id)
    const second = manager.promoteToBackground(started.task_id)

    // then
    expect(first).toBe(true)
    expect(second).toBe(false)
    expect(manager.wasBackground(started.task_id)).toBe(true)
  })

  test("#given a live handle reporting last-seen #when get and list read the record #then both project the same last_seen_at", async () => {
    const { manager, inProcess } = makeManager()
    const started = await manager.start(baseSpec({ run_in_background: true }))
    if (started.kind !== "started") throw new Error("expected started")
    await flush()
    const fake = inProcess.handles.get(started.task_id)
    if (fake === undefined) throw new Error("expected a fake handle")
    const lastSeenMs = Date.parse("2024-12-03T14:59:00.000Z")
    fake.handle.lastSeen = () => lastSeenMs

    expect(manager.get(started.task_id)?.last_seen_at).toBe("2024-12-03T14:59:00.000Z")
    expect(manager.list({ scope: "all" })[0]?.record.last_seen_at).toBe("2024-12-03T14:59:00.000Z")
  })

  test("#given an admit gate that rejects #when starting #then start returns residency_denied and never launches", async () => {
    // given
    const admit = (): Promise<SpawnAdmission> => Promise.resolve({ kind: "rejected", message: "cap reached" })
    const { manager, inProcess } = makeManager({ admit })

    // when
    const started = await manager.start(baseSpec({ run_in_background: true }))

    // then
    expect(started.kind).toBe("residency_denied")
    if (started.kind !== "residency_denied") throw new Error("expected residency_denied")
    expect(started.reason).toContain("cap reached")
    expect(inProcess.startedSpecs).toHaveLength(0)
  })

  test("#given an admit gate that evicts #when starting #then start proceeds", async () => {
    // given
    const admit = (): Promise<SpawnAdmission> => Promise.resolve({ kind: "evicted", evicted_task_id: "st_old" })
    const { manager, inProcess } = makeManager({ admit })

    // when
    const started = await manager.start(baseSpec({ run_in_background: true }))

    // then
    expect(started.kind).toBe("started")
    expect(inProcess.startedSpecs).toHaveLength(1)
  })
})
