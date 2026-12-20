import { readFileSync } from "node:fs"
import { join } from "node:path"

import { afterEach, describe, expect, spyOn, test } from "bun:test"

import { bounded } from "../lifecycle/__fixtures__/live-parent-clock"
import { HostSessionDetachedError, HostSessionUnresponsiveError } from "../runners/rpc-host/session-wire"
import type { TaskRecordStore } from "../store"
import { cleanupSteering, makeFakeHandle, makeHarness, type SteeringHarness } from "./__fixtures__/steering-fakes"
import type { TaskRecord } from "../state"

afterEach(cleanupSteering)

function toRunning(harness: SteeringHarness, record: TaskRecord): void {
  harness.store.transition(record.task_id, { type: "start", timestamp: new Date().toISOString() })
}

function toCompleted(harness: SteeringHarness, record: TaskRecord): void {
  toRunning(harness, record)
  harness.store.transition(record.task_id, {
    type: "complete",
    timestamp: new Date().toISOString(),
    final_response: "first pass",
  })
}

type LoggedEvent = { readonly type: string; readonly payload?: Record<string, unknown> }

function readEventLog(store: TaskRecordStore, taskId: string): readonly LoggedEvent[] {
  const raw = readFileSync(join(store.stateDir, "logs", `${taskId}.jsonl`), "utf8")
  return raw
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as LoggedEvent)
}

describe("steering a run after a refused delivery", () => {
  for (const { change, fenced, accepted } of [
    { change: "revival", fenced: true, accepted: false },
    { change: "revival", fenced: false, accepted: true },
    { change: "reattach", fenced: true, accepted: true },
  ]) {
    test(`a ${fenced ? "run" : "task"} send refused after ${change} is ${accepted ? "queued once" : "stale"}`, async () => {
      // given
      const harness = makeHarness()
      const record = harness.seedRecord({ execution_mode: "process" })
      const id = record.task_id
      toRunning(harness, record)
      const started = Promise.withResolvers<void>()
      const reply = Promise.withResolvers<void>()
      const old = makeFakeHandle(id, "rpc", { onFollowUpStart: started.resolve, followUpGate: reply.promise })
      harness.setLive(id, old.handle)
      const send = harness.engine.sendToTask({
        idOrName: id,
        message: "first",
        ...(fenced ? { expectedRunEpoch: 0 } : {}),
      })
      await bounded(started.promise)

      // when
      const next = makeFakeHandle(id, "rpc")
      harness.setLive(id, next.handle)
      if (change === "revival") {
        harness.store.transition(id, { type: "complete", timestamp: new Date().toISOString(), final_response: "done" })
        const revived = await harness.engine.sendToTask({ idOrName: id, message: "restart", expectedRunEpoch: 0 })
        expect(revived).toMatchObject({ kind: "revived", run_epoch: 1 })
      } else {
        // A reattach advances the epoch within the same run.
        harness.store.mutate(id, (fresh) => ({ ...fresh, notification: { ...fresh.notification, run_epoch: 1 } }))
      }
      harness.clearLive(id)
      reply.reject(new HostSessionUnresponsiveError())
      const outcome = await send
      const pending = harness.store.load(id)?.pending_steering?.map((entry) => entry.message) ?? []
      harness.setLive(id, next.handle)
      await harness.engine.notifyStarted(id)

      // then
      const queued = readEventLog(harness.store, id).filter((event) => event.type === "steer_queued")
      expect({ result: outcome.kind, pending, queued: queued.length, delivered: next.followUpCalls }).toEqual({
        result: accepted ? "queued" : "stale",
        pending: accepted ? ["first"] : [],
        queued: accepted ? 1 : 0,
        delivered: [...(change === "revival" ? ["restart"] : []), ...(accepted ? ["first"] : [])],
      })
      if (!accepted) expect(outcome).toMatchObject({ task_id: id, run_epoch: 1 })
      expect(harness.store.load(id)?.pending_steering).toBeUndefined()
    })
  }

  test("a detached host refusal cannot park or enqueue on a run replaced at the record lock", async () => {
    // given
    const harness = makeHarness()
    const record = harness.seedRecord({ execution_mode: "process" })
    const id = record.task_id
    toRunning(harness, record)
    harness.setLive(id, {
      ...makeFakeHandle(id, "rpc").handle,
      steer: async () => {
        throw new HostSessionDetachedError("steer")
      },
    })
    // A competing writer advances the run just before the refusal takes the lock.
    const mutate = harness.store.mutate.bind(harness.store)
    const writer = spyOn(harness.store, "mutate").mockImplementationOnce((taskId, update) => {
      mutate(taskId, (fresh) => ({
        ...fresh,
        run_start_epoch: 1,
        notification: { ...fresh.notification, run_epoch: 1 },
      }))
      return mutate(taskId, update)
    })
    try {
      // when
      const sent = await harness.engine.sendToTask({
        idOrName: id,
        message: "old",
        deliverAs: "steer",
        expectedRunEpoch: 0,
      })

      // then
      const current = harness.store.load(id)
      expect({
        result: sent.kind,
        residency: current?.residency_state,
        pending: current?.pending_steering?.length ?? 0,
        destroyed: harness.destruction.calls.length,
      }).toEqual({
        result: "stale",
        residency: "resident",
        pending: 0,
        destroyed: 0,
      })
      expect(sent).toMatchObject({ run_epoch: 1 })
    } finally {
      writer.mockRestore()
    }
  })
})

