import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, readdirSync, readlinkSync } from "node:fs"
import { join } from "node:path"

import { resolveOmoTaskSettings } from "@oh-my-opencode/omo-config-core"

import { createTaskLifecycle, type ResidentHandle, type ResidencyRegistry } from "../lifecycle"
import { NO_HOST_ENDPOINT } from "../lifecycle/host-session"
import { createTaskRecordStore } from "../store"
import { ownedTaskState } from "../store/__fixtures__/owned-task-state"
import type { ManagedChildHandle } from "./child-handle"
import { FakeRunner, baseSpec, categoryPlanner, cleanupProjects, tempProject } from "./__fixtures__/manager-fakes"
import { createTaskManager } from "./manager"
import type { SpawnAdmission, TaskManager } from "./types"

afterEach(cleanupProjects)

function toResidentHandle(handle: ManagedChildHandle | undefined): ResidentHandle | undefined {
  if (handle === undefined) return undefined
  const kind = handle.pid === undefined ? "in-process" : "rpc"
  return {
    task_id: handle.task_id,
    kind,
    pid: handle.pid,
    abort: () => handle.abort(),
    dispose: () => handle.dispose(),
    terminate: () => (kind === "rpc" ? handle.abort() : Promise.resolve()),
  }
}

function openFdsUnder(dir: string): string[] {
  const fdDir = "/proc/self/fd"
  if (!existsSync(fdDir)) return []
  const held: string[] = []
  for (const fd of readdirSync(fdDir)) {
    try {
      const target = readlinkSync(`${fdDir}/${fd}`)
      if (target.startsWith(`${dir}/`)) held.push(target)
    } catch {
      continue
    }
  }
  return held
}

function makeDefaultManager() {
  const project = tempProject()
  const store = createTaskRecordStore(ownedTaskState(project))
  const runner = new FakeRunner()
  const config = resolveOmoTaskSettings({})
  let managerRef: TaskManager | undefined
  const manager = (): TaskManager => {
    if (managerRef === undefined) throw new Error("manager unavailable")
    return managerRef
  }
  const registry: ResidencyRegistry = {
    get: (taskId) => toResidentHandle(manager().getResidentHandle(taskId)),
    entries: () =>
      manager()
        .residentTaskIds()
        .flatMap((taskId) => {
          const handle = toResidentHandle(manager().getResidentHandle(taskId))
          return handle === undefined ? [] : [handle]
        }),
    forget: (taskId, options) => manager().forget(taskId, options),
    hasPendingSends: () => false,
  }
  const lifecycle = createTaskLifecycle({ hostEndpoint: NO_HOST_ENDPOINT, store, registry, config })
  managerRef = createTaskManager({
    store,
    runners: { "in-process": runner, process: runner },
    planner: categoryPlanner(),
    config,
    cwd: project,
    destruction: { destroyResidentTask: (taskId) => lifecycle.destroyResidentTask(taskId, "cancel") },
    admit: async (parentSessionId): Promise<SpawnAdmission> => {
      const admission = await lifecycle.admitResident(parentSessionId)
      if (admission.kind === "rejected") return { kind: "rejected", message: admission.error.message }
      if (admission.kind === "evicted") return { kind: "evicted", evicted_task_id: admission.evicted_task_id }
      return { kind: "admitted" }
    },
  })
  return { manager: managerRef, runner, store, config }
}

describe("omo#10072: default residency and child event-log descriptors", () => {
  test("#given default task settings #when seventeen children finish in turn #then sixteen stay loaded and the oldest is parked, not disposed", async () => {
    const { manager, runner, store } = makeDefaultManager()
    const ids: string[] = []
    for (let i = 0; i < 17; i++) {
      const started = await manager.start(baseSpec({ name: `finished-${i + 1}` }))
      if (started.kind !== "started") throw new Error(`child ${i + 1}: ${started.kind}`)
      ids.push(started.task_id)
      runner.handles.get(started.task_id)?.settle({ status: "completed", finalResponse: "ok" })
      await manager.waitFor(started.task_id, { signal: AbortSignal.timeout(5_000) })
    }

    expect(manager.residentTaskIds()).toHaveLength(16)
    expect(store.load(ids[0] ?? "")?.residency_state).toBe("persisted_only")
  })

  test("#given default task settings #when twenty children start before any finishes #then none is refused or unloaded", async () => {
    const { manager, store } = makeDefaultManager()
    const kinds: string[] = []
    for (let i = 0; i < 20; i++) kinds.push((await manager.start(baseSpec({ name: `running-${i + 1}` }))).kind)

    expect(kinds).toEqual(Array.from({ length: 20 }, () => "started"))
    expect(store.list().records.filter((record) => record.residency_state === "resident")).toHaveLength(20)
  })

  test("#given finished children #when each child ends #then its event-log file descriptor is closed immediately", async () => {
    const { manager, runner, store } = makeDefaultManager()
    const logsDir = join(store.stateDir, "logs")

    for (let i = 0; i < 6; i++) {
      const started = await manager.start(baseSpec({ name: `logged-${i + 1}` }))
      expect(started.kind).toBe("started")
      if (started.kind !== "started") throw new Error("expected started")
      const handle = runner.handles.get(started.task_id)
      handle?.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }] } })
      handle?.settle({ status: "completed", finalResponse: "done" })
      await manager.waitFor(started.task_id, { signal: AbortSignal.timeout(5_000) })
    }

    expect(store.residentFigures().openEventLogs).toBe(0)
    expect(openFdsUnder(logsDir)).toEqual([])
  })
})
