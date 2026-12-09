import { afterEach, describe, expect, test } from "bun:test"
import { join } from "node:path"

import type { TaskRecord } from "../state"
import { createTaskRecordStore } from "../store"
import type { TaskRecordStore } from "../store"
import { existsSync, readFileSync } from "node:fs"
import type { RunnerOutcome } from "../runners/in-process/child-handle"
import {
  cleanupIsolationProjects,
  isolatedSpec,
  makeIsolationManager,
  tempGitRepo,
  WritingRunner,
} from "./__fixtures__/isolation-fakes"
import { baseSpec, cleanupProjects, flush, makeManager, tempProject } from "./__fixtures__/manager-fakes"
import { ownedTaskState } from "../store/__fixtures__/owned-task-state"

afterEach(cleanupProjects)

const iso = (): string => new Date().toISOString()

describe("TaskManager outcome guards", () => {
  test("#given a nonterminal record #when an outcome tries to settle waiters and the record then becomes terminal #then the waiter remains armed until terminal settlement", async () => {
    // given
    const { manager, store, inProcess } = makeManager({})
    const started = await manager.start(baseSpec())
    if (started.kind !== "started") throw new Error("expected started")
    const waiter = manager.waitFor(started.task_id)
    const current = store.load(started.task_id)
    if (current === null || current === undefined) throw new Error("expected record")
    store.replace({ ...current, status: "pending" })

    // when - the outcome reaches #settleWaiters while the record is still nonterminal
    inProcess.handles.get(started.task_id)?.settle({ status: "completed", finalResponse: "late" })
    await Promise.resolve()
    expect(manager.waiterKeyCount()).toBe(1)
    await manager.cancelTask(started.task_id)

    // then
    expect(await waiter).toMatchObject({ status: "cancelled" })
  })

  test("#given a running resident child #when suspension forgets its handle and the abort settles cancelled #then the record stays running+persisted_only and no waiter settles with a terminal", async () => {
    // given
    const { manager, store, inProcess } = makeManager({})
    const started = await manager.start(baseSpec())
    if (started.kind !== "started") throw new Error("expected started")
    const taskId = started.task_id
    let settled: TaskRecord | undefined
    void manager.waitFor(taskId).then((record) => {
      settled = record
    })

    // when - suspension order: forget the handle, persist the record, THEN the abort settles
    manager.forget(taskId, { path: "park" })
    store.transition(taskId, { type: "persist_only", timestamp: iso() })
    inProcess.handles.get(taskId)?.settle({ status: "cancelled" })
    await flush()

    // then
    const record = store.load(taskId)
    expect(record?.status).toBe("running")
    expect(record?.residency_state).toBe("persisted_only")
    expect(settled).toBeUndefined()
    expect(manager.waiterKeyCount()).toBe(1)
  })

  test("#given a suspended child #when the abort settles as an error outcome #then no error terminal lands on the record", async () => {
    // given
    const { manager, store, inProcess } = makeManager({})
    const started = await manager.start(baseSpec())
    if (started.kind !== "started") throw new Error("expected started")
    const taskId = started.task_id
    manager.forget(taskId, { path: "park" })
    store.transition(taskId, { type: "persist_only", timestamp: iso() })

    // when
    inProcess.handles.get(taskId)?.settle({
      status: "error",
      failure: { kind: "child-turn-failed", message: "aborted" },
    })
    await flush()

    // then
    const record = store.load(taskId)
    expect(record?.status).toBe("running")
    expect(record?.residency_state).toBe("persisted_only")
    expect(record?.error_message).toBeUndefined()
  })

  test("#given a suspended child #when a misleading success outcome settles late #then the record keeps running with no final response", async () => {
    // given
    const { manager, store, inProcess } = makeManager({})
    const started = await manager.start(baseSpec())
    if (started.kind !== "started") throw new Error("expected started")
    const taskId = started.task_id
    manager.forget(taskId, { path: "park" })
    store.transition(taskId, { type: "persist_only", timestamp: iso() })

    // when
    inProcess.handles.get(taskId)?.settle({ status: "completed", finalResponse: "done" })
    await flush()

    // then
    const record = store.load(taskId)
    expect(record?.status).toBe("running")
    expect(record?.residency_state).toBe("persisted_only")
    expect(record?.final_response).toBeUndefined()
  })

  test("#given a running child aborted by another client #when the runner settles interrupted with the partial text #then the record ends interrupted with no failure", async () => {
    // given
    const { manager, store, inProcess } = makeManager({})
    const started = await manager.start(baseSpec())
    if (started.kind !== "started") throw new Error("expected started")
    const taskId = started.task_id

    // when - a foreign user abort: agent_end { aborted: true, abortSource: "user" } with no local abort
    inProcess.handles.get(taskId)?.settle({ status: "interrupted", finalResponse: "partial work before the abort" })
    await flush()

    // then
    const record = store.load(taskId)
    expect(record?.status).toBe("interrupted")
    expect(record?.final_response).toBe("partial work before the abort")
    expect(record?.error_message).toBeUndefined()
    expect(await manager.waitFor(taskId)).toMatchObject({ status: "interrupted" })
  })

  test("#given a running child #when its outcome settles in the gap after forget but before persist_only lands #then the record is still untouched", async () => {
    // given
    const { manager, store, inProcess } = makeManager({})
    const started = await manager.start(baseSpec())
    if (started.kind !== "started") throw new Error("expected started")
    const taskId = started.task_id

    // when - the tightest abort-during-suspend race: ownership is gone, residency not yet updated
    manager.forget(taskId, { path: "park" })
    inProcess.handles.get(taskId)?.settle({ status: "cancelled" })
    await flush()

    // then
    const record = store.load(taskId)
    expect(record?.status).toBe("running")
    expect(record?.residency_state).toBe("resident")
  })

  test("#given a record disposed while running with its handle still mapped #when the abort settles cancelled #then the late outcome terminalizes the drained record", async () => {
    // given - the old shutdown-dispose shape: residency flips to disposed, status stays running,
    // and the abort's late outcome is the contracted terminalization path (chaos inv3)
    const { manager, store, inProcess } = makeManager({})
    const started = await manager.start(baseSpec())
    if (started.kind !== "started") throw new Error("expected started")
    const taskId = started.task_id
    store.transition(taskId, { type: "dispose", timestamp: iso() })

    // when
    inProcess.handles.get(taskId)?.settle({ status: "cancelled" })
    await flush()

    // then
    const record = store.load(taskId)
    expect(record?.status).toBe("cancelled")
    expect(record?.residency_state).toBe("disposed")
  })

  test("#given a child with no assistant turn #when a false empty completion settles #then the record errors instead of completing", async () => {
    // given - the runner incorrectly reports a clean completion even though the child session only
    // contains its initiating user prompt and produced no assistant turn.
    const { manager, store, inProcess } = makeManager({})
    const started = await manager.start(baseSpec())
    if (started.kind !== "started") throw new Error("expected started")
    const taskId = started.task_id
    const waiter = manager.waitFor(taskId)

    // when
    inProcess.handles.get(taskId)?.settle({ status: "completed", finalResponse: "" })
    await flush()

    // then
    const record = await waiter
    expect(record.status).toBe("error")
    expect(record.error_message).toContain("no assistant output")
    expect(store.load(taskId)?.status).toBe("error")
  })

  test("#given a running resident child #when it completes normally #then the record completes and the waiter settles with the terminal record", async () => {
    // given
    const { manager, store, inProcess } = makeManager({})
    const started = await manager.start(baseSpec())
    if (started.kind !== "started") throw new Error("expected started")
    const taskId = started.task_id
    const waiter = manager.waitFor(taskId)

    // when
    inProcess.handles.get(taskId)?.settle({ status: "completed", finalResponse: "done" })
    await flush()

    // then
    const record = await waiter
    expect(record.status).toBe("completed")
    expect(record.final_response).toBe("done")
    expect(store.load(taskId)?.status).toBe("completed")
  })

  test("#given a completed child #when the terminal record write keeps failing #then waitFor still settles with an error naming the persistence failure and the task is no longer resident", async () => {
    // given - the Windows EPERM class (#8050): every terminal transition is refused, so the on-disk
    // record is pinned at running and nothing re-reading the store can ever see a terminal.
    const project = tempProject()
    const disk = createTaskRecordStore(ownedTaskState(project))
    const refusal = Object.assign(new Error("EPERM: operation not permitted, rename"), {
      code: "EPERM",
      syscall: "rename",
      path: join(disk.stateDir, "tasks", "st_x.json.tmp"),
    })
    const store: TaskRecordStore = {
      ...disk,
      transition: (taskId, transition) => {
        if (transition.type === "complete" || transition.type === "fail" || transition.type === "cancel") throw refusal
        return disk.transition(taskId, transition)
      },
    }
    const { manager, inProcess } = makeManager({ project, store })
    const started = await manager.start(baseSpec())
    if (started.kind !== "started") throw new Error("expected started")
    const taskId = started.task_id
    const bound = new AbortController()
    const settled = Promise.race([
      manager.waitFor(taskId),
      new Promise<never>((_, reject) => {
        bound.signal.addEventListener("abort", () => reject(bound.signal.reason), { once: true })
      }),
    ])

    // when
    inProcess.handles.get(taskId)?.settle({ status: "completed", finalResponse: "done" })
    await flush()
    bound.abort(new Error("waitFor never settled after the terminal record write failed"))

    // then
    const record = await settled
    expect(record.status).toBe("error")
    expect(record.error_message).toContain("EPERM: operation not permitted, rename")
    expect(manager.residentTaskIds()).not.toContain(taskId)
    expect(disk.load(taskId)?.status).toBe("running")
  })
})

