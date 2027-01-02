import { afterEach, describe, expect, test } from "bun:test"

import { FakeRunner, baseSpec, cleanupProjects, flush, makeManager, settings } from "./__fixtures__/manager-fakes"

afterEach(cleanupProjects)

describe("an interrupted child that resumes on its own", () => {
  test("#given a finite global limit and a queued task #when the interrupted child resumes and then errors #then its old lease is gone and the freed slot starts the queued task", async () => {
    // given
    const processRunner = new FakeRunner()
    const { manager, store } = makeManager({
      process: processRunner,
      config: settings({ default_concurrency: 5, global_concurrency: 1, max_depth: 1 }),
    })
    const started = await manager.start(baseSpec({ execution_mode: "process" }))
    if (started.kind !== "started") throw new Error("expected started")
    const taskId = started.task_id
    const fake = processRunner.handles.get(taskId)
    if (fake === undefined) throw new Error("the runner produced no handle")
    const concurrency = manager.concurrency
    if (concurrency === undefined) throw new Error("the manager exposes no concurrency")
    const initialEpoch = store.load(taskId)?.notification.run_epoch
    if (initialEpoch === undefined) throw new Error("the record vanished")
    expect(concurrency.leaseState(taskId, initialEpoch)).toBe("held")
    const queued = await manager.start(baseSpec({ execution_mode: "process", prompt: "queued work" }))
    if (queued.kind !== "started") throw new Error("expected the second task to be accepted")
    expect(store.load(queued.task_id)?.status).toBe("pending")
    // The session host was replaced: the in-flight turn is marked interrupted before the
    // child reopens as a self-resumed turn, so no outcome ever releases the old lease.
    store.transition(taskId, { type: "interrupt", timestamp: new Date().toISOString() })
    expect(store.load(taskId)?.status).toBe("interrupted")

    // when
    fake.selfResume()
    await flush()

    // then
    expect(store.load(taskId)?.status).toBe("running")
    expect(concurrency.leaseState(taskId, initialEpoch)).toBeUndefined()
    const resumedEpoch = store.load(taskId)?.notification.run_epoch
    if (resumedEpoch === undefined) throw new Error("the record vanished")
    expect(resumedEpoch).toBeGreaterThan(initialEpoch)
    expect(concurrency.leaseState(taskId, resumedEpoch)).toBe("held")
    expect(store.load(queued.task_id)?.status).toBe("pending")

    // when the resumed run ends with an error, its lease frees the only slot
    fake.settle({ status: "error", failure: { kind: "child-turn-failed", message: "provider failed" } })
    await flush()

    // then
    expect(concurrency.leaseState(taskId, initialEpoch)).toBeUndefined()
    expect(concurrency.leaseState(taskId, resumedEpoch)).toBeUndefined()
    expect(store.load(queued.task_id)?.status).toBe("running")
  })
})
