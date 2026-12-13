import { afterEach, expect, test } from "bun:test"
import { baseSpec, cleanupProjects as cleanupManagers } from "../manager/__fixtures__/manager-fakes"
import { cleanupProjects } from "./__fixtures__/lifecycle-fakes"
import { liveParentFixture } from "./__fixtures__/live-parent-fakes"

afterEach(() => {
  cleanupProjects()
  cleanupManagers()
})

test("#given a completed named child #when TTL deletes its record #then the name can be claimed again", async () => {
  const f = liveParentFixture("in-process")
  try {
    const started = await f.manager.start(baseSpec({ name: "reusable" }))
    if (started.kind !== "started") throw new Error("expected started")
    const completion = f.manager.waitFor(started.task_id, { signal: AbortSignal.timeout(4_000) })
    f.runner.handles.get(started.task_id)?.settle({ status: "completed", finalResponse: "done" })
    const terminal = await completion
    expect(terminal.status).toBe("completed")
    await f.lifecycle.destroyResidentTask(started.task_id, "ttl")
    const before = await f.manager.start(baseSpec({ name: "reusable" }))
    if (before.kind !== "started") throw new Error("expected second task")
    expect(before.name).toBe("reusable-2")
    const clock = f.deps.now
    if (clock === undefined) throw new Error("missing fixture clock")
    f.advance(Date.parse(terminal.terminal_at ?? terminal.updated_at) - clock() + f.deps.config.ttl_ms + 1, false)
    const result = await f.lifecycle.cleanupExpiredRecords()
    expect(result.deleted).toContain(started.task_id)
    expect(f.store.load(started.task_id)).toBeNull()
    const after = await f.manager.start(baseSpec({ name: "reusable" }))
    if (after.kind !== "started") throw new Error("expected replacement")
    expect(after.name).toBe("reusable")
  } finally {
    f.dispose()
  }
})