describe("TaskManager background intent", () => {
  test("#given a foreground child #when promoted to background #then notify_on_terminal round-trips through a store reload", async () => {
    // given
    const { manager, store, project } = makeManager({})
    const started = await manager.start(baseSpec())
    if (started.kind !== "started") throw new Error("expected started")
    const taskId = started.task_id
    expect(store.load(taskId)?.notify_on_terminal).toBe(false)

    // when
    const promoted = manager.promoteToBackground(taskId)

    // then
    expect(promoted).toBe(true)
    const reloaded = createTaskRecordStore(ownedTaskState(project))
    expect(reloaded.load(taskId)?.notify_on_terminal).toBe(true)
    expect(manager.wasBackground(taskId)).toBe(true)
    expect(manager.promoteToBackground(taskId)).toBe(false)
  })

  test("#given a persisted background record #when a fresh manager over the same store is asked #then wasBackground reads the record alone", async () => {
    // given
    const first = makeManager({})
    const started = await first.manager.start(baseSpec({ run_in_background: true }))
    if (started.kind !== "started") throw new Error("expected started")
    const taskId = started.task_id

    // when
    const second = makeManager({ project: first.project })

    // then - the fresh manager never saw the spawn; only the persisted record can answer
    expect(second.manager.wasBackground(taskId)).toBe(true)
  })

  test("#given an unknown task id promoted in memory only #when queried #then wasBackground falls back to the in-memory set", () => {
    // given
    const { manager } = makeManager({})

    // when
    const promoted = manager.promoteToBackground("st_0000ffff")

    // then
    expect(promoted).toBe(true)
    expect(manager.wasBackground("st_0000ffff")).toBe(true)
  })
})