describe("steering event log run epochs", () => {
  test("#given a steer delivered during run_epoch 2 #when the event is appended #then the payload carries run_epoch 2 and survives redaction", async () => {
    // given: two revives lift the record to run_epoch 2
    const harness = makeHarness()
    const record = harness.seedRecord()
    toCompleted(harness, record)
    const fake = makeFakeHandle(record.task_id, "in-process")
    harness.setLive(record.task_id, fake.handle)
    await harness.engine.sendToTask({ idOrName: record.task_id, message: "again" })
    harness.store.transition(record.task_id, {
      type: "complete",
      timestamp: new Date().toISOString(),
      final_response: "second pass",
    })
    await harness.engine.sendToTask({ idOrName: record.task_id, message: "once more" })
    expect(harness.store.load(record.task_id)?.notification.run_epoch).toBe(2)

    // when
    const outcome = await harness.engine.sendToTask({
      idOrName: record.task_id,
      message: "keep going",
      deliverAs: "steer",
    })

    // then
    expect(outcome.kind).toBe("steered")
    const steered = readEventLog(harness.store, record.task_id).filter((event) => event.type === "steered")
    expect(steered).toHaveLength(1)
    expect(steered[0]?.payload).toEqual({ delivered: "steer", run_epoch: 2 })
  })

  test("#given a prelaunch send to a pending child #when queued #then the steer_queued payload carries the current run_epoch", async () => {
    // given
    const harness = makeHarness()
    const record = harness.seedRecord()

    // when
    const outcome = await harness.engine.sendToTask({ idOrName: record.task_id, message: "context first" })

    // then
    expect(outcome.kind).toBe("queued")
    const queued = readEventLog(harness.store, record.task_id).filter((event) => event.type === "steer_queued")
    expect(queued).toHaveLength(1)
    expect(queued[0]?.payload).toEqual({ queue_position: 1, deliverAs: "followUp", run_epoch: 0 })
  })

  test("#given a queued prelaunch message drained at launch #when delivered #then the steered event carries the launching run_epoch", async () => {
    // given
    const harness = makeHarness()
    const record = harness.seedRecord()
    await harness.engine.sendToTask({ idOrName: record.task_id, message: "context first" })
    toRunning(harness, record)
    harness.setLive(record.task_id, makeFakeHandle(record.task_id, "in-process").handle)

    // when
    await harness.engine.notifyStarted(record.task_id)

    // then
    const steered = readEventLog(harness.store, record.task_id).filter((event) => event.type === "steered")
    expect(steered).toHaveLength(1)
    expect(steered[0]?.payload).toEqual({ delivered: "followUp", queued: true, run_epoch: 0 })
  })
})
