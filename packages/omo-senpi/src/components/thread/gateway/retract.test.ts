import { afterEach, expect, test } from "bun:test"
import { join } from "node:path"

import { retractQueuedTurn } from "../control/retract"
import { createInboxDrain } from "./drain"
import { FakeSessionRuntime } from "./testing/fake-runtime"
import { createGatewayHarness, type GatewayHarness } from "./testing/harness"
import type { GatewayDeliveryResult } from "./types"

// #15871 (FAP thread_retract): a retract and the receiver's drain take a queued follow-up by the same claim.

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

async function busyWithFollowUp() {
  const h = (harness = createGatewayHarness())
  h.session("A")
  h.phantom("B")
  const sessionPath = join(h.agentDir, "sessions", "B.jsonl")
  const store = h.store()
  const target = new FakeSessionRuntime(sessionPath, "B", "/tmp")
  const drain = createInboxDrain({
    store,
    runtime: target,
    durableId: "B",
    sessionPath: () => sessionPath,
    now: () => h.clock.now,
  })
  target.beginUserTurn()
  await drain.drain({ reason: "inbox" })
  const sent = promised(
    await h
      .get("A")
      .engine.deliver({ sender: { kind: "session", durable_id: "A" }, target: "B", text: "later", mode: "follow_up" }),
  )
  await drain.drain({ reason: "inbox" })
  return { store, target, drain, sent }
}

const startedIds = (target: FakeSessionRuntime) => target.enqueueCalls.map((call) => call.delivery_id)

test("#given a queued follow-up #when it is retracted #then it is withdrawn and never starts when the session goes idle", async () => {
  // given
  const { store, target, drain, sent } = await busyWithFollowUp()

  // when
  const answer = await retractQueuedTurn(store, "B", sent.turn, "session:A")
  target.endTurn()
  await drain.drain({ reason: "idle" })

  // then
  expect(answer).toEqual({
    kind: "ok",
    thread: "B",
    turn_id: sent.turn,
    retracted: true,
    reason: "retracted",
    status: "canceled",
  })
  expect(startedIds(target)).toEqual([])
  expect((await store.deliveryView(sent.id))?.row).toMatchObject({ state: "refused", reason: "retracted" })
})

test("#given a follow-up whose turn already started #when it is retracted #then it answers too_late with the turn's status", async () => {
  // given
  const { store, target, drain, sent } = await busyWithFollowUp()
  target.endTurn()
  await drain.drain({ reason: "idle" })
  expect(startedIds(target)).toEqual([sent.id])

  // when
  const answer = await retractQueuedTurn(store, "B", sent.turn, "session:A")

  // then
  expect(answer).toMatchObject({
    kind: "ok",
    turn_id: sent.turn,
    retracted: false,
    reason: "too_late",
    status: "running",
  })
})

test("#given a retract racing the drain that would start the follow-up #when both run #then exactly one of them takes it", async () => {
  // given
  const { store, target, drain, sent } = await busyWithFollowUp()
  target.endTurn()

  // when
  const [answer] = await Promise.all([
    retractQueuedTurn(store, "B", sent.turn, "session:A"),
    drain.drain({ reason: "idle" }),
  ])

  // then: a withdrawn turn never starts, and a started one is never reported withdrawn
  const retracted = (answer as { readonly retracted?: boolean }).retracted
  expect(typeof retracted).toBe("boolean")
  expect(startedIds(target)).toEqual(retracted === true ? [] : [sent.id])
})

test("#given a follow-up another session sent #when a third session retracts it #then it is refused and the turn still starts", async () => {
  // given
  const { store, target, drain, sent } = await busyWithFollowUp()

  // when
  const answer = await retractQueuedTurn(store, "B", sent.turn, "session:C")
  target.endTurn()
  await drain.drain({ reason: "idle" })

  // then
  expect(answer).toMatchObject({ kind: "error", error: { code: "scope_denied", details: { reason: "not_sender" } } })
  expect(startedIds(target)).toEqual([sent.id])
})
