import { afterEach, expect, test } from "bun:test"
import { join } from "node:path"

import { createInboxDrain } from "./drain"
import { FakeSessionRuntime } from "./testing/fake-runtime"
import { createGatewayHarness, type GatewayHarness } from "./testing/harness"
import { queuedTurnsOf } from "../tools/queued-turns"
import type { GatewayDeliveryResult } from "./types"

// #15871 (FAP host conformance): a follow-up sent to a busy thread is its own turn under the id its receipt promised.

let harness: GatewayHarness | undefined
afterEach(async () => {
  await harness?.dispose()
  harness = undefined
})

function promised(result: GatewayDeliveryResult): { readonly id: string; readonly turn: string } {
  if (result.kind !== "ok" || !("turn_id" in result.delivery) || result.delivery.turn_id === undefined)
    throw new Error(`expected a receipt with a promised turn, got ${JSON.stringify(result)}`)
  return { id: result.delivery_id, turn: result.delivery.turn_id }
}

function world() {
  const h = (harness = createGatewayHarness())
  h.session("A")
  h.phantom("B")
  const sessionPath = join(h.agentDir, "sessions", "B.jsonl")
  const store = h.store()
  const drainOf = (runtime: FakeSessionRuntime) =>
    createInboxDrain({ store, runtime, durableId: "B", sessionPath: () => sessionPath, now: () => h.clock.now })
  const followUp = async (text: string) =>
    promised(
      await h
        .get("A")
        .engine.deliver({ sender: { kind: "session", durable_id: "A" }, target: "B", text, mode: "follow_up" }),
    )
  const waiting = async () => queuedTurnsOf(await store.list({ target_durable_id: "B" })).map((turn) => turn.turn_id)
  return { h, sessionPath, store, drainOf, followUp, waiting }
}

test("#given a busy session #when three follow-ups arrive #then each becomes its own turn, in order, at the id its receipt promised", async () => {
  // given
  const { sessionPath, drainOf, followUp, waiting } = world()
  const target = new FakeSessionRuntime(sessionPath, "B", "/tmp")
  const drain = drainOf(target)
  target.beginUserTurn()
  await drain.drain({ reason: "inbox" })

  // when
  const sent = [await followUp("one"), await followUp("two"), await followUp("three")]
  await drain.drain({ reason: "inbox" })

  // then
  expect(sent.map((s) => s.turn)).toEqual(["2", "3", "4"])
  expect(target.enqueueCalls).toEqual([])
  expect(await waiting()).toEqual(["2", "3", "4"])
  const started: number[] = []
  for (const { id } of sent) {
    target.endTurn()
    await drain.drain({ reason: "idle" })
    expect(target.enqueueCalls.at(-1)).toEqual({ lane: "start", delivery_id: id })
    started.push(target.epoch)
  }
  expect(started).toEqual([2, 3, 4])
  expect(await waiting()).toEqual([])
})

test("#given follow-ups waiting on a busy session #when a person starts the next turn #then that turn takes none of the promised ids", async () => {
  // given
  const { sessionPath, drainOf, followUp } = world()
  const target = new FakeSessionRuntime(sessionPath, "B", "/tmp")
  const drain = drainOf(target)
  target.beginUserTurn()
  await drain.drain({ reason: "inbox" })
  const sent = [await followUp("one"), await followUp("two")]
  await drain.drain({ reason: "inbox" })

  // when
  target.endTurn()
  target.beginUserTurn()

  // then
  expect(sent.map((s) => s.turn)).not.toContain(String(target.epoch))
  expect(target.epoch).toBe(4)
})

test("#given a follow-up promised a turn #when the engine restarts before it starts #then the new engine starts it at that id and issues no id twice", async () => {
  // given
  const { sessionPath, drainOf, followUp } = world()
  const before = new FakeSessionRuntime(sessionPath, "B", "/tmp")
  before.beginUserTurn()
  before.beginUserTurn()
  await drainOf(before).drain({ reason: "inbox" })
  const sent = await followUp("after the restart")

  // when
  const after = new FakeSessionRuntime(sessionPath, "B", "/tmp", { reopen: true })
  await drainOf(after).drain({ reason: "start" })

  // then
  expect(sent.turn).toBe("3")
  expect(after.enqueueCalls).toEqual([{ lane: "start", delivery_id: sent.id }])
  expect(after.epoch).toBe(3)
  after.endTurn()
  after.beginUserTurn()
  expect(after.epoch).toBe(4)
})

test("#given a run that took a turn before the store recorded it #when a follow-up promised that turn starts #then it is promised the next free turn and opens it, so no turn id is issued twice", async () => {
  // given
  const { store, sessionPath, drainOf, followUp } = world()
  const target = new FakeSessionRuntime(sessionPath, "B", "/tmp")
  const drain = drainOf(target)
  await drain.drain({ reason: "inbox" })
  target.beginUserTurn()
  target.endTurn()
  const stale = await followUp("promised a taken turn")
  expect(stale.turn).toBe("1")

  // when
  await drain.drain({ reason: "inbox" })

  // then
  expect(target.epoch).toBe(2)
  expect((await store.deliveryView(stale.id))?.row).toMatchObject({ reserved_turn_epoch: 2, admission_kind: "started" })
})

test("#given follow-ups and auto sends queued interleaved for a session that is not running #when it wakes #then every auto send joins one first turn and each follow-up then opens its own turn in order (#15871 steer-all ruling)", async () => {
  // given: nothing drains while the sends arrive, so every row waits in the store for the wake
  const { h, sessionPath, drainOf, followUp } = world()
  const auto = async (text: string) => {
    const result = await h
      .get("A")
      .engine.deliver({ sender: { kind: "session", durable_id: "A" }, target: "B", text, mode: "auto" })
    if (result.kind !== "ok") throw new Error(`auto send refused: ${JSON.stringify(result)}`)
    return result.delivery_id
  }
  const f1 = await followUp("first follow-up")
  const a1 = await auto("first auto")
  const f2 = await followUp("second follow-up")
  const a2 = await auto("second auto")
  const target = new FakeSessionRuntime(sessionPath, "B", "/tmp")
  const drain = drainOf(target)

  // when
  await drain.drain({ reason: "start" })

  // then: one turn carries both auto sends, and no follow-up joined it
  const firstTurn = target.epoch
  expect(target.enqueueCalls.map((call) => call.delivery_id).toSorted()).toEqual([a1, a2].toSorted())
  for (const promise of [f1, f2]) {
    target.endTurn()
    await drain.drain({ reason: "idle" })
    expect({ epoch: target.epoch, last: target.enqueueCalls.at(-1) }).toEqual({
      epoch: Number(promise.turn),
      last: { lane: "start", delivery_id: promise.id },
    })
  }
  // Promised ids are skipped by ordinary runs, so the wake's turn took a fresh one: no turn id is shared.
  expect(new Set([firstTurn, Number(f1.turn), Number(f2.turn)]).size).toBe(3)
})