type SettlementCase = {
  readonly name: string
  readonly outcome: RunnerOutcome
  readonly childWritesArtifact: boolean
  readonly status: TaskRecord["status"]
  readonly mergeKind: NonNullable<NonNullable<TaskRecord["isolation"]>["merge_result"]>["kind"]
  readonly artifactInParent: boolean
}

const artifact = { path: "artifact.txt", content: "child artifact\n" }

const settlementCases: readonly SettlementCase[] = [
  {
    name: "an empty completion",
    outcome: { status: "completed", finalResponse: "" },
    childWritesArtifact: true,
    status: "error",
    mergeKind: "retained",
    artifactInParent: false,
  },
  {
    name: "a whitespace-only completion",
    outcome: { status: "completed", finalResponse: " \n\t " },
    childWritesArtifact: true,
    status: "error",
    mergeKind: "retained",
    artifactInParent: false,
  },
  {
    name: "a substantive completion with an artifact",
    outcome: { status: "completed", finalResponse: "  wrote artifact.txt\n" },
    childWritesArtifact: true,
    status: "completed",
    mergeKind: "applied",
    artifactInParent: true,
  },
  {
    name: "a one-word completion with an artifact",
    outcome: { status: "completed", finalResponse: "ok" },
    childWritesArtifact: true,
    status: "completed",
    mergeKind: "applied",
    artifactInParent: true,
  },
  {
    name: "an explicit no-change completion",
    outcome: { status: "completed", finalResponse: "No changes were needed." },
    childWritesArtifact: false,
    status: "completed",
    mergeKind: "no-changes",
    artifactInParent: false,
  },
  {
    name: "a failed turn",
    outcome: { status: "error", failure: { kind: "child-turn-failed", message: "boom" } },
    childWritesArtifact: true,
    status: "error",
    mergeKind: "retained",
    artifactInParent: false,
  },
  {
    name: "an interrupted turn",
    outcome: { status: "interrupted", finalResponse: "partial" },
    childWritesArtifact: true,
    status: "interrupted",
    mergeKind: "retained",
    artifactInParent: false,
  },
]

describe("settlement of an isolated child", () => {
  afterEach(cleanupIsolationProjects)

  test.each(settlementCases)(
    "#given an isolated child #when $name settles #then the terminal state and the merge-back agree",
    async ({ outcome, childWritesArtifact, status, mergeKind, artifactInParent }) => {
      // given
      const fixture = tempGitRepo()
      const runner = new WritingRunner(childWritesArtifact ? [artifact] : [])
      const { manager, store } = makeIsolationManager({ fixture, runner })
      const started = await manager.start(isolatedSpec())
      if (started.kind !== "started") throw new Error("expected started")
      const waiter = manager.waitFor(started.task_id)

      // when
      runner.settle(started.task_id, outcome)
      const record = await waiter

      // then
      const stored = store.load(started.task_id)
      const parentArtifact = join(fixture.repoRoot, artifact.path)
      expect({
        status: record.status,
        storedStatus: stored?.status,
        mergeKind: stored?.isolation?.merge_result?.kind,
        artifactInParent: existsSync(parentArtifact),
      }).toEqual({
        status,
        storedStatus: status,
        mergeKind,
        artifactInParent,
      })
      if (artifactInParent) expect(readFileSync(parentArtifact, "utf8")).toBe(artifact.content)
      if (status === "completed" && outcome.status === "completed")
        expect(stored?.final_response).toBe(outcome.finalResponse)
    },
  )
})
