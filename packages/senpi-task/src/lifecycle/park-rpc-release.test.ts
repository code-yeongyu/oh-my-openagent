import { afterEach, expect, test } from "bun:test"
import {
  cleanupProjects,
  fakeHandle,
  FakeRegistry,
  seedRecord,
  settings,
  tempStore,
} from "./__fixtures__/lifecycle-fakes"
import { createTaskLifecycle } from "./create"
import { NO_HOST_ENDPOINT } from "./host-session"

afterEach(cleanupProjects)

test("#given a completed RPC member #when reclaiming #then request cooperative park before detaching", async () => {
  const store = tempStore()
  const taskId = "st_00016856"
  seedRecord(store, {
    task_id: taskId,
    status: "completed",
    residency_state: "resident",
    execution_mode: "process",
    updated_at: new Date(1_000_000).toISOString(),
    host_pid: process.pid,
  })
  const registry = new FakeRegistry()
  const events: unknown[] = []
  registry.add({
    ...fakeHandle(taskId, "rpc", []),
    abort: async () => {
      events.push("abort")
    },
    terminate: async (...args) => {
      events.push(args)
    },
    dispose: async () => {
      events.push("dispose")
    },
  })
  const lifecycle = createTaskLifecycle({
    hostEndpoint: NO_HOST_ENDPOINT,
    store,
    registry,
    config: settings({ residency_max_children: 42 }),
    now: () => 1_000_000 + 16 * 60 * 1000,
  })
  try {
    await lifecycle.reclaimIdleResidents?.()
    expect(events).toEqual(["abort", [{ park: true }], "dispose"])
    expect(store.load(taskId)?.residency_state).toBe("rpc_detached")
  } finally {
    lifecycle.dispose?.()
  }
})
