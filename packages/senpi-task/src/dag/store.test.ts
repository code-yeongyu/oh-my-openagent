// allow: SIZE_OK - acceptance tests keep the crash-safety matrix together and use shared real-directory fixtures.
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Worker } from "node:worker_threads"

import { createDagFileStore, DagJournalCorruptError } from "./store"
import type { DagRunEvent, DagRunId } from "./types"

const cleanupRoots: string[] = []
const runId = "run-1" as DagRunId
const otherRunId = "run-2" as DagRunId

const counts = {
  total: 0,
  pending: 0,
  blocked: 0,
  scheduled: 0,
  running: 0,
  completed: 0,
  failed: 0,
  cancelled: 0,
  skipped: 0,
}

afterEach(() => {
  mock.restore()
  for (const root of cleanupRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function tempProject(): string {
  const directory = fs.mkdtempSync(join(tmpdir(), "senpi-dag-store-"))
  cleanupRoots.push(directory)
  const dagRoot = join(directory, ".omo", "senpi-task", "dag")
  for (const name of ["keys", "runs", "events", "results", "locks"]) {
    fs.mkdirSync(join(dagRoot, name), { recursive: true })
  }
  fs.writeFileSync(join(directory, ".omo", "senpi-task", ".in-project"), "")
  return directory
}

function event(seq: number, input: Partial<DagRunEvent> = {}): DagRunEvent {
  return {
    schemaVersion: 1,
    runId,
    seq,
    at: `2026-01-01T00:00:${String(seq).padStart(2, "0")}.000Z`,
    lane: "boundary",
    type: "dag.run.started",
    generation: seq,
    ...input,
  } as DagRunEvent
}

function checkpoint(
  input: {
    readonly id?: DagRunId
    readonly status?: "running" | "completed"
    readonly completedAt?: string
    readonly taskId?: string
  } = {},
) {
  return {
    schemaVersion: 1,
    runId: input.id ?? runId,
    runKey: `key-${input.id ?? runId}`,
    parentSessionId: "parent-session",
    status: input.status ?? "running",
    ...(input.completedAt === undefined ? {} : { completedAt: input.completedAt }),
    nodes: input.taskId === undefined ? [] : [{ taskId: input.taskId }],
  }
}

// Mirrors LOCK_WAIT_TIMEOUT_MS in store.ts; the handoff test asserts the wait exceeded it in total.
const LOCK_WAIT_TIMEOUT_MS_FOR_TEST = 30_000
// One step of an injected clock that already crosses the lock-wait ceiling.
const PAST_LOCK_WAIT_MS = LOCK_WAIT_TIMEOUT_MS_FOR_TEST + 1

describe("createDagFileStore event WAL", () => {
  test("#given five durable events #when reading two at a time #then sinceSeq is exclusive and hasMore flips", () => {
    // given
    const store = createDagFileStore({ project_dir: tempProject() })
    for (let seq = 1; seq <= 5; seq += 1) store.appendEvent(event(seq))

    // when
    const first = store.readEvents(runId, 0, { limit: 2 })
    const second = store.readEvents(runId, first.nextSinceSeq, { limit: 2 })
    const third = store.readEvents(runId, second.nextSinceSeq, { limit: 2 })

    // then
    expect(first.events.map(({ seq }) => seq)).toEqual([1, 2])
    expect(first).toMatchObject({ nextSinceSeq: 2, headSeq: 5, hasMore: true })
    expect(second.events.map(({ seq }) => seq)).toEqual([3, 4])
    expect(second).toMatchObject({ nextSinceSeq: 4, headSeq: 5, hasMore: true })
    expect(third.events.map(({ seq }) => seq)).toEqual([5])
    expect(third).toMatchObject({ nextSinceSeq: 5, headSeq: 5, hasMore: false })
  })

  test("#given mixed events beyond a catch-up boundary #when filtering a bounded page #then lane type and throughSeq all apply", () => {
    // given
    const store = createDagFileStore({ project_dir: tempProject() })
    store.appendEvent(event(1))
    store.appendEvent(event(2, { lane: "activity" }))
    store.appendEvent(event(3, { type: "dag.run.completed", counts }))
    store.appendEvent(event(4, { type: "dag.run.completed", counts }))

    // when
    const page = store.readEvents(runId, 1, {
      limit: 10,
      lane: "boundary",
      types: ["dag.run.completed"],
      throughSeq: 3,
    })

    // then
    expect(page.events.map(({ seq }) => seq)).toEqual([3])
    expect(page).toMatchObject({ nextSinceSeq: 3, headSeq: 4, hasMore: false })
  })

  test("#given an existing event seq #when a distinct event reuses it #then the WAL rejects the duplicate", () => {
    // given
    const store = createDagFileStore({ project_dir: tempProject() })
    store.appendEvent(event(1))

    // when
    const appendDuplicate = () => store.appendEvent(event(1, { generation: 2 }))

    // then
    expect(appendDuplicate).toThrow("DAG event seq must be strictly increasing")
    expect(store.readEvents(runId, 0, { limit: 10 }).events).toHaveLength(1)
  })

  test("#given default store durability #when one event is appended #then the WAL descriptor is fsynced", () => {
    // given
    const store = createDagFileStore({ project_dir: tempProject() })
    const fsync = spyOn(fs, "fsyncSync")

    // when
    store.appendEvent(event(1))

    // then
    expect(fsync).toHaveBeenCalledTimes(1)
  })

  test("#given fsync is disabled #when WAL, lock, and checkpoint writes run #then ordering remains without durability barriers", () => {
    // given
    const store = createDagFileStore({ project_dir: tempProject() }, { fsync: false })
    const fsync = spyOn(fs, "fsyncSync")

    // when
    store.withRunLock(runId, () => {
      store.appendEvent(event(1))
      store.writeCheckpoint(runId, { schemaVersion: 1, runId, checkpointSeq: 1 })
    })

    // then
    expect(fsync).not.toHaveBeenCalled()
    expect(store.readEvents(runId, 0, { limit: 10 }).events.map(({ seq }) => seq)).toEqual([1])
    expect(store.readCheckpoint<{ checkpointSeq: number }>(runId)?.checkpointSeq).toBe(1)
  })

  test("#given a WAL ending in a torn fragment #when a new store opens #then valid events remain and the tail is diagnosed and discarded", () => {
    // given
    const project = tempProject()
    const writer = createDagFileStore({ project_dir: project })
    writer.appendEvent(event(1))
    writer.appendEvent(event(2))
    fs.appendFileSync(writer.paths.event(runId), '{"schemaVersion":1,"runId":"run-1","seq":3')

    // when
    const recovered = createDagFileStore({ project_dir: project })
    const page = recovered.readEvents(runId, 0, { limit: 10 })

    // then
    expect(page.events.map(({ seq }) => seq)).toEqual([1, 2])
    expect(recovered.diagnostics()).toEqual([expect.objectContaining({ kind: "event_log_recovered", runId })])
    expect(fs.readFileSync(recovered.paths.event(runId), "utf8")).toEndWith("\n")
  })

  test("#given a future-schema event file #when a store opens #then it fails closed with a journal_corrupt diagnostic", () => {
    // given
    const project = tempProject()
    const seeded = createDagFileStore({ project_dir: project })
    fs.writeFileSync(seeded.paths.event(runId), `${JSON.stringify({ ...event(1), schemaVersion: 2 })}\n`)

    // when
    const open = () => createDagFileStore({ project_dir: project })

    // then
    expect(open).toThrow(DagJournalCorruptError)
    try {
      open()
    } catch (error) {
      expect((error as DagJournalCorruptError).diagnostic).toMatchObject({
        kind: "journal_corrupt",
        runId,
      })
    }
  })
})

describe("createDagFileStore checkpoints and layout", () => {
  test("#given POSIX checkpoint persistence #when an existing checkpoint is replaced #then readers see the old complete file until rename and both file and directory are fsynced", () => {
    // given
    const options = { isProcessAlive: () => true, platform: "darwin" as const }
    const store = createDagFileStore({ project_dir: tempProject() }, options)
    fs.writeFileSync(store.paths.run(runId), JSON.stringify({ schemaVersion: 1, runId, generation: 1 }))
    const realRename = fs.renameSync
    const observedBeforeRename: unknown[] = []
    const durabilityOrder: string[] = []
    const fsync = spyOn(fs, "fsyncSync").mockImplementation(() => {
      durabilityOrder.push("fsync")
    })
    spyOn(fs, "renameSync").mockImplementation((from, to) => {
      durabilityOrder.push("rename")
      observedBeforeRename.push(JSON.parse(fs.readFileSync(to, "utf8")) as unknown)
      realRename(from, to)
    })

    // when
    store.writeCheckpoint(runId, { schemaVersion: 1, runId, generation: 2 })

    // then
    expect(observedBeforeRename).toEqual([{ schemaVersion: 1, runId, generation: 1 }])
    expect(store.readCheckpoint<{ generation: number }>(runId)?.generation).toBe(2)
    expect(fsync).toHaveBeenCalledTimes(2)
    expect(durabilityOrder).toEqual(["fsync", "rename", "fsync"])
  })

  test("#given Windows checkpoint persistence #when directory fsync would fail with EPERM #then the atomic checkpoint still succeeds", () => {
    // given
    const options = { isProcessAlive: () => true, platform: "win32" as const }
    const store = createDagFileStore({ project_dir: tempProject() }, options)
    const fsync = spyOn(fs, "fsyncSync")
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {
        const error = new Error("operation not permitted")
        Object.assign(error, { code: "EPERM" })
        throw error
      })

    // when
    const write = () => store.writeCheckpoint(runId, { schemaVersion: 1, runId, generation: 1 })

    // then
    expect(write).not.toThrow()
    expect(fsync).toHaveBeenCalledTimes(1)
    expect(store.readCheckpoint<{ generation: number }>(runId)?.generation).toBe(1)
  })

  test("#given a future-schema checkpoint #when it is opened #then it fails closed with a journal_corrupt diagnostic", () => {
    // given
    const store = createDagFileStore({ project_dir: tempProject() })
    fs.writeFileSync(store.paths.run(runId), JSON.stringify({ schemaVersion: 2, runId }))

    // when
    const read = () => store.readCheckpoint(runId)

    // then
    expect(read).toThrow(DagJournalCorruptError)
    try {
      read()
    } catch (error) {
      expect((error as DagJournalCorruptError).diagnostic).toMatchObject({
        kind: "journal_corrupt",
        runId,
      })
    }
  })

  test("#given an existing node result #when it is replaced #then readers see the old complete file until rename and both file and directory are fsynced", () => {
    // given
    const options = { isProcessAlive: () => true, platform: "linux" as const }
    const store = createDagFileStore({ project_dir: tempProject() }, options)
    const realRename = fs.renameSync
    const observedBeforeRename: string[] = []
    const durabilityOrder: string[] = []
    const fsync = spyOn(fs, "fsyncSync").mockImplementation(() => {
      durabilityOrder.push("fsync")
    })
    spyOn(fs, "renameSync").mockImplementation((from, to) => {
      durabilityOrder.push("rename")
      if (fs.existsSync(to)) observedBeforeRename.push(fs.readFileSync(to, "utf8"))
      realRename(from, to)
    })
    store.writeResult(runId, "node-a", "old result")
    observedBeforeRename.length = 0
    durabilityOrder.length = 0
    fsync.mockClear()

    // when
    store.writeResult(runId, "node-a", "new result")

    // then
    expect(observedBeforeRename).toEqual(["old result"])
    expect(store.readResult(runId, "node-a")).toBe("new result")
    expect(fsync).toHaveBeenCalledTimes(2)
    expect(durabilityOrder).toEqual(["fsync", "rename", "fsync"])
  })

  test("#given a one-run session limit #when a second run checkpoint is created #then the configured limit rejects it without an orphan", () => {
    // given
    const store = createDagFileStore({
      project_dir: tempProject(),
      task: { dag: { max_runs_per_session: 1 } },
    })
    store.writeCheckpoint(runId, checkpoint())

    // when
    const writeSecond = () => store.writeCheckpoint(otherRunId, checkpoint({ id: otherRunId }))

    // then
    expect(writeSecond).toThrow("DAG session run limit reached: 1")
    expect(store.readCheckpoint(otherRunId)).toBeNull()
    expect(fs.readdirSync(store.paths.runs)).toEqual([`${runId}.json`])
  })

  test("#given the session limit is filled by finished runs #when another run checkpoint is created #then it is admitted because only active runs count", () => {
    // given
    const store = createDagFileStore({ project_dir: tempProject(), task: { dag: { max_runs_per_session: 16 } } })
    const finished = ["completed", "failed", "cancelled"] as const
    for (let index = 0; index < 16; index += 1) {
      const id = `finished-${index}` as DagRunId
      store.writeCheckpoint(id, { ...checkpoint({ id }), status: finished[index % finished.length] })
    }

    // when
    store.writeCheckpoint(otherRunId, checkpoint({ id: otherRunId }))

    // then
    expect(store.readCheckpoint(otherRunId)).toMatchObject({ status: "running" })
  })

  test("#given the session limit is filled by active runs #when another run checkpoint is created #then it is refused with the way out", () => {
    // given
    const store = createDagFileStore({ project_dir: tempProject(), task: { dag: { max_runs_per_session: 16 } } })
    const active = ["pending", "running", "paused"] as const
    for (let index = 0; index < 16; index += 1) {
      const id = `active-${index}` as DagRunId
      store.writeCheckpoint(id, { ...checkpoint({ id }), status: active[index % active.length] })
    }

    // when
    const writeNext = () => store.writeCheckpoint(otherRunId, checkpoint({ id: otherRunId }))

    // then
    expect(writeNext).toThrow("DAG session run limit reached: 16 runs are active")
    expect(writeNext).toThrow("task.dag.max_runs_per_session")
    expect(store.readCheckpoint(otherRunId)).toBeNull()
  })

  test("#given 15 active and several finished runs #when two more runs are written one after the other #then only the first is admitted", () => {
    // given
    const store = createDagFileStore({ project_dir: tempProject(), task: { dag: { max_runs_per_session: 16 } } })
    for (let index = 0; index < 15; index += 1) {
      const id = `active-${index}` as DagRunId
      store.writeCheckpoint(id, checkpoint({ id }))
    }
    for (let index = 0; index < 5; index += 1) {
      const id = `done-${index}` as DagRunId
      store.writeCheckpoint(id, checkpoint({ id, status: "completed", completedAt: new Date().toISOString() }))
    }
    const thirdId = "third-run" as DagRunId

    // when
    store.writeCheckpoint(otherRunId, checkpoint({ id: otherRunId }))
    const writeThird = () => store.writeCheckpoint(thirdId, checkpoint({ id: thirdId }))

    // then
    expect(store.readCheckpoint(otherRunId)).toMatchObject({ status: "running" })
    expect(writeThird).toThrow("DAG session run limit reached: 16")
    expect(store.readCheckpoint(thirdId)).toBeNull()
  })

  test("#given a parent session and run key #when writing the key #then its filename is the exact nul-delimited sha256", () => {
    // given
    const store = createDagFileStore({ project_dir: tempProject() })
    const parentSessionId = "parent/session"
    const runKey = "release-plan"
    const expectedHash = createHash("sha256").update(`${parentSessionId}\0${runKey}`).digest("hex")

    // when
    const path = store.writeKey({ schemaVersion: 1, parentSessionId, runKey, runId })

    // then
    expect(path).toBe(join(store.paths.keys, `${expectedHash}.json`))
    expect(store.readKey(parentSessionId, runKey)?.runId).toBe(runId)
  })
})

describe("createDagFileStore locks and retention", () => {
  test("#given a lock held by a dead pid #when the run lock is acquired #then the stale lock is reclaimed", () => {
    // given
    const store = createDagFileStore({ project_dir: tempProject() }, { isProcessAlive: () => false })
    fs.writeFileSync(store.paths.runLock(runId), JSON.stringify({ hostPid: 2_147_483_647 }))
    let entered = false

    // when
    store.withRunLock(runId, () => {
      entered = true
      expect(fs.existsSync(store.paths.runLock(runId))).toBe(true)
    })

    // then
    expect(entered).toBe(true)
    expect(fs.existsSync(store.paths.runLock(runId))).toBe(false)
  })

  test("#given Windows lock publication #when hard links are rejected with EPERM #then the lock is still acquired and released", () => {
    // given
    const store = createDagFileStore(
      { project_dir: tempProject() },
      { isProcessAlive: () => true, platform: "win32" as const },
    )
    const realLink = fs.linkSync
    spyOn(fs, "linkSync").mockImplementation((from, to) => {
      if (typeof to === "string" && to === store.paths.runLock(runId)) {
        const error = new Error("operation not permitted")
        Object.assign(error, { code: "EPERM" })
        throw error
      }
      realLink(from, to)
    })
    let entered = false

    // when
    const acquire = () =>
      store.withRunLock(runId, () => {
        entered = true
        expect(fs.existsSync(store.paths.runLock(runId))).toBe(true)
      })

    // then
    expect(acquire).not.toThrow()
    expect(entered).toBe(true)
    expect(fs.existsSync(store.paths.runLock(runId))).toBe(false)
  })

  test("#given a Windows lock already held by a live process #when a second acquirer races #then it observes the holder instead of crashing", () => {
    // given
    const holderPid = 424_242
    // The clock advances past the lock-wait ceiling so the contention path terminates instead of
    // spinning: this asserts the loser OBSERVES a live holder, never that it crashes on raw EPERM.
    let clock = 0
    const store = createDagFileStore(
      { project_dir: tempProject() },
      {
        isProcessAlive: (pid: number) => pid === holderPid,
        platform: "win32" as const,
        now: () => {
          clock += PAST_LOCK_WAIT_MS
          return clock
        },
      },
    )
    fs.writeFileSync(store.paths.runLock(runId), JSON.stringify({ hostPid: holderPid, owner: "live" }))
    spyOn(fs, "linkSync").mockImplementation(() => {
      const error = new Error("operation not permitted")
      Object.assign(error, { code: "EPERM" })
      throw error
    })

    // when
    const acquire = () => store.withRunLock(runId, () => undefined)

    // then
    expect(acquire).toThrow(/Timed out acquiring DAG lock/)
  })

  test("#given a concurrent observer watches stale reclamation #when ownership changes #then the canonical lock path is never vacant", () => {
    // given
    const store = createDagFileStore({ project_dir: tempProject() }, { isProcessAlive: () => false })
    fs.writeFileSync(store.paths.runLock(runId), JSON.stringify({ hostPid: 2_147_483_647, token: "stale" }))
    const signal = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 2))
    const observer = new Worker(
      `
      const { existsSync } = require("node:fs")
      const { workerData } = require("node:worker_threads")
      const signal = new Int32Array(workerData.signal)
      for (;;) {
        while (Atomics.load(signal, 0) === 0) Atomics.wait(signal, 0, 0)
        if (Atomics.load(signal, 0) === 3) break
        Atomics.store(signal, 1, existsSync(workerData.path) ? 1 : 0)
        Atomics.store(signal, 0, 2)
        Atomics.notify(signal, 0)
        while (Atomics.load(signal, 0) === 2) Atomics.wait(signal, 0, 2)
      }
    `,
      {
        eval: true,
        workerData: { path: store.paths.runLock(runId), signal: signal.buffer },
      },
    )
    const observedPresence: boolean[] = []
    const observe = () => {
      Atomics.store(signal, 0, 1)
      Atomics.notify(signal, 0)
      while (Atomics.load(signal, 0) !== 2) {
        if (Atomics.wait(signal, 0, 1, 1_000) === "timed-out") throw new Error("lock observer timed out")
      }
      observedPresence.push(Atomics.load(signal, 1) === 1)
      Atomics.store(signal, 0, 0)
      Atomics.notify(signal, 0)
    }
    const realRename = fs.renameSync
    let observingReclamation = true
    spyOn(fs, "renameSync").mockImplementation((from, to) => {
      realRename(from, to)
      if (observingReclamation && (from === store.paths.runLock(runId) || to === store.paths.runLock(runId))) observe()
    })

    // when
    store.withRunLock(runId, () => {
      observe()
      observingReclamation = false
    })
    Atomics.store(signal, 0, 3)
    Atomics.notify(signal, 0)
    void observer.terminate()

    // then
    expect(observedPresence.length).toBeGreaterThan(0)
    expect(observedPresence).not.toContain(false)
  })

  test("#given two reclaimers validate one stale holder #when they contend at publication #then reclamation stays exclusive", () => {
    // given
    const project = tempProject()
    const stalePid = 101
    const contenderPid = 303
    let reclaimerClock = 0
    let contenderClock = 0
    const isProcessAlive = (pid: number) => pid === process.pid || pid === contenderPid
    const reclaimer = createDagFileStore(
      { project_dir: project },
      {
        now: () => {
          reclaimerClock += PAST_LOCK_WAIT_MS
          return reclaimerClock
        },
        isProcessAlive,
      },
    )
    const contender = createDagFileStore(
      { project_dir: project },
      {
        now: () => {
          contenderClock += PAST_LOCK_WAIT_MS
          return contenderClock
        },
        isProcessAlive,
      },
    )
    const canonical = reclaimer.paths.runLock(runId)
    const stale = JSON.stringify({ hostPid: stalePid, owner: "stale" })
    const contenderHolder = JSON.stringify({ hostPid: contenderPid, owner: "contender" })
    fs.writeFileSync(canonical, stale)
    const realRename = fs.renameSync
    let probingPublication = false
    let publicationProbed = false
    let contenderEntered = false
    let contenderLive = false
    let vacancyObserved = false
    let restoreOverwroteContender = false
    let overlappingLiveHoldersPossible = false
    spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (
        !probingPublication &&
        !publicationProbed &&
        typeof from === "string" &&
        from.endsWith(".successor") &&
        to === canonical
      ) {
        probingPublication = true
        publicationProbed = true
        try {
          contender.withRunLock(runId, () => {
            contenderEntered = true
            contenderLive = true
            fs.writeFileSync(canonical, contenderHolder)
          })
        } catch (error) {
          if (!(error instanceof Error) || !error.message.includes("Timed out acquiring DAG lock")) throw error
        }
        vacancyObserved ||= !fs.existsSync(canonical)
        realRename(from, to)
        restoreOverwroteContender ||= contenderLive
        probingPublication = false
        return
      }
      realRename(from, to)
    })

    // when
    reclaimer.withRunLock(runId, () => {
      overlappingLiveHoldersPossible ||= contenderLive
    })
    if (!contenderEntered) {
      contender.withRunLock(runId, () => {
        contenderEntered = true
        contenderLive = true
        fs.writeFileSync(canonical, contenderHolder)
      })
    }
    const finalHolder = fs.existsSync(canonical)
      ? (JSON.parse(fs.readFileSync(canonical, "utf8")) as { readonly owner?: string })
      : undefined

    // then
    expect(publicationProbed).toBe(true)
    expect({
      vacancyObserved,
      contenderSurvived: finalHolder?.owner === "contender",
      restoreOverwroteContender,
      overlappingLiveHoldersPossible,
    }).toEqual({
      vacancyObserved: false,
      contenderSurvived: true,
      restoreOverwroteContender: false,
      overlappingLiveHoldersPossible: false,
    })
  })

  test("#given a second reclaimer observes sentinel initialization #when the first is preempted after open #then no ownerless sentinel is visible", () => {
    // given
    const project = tempProject()
    const isProcessAlive = (pid: number) => pid === process.pid
    const first = createDagFileStore({ project_dir: project }, { isProcessAlive })
    const second = createDagFileStore({ project_dir: project }, { isProcessAlive })
    const canonical = first.paths.runLock(runId)
    const reclaimSentinel = `${canonical}.reclaim`
    fs.writeFileSync(canonical, JSON.stringify({ hostPid: 101, token: "stale-holder" }))
    const realOpen = fs.openSync
    const realLink = fs.linkSync
    let preempted = false
    let secondReclaimerEntered = false
    let sentinelAbsentDuringInitialization = false
    let ownerlessSentinelObserved = false
    let publishedSentinelHadOwnerRecord = false
    spyOn(fs, "linkSync").mockImplementation((existingPath, newPath) => {
      realLink(existingPath, newPath)
      if (newPath !== reclaimSentinel) return
      const value = JSON.parse(fs.readFileSync(reclaimSentinel, "utf8")) as unknown
      publishedSentinelHadOwnerRecord =
        typeof value === "object" &&
        value !== null &&
        "hostPid" in value &&
        typeof value.hostPid === "number" &&
        "token" in value &&
        typeof value.token === "string"
    })
    spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
      const fd = realOpen(path, flags, mode)
      if (preempted || flags !== "wx" || typeof path !== "string" || !path.startsWith(reclaimSentinel)) return fd
      preempted = true
      sentinelAbsentDuringInitialization = !fs.existsSync(reclaimSentinel)
      if (!sentinelAbsentDuringInitialization) {
        const content = fs.readFileSync(reclaimSentinel, "utf8")
        try {
          const value = JSON.parse(content) as unknown
          ownerlessSentinelObserved =
            typeof value !== "object" ||
            value === null ||
            !("hostPid" in value) ||
            typeof value.hostPid !== "number" ||
            !("token" in value) ||
            typeof value.token !== "string"
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error
          ownerlessSentinelObserved = true
        }
      }
      second.withRunLock(runId, () => {
        secondReclaimerEntered = true
      })
      return fd
    })

    // when
    first.withRunLock(runId, () => {})

    // then
    expect({
      preempted,
      secondReclaimerEntered,
      sentinelAbsentDuringInitialization,
      ownerlessSentinelObserved,
      publishedSentinelHadOwnerRecord,
    }).toEqual({
      preempted: true,
      secondReclaimerEntered: true,
      sentinelAbsentDuringInitialization: true,
      ownerlessSentinelObserved: false,
      publishedSentinelHadOwnerRecord: true,
    })
  })

  test("#given a nested reclaimer wins and releases while the first is paused #when the first's reclaim finds the lock already free after the contention budget elapsed #then it acquires instead of timing out", () => {
    // given - the exact shape that failed on windows-latest under --parallel: the first reclaimer is
    // preempted mid-reclaim, a second reclaimer takes and releases the lock, and by the time the first
    // resumes, more than LOCK_WAIT_TIMEOUT_MS of wall clock has passed on its own reclaim I/O. The lock
    // is FREE at that point; finding it free is progress, not contention, so it must not be a timeout.
    const project = tempProject()
    let clock = 1_000_000
    const now = () => clock
    const isProcessAlive = (pid: number) => pid === process.pid
    const first = createDagFileStore({ project_dir: project }, { isProcessAlive, now })
    const second = createDagFileStore({ project_dir: project }, { isProcessAlive, now })
    const canonical = first.paths.runLock(runId)
    const reclaimSentinel = `${canonical}.reclaim`
    fs.writeFileSync(canonical, JSON.stringify({ hostPid: 101, token: "stale-holder" }))
    const realOpen = fs.openSync
    let preempted = false
    let secondReclaimerEntered = false
    spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
      const fd = realOpen(path, flags, mode)
      if (preempted || flags !== "wx" || typeof path !== "string" || !path.startsWith(reclaimSentinel)) return fd
      preempted = true
      second.withRunLock(runId, () => {
        secondReclaimerEntered = true
      })
      // the first reclaimer's remaining I/O is slow on the loaded host
      clock += LOCK_WAIT_TIMEOUT_MS_FOR_TEST + 500
      return fd
    })

    // when
    let firstEntered = false
    first.withRunLock(runId, () => {
      firstEntered = true
    })

    // then
    expect({ preempted, secondReclaimerEntered, firstEntered }).toEqual({
      preempted: true,
      secondReclaimerEntered: true,
      firstEntered: true,
    })
    expect(fs.existsSync(canonical)).toBe(false)
  })

  test("#given two live holders hand the lock over back to back #when each holds for less than the budget but together they exceed it #then the waiter acquires because the budget restarts per holder", () => {
    // given - the deadline must bound time stalled behind ONE holder. Holder A (alive) keeps us out
    // for 80% of the budget, then hands off to holder B (alive) for another 80%. Neither stalls us
    // past the budget on its own; a wall-clock deadline would throw at B's second poll.
    const pollCost = LOCK_WAIT_TIMEOUT_MS_FOR_TEST * 0.4
    const project = tempProject()
    let clock = 5_000_000
    const now = () => clock
    const holderA = { hostPid: 4001, token: "holder-a" }
    const holderB = { hostPid: 4002, token: "holder-b" }
    const alive = new Set([process.pid, holderA.hostPid, holderB.hostPid])
    const store = createDagFileStore({ project_dir: project }, { isProcessAlive: (pid) => alive.has(pid), now })
    const canonical = store.paths.runLock(runId)
    fs.writeFileSync(canonical, JSON.stringify(holderA))
    const realRead = fs.readFileSync
    let polls = 0
    spyOn(fs, "readFileSync").mockImplementation(((path: fs.PathOrFileDescriptor, options?: unknown) => {
      const content = realRead(path, options as never)
      if (path !== canonical) return content
      polls += 1
      // each poll of the canonical lock costs 40% of the budget on this slow host
      clock += pollCost
      // after two polls A releases and B takes over; after two more, B releases
      if (polls === 2) fs.writeFileSync(canonical, JSON.stringify(holderB))
      if (polls === 4) fs.rmSync(canonical, { force: true })
      return content
    }) as typeof fs.readFileSync)

    // when
    let entered = false
    store.withRunLock(runId, () => {
      entered = true
    })

    // then
    expect(entered).toBe(true)
    expect(polls).toBeGreaterThanOrEqual(4)
    expect(clock - 5_000_000).toBeGreaterThanOrEqual(LOCK_WAIT_TIMEOUT_MS_FOR_TEST + pollCost)
  })

  test("#given one live holder whose fsynced writes stall for seconds on a starved host #when it releases #then the waiter acquires instead of timing out", () => {
    // given - the losing side of a same-key dag start (#9306, #14095): the winner is alive and progressing, but a
    // loaded runner stalls its checkpoint, key and WAL writes for seconds. Each poll of the lock observes 2 s pass.
    const project = tempProject()
    let clock = 7_000_000
    const holder = { hostPid: 4101, token: "slow-live-holder" }
    const store = createDagFileStore(
      { project_dir: project },
      { isProcessAlive: (pid) => pid === process.pid || pid === holder.hostPid, now: () => clock },
    )
    const canonical = store.paths.runLock(runId)
    fs.writeFileSync(canonical, JSON.stringify(holder))
    const realRead = fs.readFileSync
    let polls = 0
    spyOn(fs, "readFileSync").mockImplementation(((path: fs.PathOrFileDescriptor, options?: unknown) => {
      const content = realRead(path, options as never)
      if (path !== canonical) return content
      polls += 1
      clock += 2_000
      if (polls === 3) fs.rmSync(canonical, { force: true })
      return content
    }) as typeof fs.readFileSync)

    // when
    let entered = false
    store.withRunLock(runId, () => {
      entered = true
    })

    // then
    expect(entered).toBe(true)
    expect(clock - 7_000_000).toBeGreaterThanOrEqual(6_000)
  })

  test("#given a crashed reclaimer left its sentinel #when another process reclaims the stale holder #then the sentinel cannot wedge acquisition", () => {
    // given
    const store = createDagFileStore({ project_dir: tempProject() }, { isProcessAlive: () => false })
    const canonical = store.paths.runLock(runId)
    const reclaimSentinel = `${canonical}.reclaim`
    fs.writeFileSync(canonical, JSON.stringify({ hostPid: 101, token: "stale-holder" }))
    fs.writeFileSync(reclaimSentinel, JSON.stringify({ hostPid: 202, token: "crashed-reclaimer" }))
    let entered = false

    // when
    store.withRunLock(runId, () => {
      entered = true
    })

    // then
    expect(entered).toBe(true)
    expect(fs.existsSync(reclaimSentinel)).toBe(false)
  })

  test("#given a crashed reclaimer left its sentinel #when Windows briefly refuses the sentinel quarantine rename #then the stale sentinel still cannot wedge or crash acquisition", () => {
    // given - the shape behind the windows-latest flake: the runner's antivirus or search indexer
    // briefly holds the sentinel open, so the quarantining rename is refused with EPERM (a sharing
    // violation POSIX rename does not have) while both recorded holder pids are dead. The refusal
    // must be retried, not crash the reclaim and not wedge acquisition until the stall budget.
    const store = createDagFileStore({ project_dir: tempProject() }, { isProcessAlive: () => false })
    const canonical = store.paths.runLock(runId)
    const reclaimSentinel = `${canonical}.reclaim`
    fs.writeFileSync(canonical, JSON.stringify({ hostPid: 101, token: "stale-holder" }))
    fs.writeFileSync(reclaimSentinel, JSON.stringify({ hostPid: 202, token: "crashed-reclaimer" }))
    const realRename = fs.renameSync
    let refusals = 0
    spyOn(fs, "renameSync").mockImplementation((from: fs.PathLike, to: fs.PathLike) => {
      if (from === reclaimSentinel && refusals < 2) {
        refusals += 1
        const error = new Error("operation not permitted")
        Object.assign(error, { code: "EPERM" })
        throw error
      }
      realRename(from, to)
    })
    let entered = false

    // when
    store.withRunLock(runId, () => {
      entered = true
    })

    // then
    expect(entered).toBe(true)
    expect(refusals).toBe(2)
    expect(fs.existsSync(reclaimSentinel)).toBe(false)
  })

  test("#given a crashed reclaimer left its sentinel on a slow host #when clearing it spans stall budgets of lock reads #then acquisition observes the sentinel's disappearance rather than the clock", () => {
    // given - the other half of the windows-latest flake: every read of the lock files is slowed by
    // the runner's antivirus, so clearing the sentinel costs more than LOCK_WAIT_TIMEOUT_MS of
    // observed I/O even though nothing waits on a live holder. A peer also wins the republished
    // mutex once, so the clear is observed across two acquisition passes; the budget must follow
    // that state transition instead of expiring mid-reclaim.
    let clock = 1_000_000
    const store = createDagFileStore({ project_dir: tempProject() }, { isProcessAlive: () => false, now: () => clock })
    const canonical = store.paths.runLock(runId)
    const reclaimSentinel = `${canonical}.reclaim`
    fs.writeFileSync(canonical, JSON.stringify({ hostPid: 101, token: "stale-holder" }))
    fs.writeFileSync(reclaimSentinel, JSON.stringify({ hostPid: 202, token: "crashed-reclaimer" }))
    const realRead = fs.readFileSync
    spyOn(fs, "readFileSync").mockImplementation(((path: fs.PathOrFileDescriptor, options?: unknown) => {
      if (typeof path === "string" && (path === canonical || path === reclaimSentinel))
        clock += LOCK_WAIT_TIMEOUT_MS_FOR_TEST * 0.6
      return realRead(path, options as never)
    }) as typeof fs.readFileSync)
    const realLink = fs.linkSync
    let republishLost = false
    spyOn(fs, "linkSync").mockImplementation((from: fs.PathLike, to: fs.PathLike) => {
      if (to === reclaimSentinel && !republishLost && !fs.existsSync(reclaimSentinel)) {
        republishLost = true
        const error = new Error("file already exists")
        Object.assign(error, { code: "EEXIST" })
        throw error
      }
      realLink(from, to)
    })
    let entered = false

    // when
    store.withRunLock(runId, () => {
      entered = true
    })

    // then
    expect(entered).toBe(true)
    expect(republishLost).toBe(true)
    expect(fs.existsSync(reclaimSentinel)).toBe(false)
  })

  test("#given a contender probes every reclamation transition #when a stale lock is replaced #then only the reclaimer concludes it holds the lock", () => {
    // given
    const project = tempProject()
    const reclaimer = createDagFileStore({ project_dir: project }, { isProcessAlive: () => false })
    let contenderClock = 0
    const contender = createDagFileStore(
      { project_dir: project },
      {
        now: () => {
          contenderClock += PAST_LOCK_WAIT_MS
          return contenderClock
        },
        isProcessAlive: () => true,
      },
    )
    fs.writeFileSync(reclaimer.paths.runLock(runId), JSON.stringify({ hostPid: 2_147_483_647, token: "stale" }))
    const realRename = fs.renameSync
    let probed = false
    let contenderEntered = false
    let contenderRejected = false
    let reclaimerEntered = false
    spyOn(fs, "renameSync").mockImplementation((from, to) => {
      realRename(from, to)
      if (
        !probed &&
        !reclaimerEntered &&
        (from === reclaimer.paths.runLock(runId) || to === reclaimer.paths.runLock(runId))
      ) {
        probed = true
        try {
          contender.withRunLock(runId, () => {
            contenderEntered = true
          })
        } catch (error) {
          contenderRejected = error instanceof Error && error.message.includes("Timed out acquiring DAG lock")
        }
      }
    })

    // when
    reclaimer.withRunLock(runId, () => {
      reclaimerEntered = true
    })

    // then
    expect(probed).toBe(true)
    expect(reclaimerEntered).toBe(true)
    expect(contenderRejected).toBe(true)
    expect(contenderEntered).toBe(false)
  })

  test("#given a fresh holder acquires between stale inspection and removal #when the run lock retries #then the fresh lock survives and the reclaimer never enters", () => {
    // given
    const project = tempProject()
    let clock = 0
    const stalePid = 101
    const freshPid = 202
    let replaced = false
    const store = createDagFileStore(
      { project_dir: project },
      {
        now: () => {
          clock += PAST_LOCK_WAIT_MS
          return clock
        },
        isProcessAlive: (pid) => pid === freshPid,
      },
    )
    const stale = JSON.stringify({ hostPid: stalePid, owner: "stale" })
    const fresh = JSON.stringify({ hostPid: freshPid, owner: "fresh" })
    fs.writeFileSync(store.paths.runLock(runId), stale)
    const realOpen = fs.openSync
    spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
      const fd = realOpen(path, flags, mode)
      if (!replaced && typeof path === "string" && path.endsWith(".successor")) {
        replaced = true
        fs.writeFileSync(store.paths.runLock(runId), fresh)
      }
      return fd
    })
    let entered = false

    // when
    const acquire = () =>
      store.withRunLock(runId, () => {
        entered = true
      })

    // then
    expect(acquire).toThrow(`Timed out acquiring DAG lock: ${store.paths.runLock(runId)}`)
    expect(replaced).toBe(true)
    expect(entered).toBe(false)
    expect(fs.readFileSync(store.paths.runLock(runId), "utf8")).toBe(fresh)
  })

  test("#given a contender replaces the observed stale holder before atomic takeover #when validation runs #then the contender wins and the reclaimer never enters", () => {
    // given
    const project = tempProject()
    let clock = 0
    const stalePid = 101
    const freshPid = 202
    const contenderPid = 303
    let successorPrepared = false
    const store = createDagFileStore(
      { project_dir: project },
      {
        now: () => {
          clock += PAST_LOCK_WAIT_MS
          return clock
        },
        isProcessAlive: (pid) => pid === freshPid || pid === contenderPid,
      },
    )
    const stale = JSON.stringify({ hostPid: stalePid, owner: "stale" })
    const fresh = JSON.stringify({ hostPid: freshPid, owner: "fresh-before-quarantine" })
    const contender = JSON.stringify({ hostPid: contenderPid, owner: "contender" })
    fs.writeFileSync(store.paths.runLock(runId), stale)
    const realOpen = fs.openSync
    spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
      const fd = realOpen(path, flags, mode)
      if (!successorPrepared && typeof path === "string" && path.endsWith(".successor")) {
        successorPrepared = true
        fs.writeFileSync(store.paths.runLock(runId), fresh)
        fs.writeFileSync(store.paths.runLock(runId), contender)
      }
      return fd
    })
    let entered = false

    // when
    const acquire = () =>
      store.withRunLock(runId, () => {
        entered = true
      })

    // then
    expect(acquire).toThrow(`Timed out acquiring DAG lock: ${store.paths.runLock(runId)}`)
    expect(successorPrepared).toBe(true)
    expect(entered).toBe(false)
    expect(fs.readFileSync(store.paths.runLock(runId), "utf8")).toBe(contender)
  })

  test("#given an acquired lock path is replaced before release #when the original holder exits #then it never unlinks the replacement", () => {
    // given
    const store = createDagFileStore({ project_dir: tempProject() })
    const contender = JSON.stringify({ hostPid: 303, owner: "contender" })

    // when
    store.withRunLock(runId, () => {
      fs.rmSync(store.paths.runLock(runId))
      fs.writeFileSync(store.paths.runLock(runId), contender)
    })

    // then
    expect(fs.readFileSync(store.paths.runLock(runId), "utf8")).toBe(contender)
  })

  test("#given a dead holder is replaced before reclamation #when the run lock retries #then it never deletes the fresh holder", () => {
    // given
    const project = tempProject()
    let clock = 0
    const stalePid = 101
    const freshPid = 202
    let replaced = false
    const store = createDagFileStore(
      { project_dir: project },
      {
        now: () => {
          clock += PAST_LOCK_WAIT_MS
          return clock
        },
        isProcessAlive: (pid) => {
          if (pid === stalePid && !replaced) {
            replaced = true
            fs.writeFileSync(store.paths.runLock(runId), JSON.stringify({ hostPid: freshPid }))
            return false
          }
          return pid === freshPid
        },
      },
    )
    fs.writeFileSync(store.paths.runLock(runId), JSON.stringify({ hostPid: stalePid }))
    let entered = false

    // when
    const acquire = () =>
      store.withRunLock(runId, () => {
        entered = true
      })

    // then
    expect(acquire).toThrow(`Timed out acquiring DAG lock: ${store.paths.runLock(runId)}`)
    expect(entered).toBe(false)
    expect(JSON.parse(fs.readFileSync(store.paths.runLock(runId), "utf8"))).toEqual({ hostPid: freshPid })
  })

  test("#given an expired failed run under revival #when pruning #then its lock and leased checkpoint survive", () => {
    const store = createDagFileStore({ project_dir: tempProject() })
    const expired = { ...checkpoint(), status: "failed", completedAt: "2000-01-01T00:00:00Z" }
    store.writeCheckpoint(runId, { ...expired, leaseHolderPid: process.pid })
    store.writeCheckpoint(otherRunId, { ...expired, runId: otherRunId })

    store.withRunLock(runId, () => {
      const lock = fs.readFileSync(store.paths.runLock(runId), "utf8")
      expect(store.pruneExpired()).toEqual([otherRunId])
      expect(fs.readFileSync(store.paths.runLock(runId), "utf8")).toBe(lock)
      expect(fs.existsSync(store.paths.run(runId))).toBe(true)
    })
    expect(store.readCheckpoint(otherRunId)).toBeNull()
    expect(store.pruneExpired()).toEqual([])
    store.writeCheckpoint(runId, expired)
    store.withRunLock(runId, () => expect(store.pruneExpired()).toEqual([]))
    expect(store.pruneExpired()).toEqual([runId])
  })

  test("#given an undeletable event file #when pruning #then other runs are reclaimed and the failed one retries", () => {
    const store = createDagFileStore({ project_dir: tempProject() })
    for (const id of [runId, otherRunId]) {
      store.writeCheckpoint(id, checkpoint({ id, status: "completed", completedAt: "2000-01-01T00:00:00Z" }))
    }
    const rm = fs.rmSync
    const busy = Object.assign(new Error("sharing violation"), { code: "EBUSY" })
    const deletion = spyOn(fs, "rmSync").mockImplementation((path, options) => {
      if (path === store.paths.event(runId)) throw busy
      rm(path, options)
    })
    const failures: unknown[] = []
    expect(store.pruneExpired(undefined, (id, error) => failures.push([id, error]))).toEqual([otherRunId])
    expect(failures).toEqual([[runId, busy]])
    deletion.mockRestore()
    expect(store.pruneExpired()).toEqual([runId])
  })

  test("#given expired terminal artifacts and equally old live artifacts #when retention runs #then only the terminal run is pruned", () => {
    // given
    const now = Date.parse("2026-01-10T00:00:00.000Z")
    const project = tempProject()
    const store = createDagFileStore(
      {
        project_dir: project,
        task: { dag: { retention_days: 7 } },
      },
      { isProcessAlive: (pid) => pid === process.pid },
    )
    const old = "2026-01-01T00:00:00.000Z"
    const taskId = "st_dead-owner"
    store.writeCheckpoint(runId, checkpoint({ status: "completed", completedAt: old, taskId }))
    store.writeCheckpoint(otherRunId, checkpoint({ id: otherRunId, status: "running", completedAt: old }))
    store.appendEvent(event(1))
    store.appendEvent(event(1, { runId: otherRunId }))
    store.writeResult(runId, "node-a", "terminal result")
    store.writeResult(otherRunId, "node-a", "live result")
    const terminalKey = store.writeKey({
      schemaVersion: 1,
      parentSessionId: "parent-session",
      runKey: "key-run-1",
      runId,
    })
    const liveKey = store.writeKey({
      schemaVersion: 1,
      parentSessionId: "parent-session",
      runKey: "key-run-2",
      runId: otherRunId,
    })
    fs.writeFileSync(store.paths.runLock(runId), JSON.stringify({ hostPid: 1, runId }))
    fs.writeFileSync(store.paths.keyLock("parent-session", "key-run-1"), JSON.stringify({ hostPid: 1, runId }))
    fs.writeFileSync(store.paths.taskOwnerLock(taskId), JSON.stringify({ hostPid: 1, runId }))

    // when
    const pruned = store.pruneExpired(now)

    // then
    expect(pruned).toEqual([runId])
    expect(fs.existsSync(store.paths.run(runId))).toBe(false)
    expect(fs.existsSync(store.paths.event(runId))).toBe(false)
    expect(fs.existsSync(join(store.paths.results, runId))).toBe(false)
    expect(fs.existsSync(terminalKey)).toBe(false)
    expect(fs.existsSync(store.paths.runLock(runId))).toBe(false)
    expect(fs.existsSync(store.paths.keyLock("parent-session", "key-run-1"))).toBe(false)
    expect(fs.existsSync(store.paths.taskOwnerLock(taskId))).toBe(false)
    expect(fs.existsSync(store.paths.run(otherRunId))).toBe(true)
    expect(fs.existsSync(store.paths.event(otherRunId))).toBe(true)
    expect(fs.existsSync(join(store.paths.results, otherRunId))).toBe(true)
    expect(fs.existsSync(liveKey)).toBe(true)
  })

  test("#given expired terminal and equally old live skill sidecars #when retention runs #then only the terminal sidecar is pruned", () => {
    // given
    const now = Date.parse("2026-01-10T00:00:00.000Z")
    const old = "2026-01-01T00:00:00.000Z"
    const store = createDagFileStore({
      project_dir: tempProject(),
      task: { dag: { retention_days: 7 } },
    })
    store.writeCheckpoint(runId, checkpoint({ status: "completed", completedAt: old }))
    store.writeCheckpoint(otherRunId, checkpoint({ id: otherRunId, status: "running", completedAt: old }))
    const skillsDirectory = join(store.paths.root, "skills")
    const terminalSkills = join(skillsDirectory, `${runId}.json`)
    const liveSkills = join(skillsDirectory, `${otherRunId}.json`)
    fs.mkdirSync(skillsDirectory, { recursive: true })
    fs.writeFileSync(terminalSkills, JSON.stringify({ runId }))
    fs.writeFileSync(liveSkills, JSON.stringify({ runId: otherRunId }))

    // when
    store.pruneExpired(now)

    // then
    expect(fs.existsSync(terminalSkills)).toBe(false)
    expect(fs.existsSync(liveSkills)).toBe(true)
  })
})

describe("createDagFileStore state directory loss", () => {
  test("#given the whole dag state directory vanished after the store opened #when a run lock and a checkpoint are written #then both recreate their directories", () => {
    // given - a worktree cleanup (git clean, rm -rf .omo) removes the state dir while the session is live
    const store = createDagFileStore({ project_dir: tempProject() })
    fs.rmSync(store.paths.root, { recursive: true, force: true })

    // when
    const guarded = store.withRunLock(runId, () => "ran")
    store.writeCheckpoint(runId, checkpoint())

    // then
    expect(guarded).toBe("ran")
    expect(fs.existsSync(store.paths.locks)).toBe(true)
    expect(store.readCheckpoint<{ readonly runId: DagRunId }>(runId)?.runId).toBe(runId)
  })

  test("#given the runs directory vanished after the store opened #when retention runs #then nothing is pruned and nothing throws", () => {
    // given
    const store = createDagFileStore({ project_dir: tempProject() })
    fs.rmSync(store.paths.runs, { recursive: true, force: true })

    // when
    const pruned = store.pruneExpired()

    // then
    expect(pruned).toEqual([])
  })
})
