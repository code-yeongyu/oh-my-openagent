import { afterEach, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { HERMETIC_GIT_CONFIG } from "../../../../../../test-hermetic-home"
import { ROOT_LIFETIME_MS } from "./constants"
import { createGatewayEngine, resolveFromEntries, type GatewayDeliverRequest } from "./engine"
import { gatewayInboxDirectory } from "./paths"
import { createRemoteThreadFixture, fakeRemoteClient } from "../thread-remote-fixture"
import type { RemoteThreadSurface } from "../remote/ports"
import { createGatewayHarness, type GatewayHarness } from "./testing/harness"
import { settled } from "./testing/settled"
import type { GatewayDeliveryResult } from "./types"

let harness: GatewayHarness | undefined

afterEach(async () => {
  await harness?.dispose()
  harness = undefined
})

function open(): GatewayHarness {
  harness = createGatewayHarness()
  return harness
}

type SendOptions = Omit<GatewayDeliverRequest, "sender" | "target" | "text"> & {
  readonly turn_id?: string
  readonly cause_delivery_id?: string
}

function send(
  h: GatewayHarness,
  from: string,
  to: string,
  text: string,
  options: SendOptions = {},
): Promise<GatewayDeliveryResult> {
  const { turn_id, cause_delivery_id, ...rest } = options
  return h.get(from).engine.deliver({
    sender: {
      kind: "session",
      durable_id: from,
      ...(turn_id === undefined ? {} : { turn_id }),
      ...(cause_delivery_id === undefined ? {} : { cause_delivery_id }),
    },
    target: to,
    text,
    ...rest,
  })
}

function okId(result: GatewayDeliveryResult): string {
  if (result.kind !== "ok") throw new Error(`expected ok, got ${JSON.stringify(result)}`)
  return result.delivery_id
}

function summary(result: GatewayDeliveryResult): string {
  return result.kind === "ok" ? result.delivery.kind : `error:${result.error.code}`
}

async function stateOf(h: GatewayHarness, id: string): Promise<string | null> {
  return (await h.get("A").store.deliveryView(id))?.row.state ?? null
}

describe("all_fifteen_delivery_state_cases", () => {
  test("a sender reads expiry at 24h without waking or draining the target", async () => {
    const h = open()
    const sender = h.session("A")
    h.phantom("B")
    const retry = () => send(h, "A", "B", "one", { idempotency_key: "one" })
    const id = okId(await retry())
    h.clock.now += 86_400_000 - 1
    expect(await retry()).toMatchObject({ delivery_id: id, outcome: { kind: "pending" } })
    h.clock.now++
    expect(await retry()).toMatchObject({ delivery_id: id, outcome: { kind: "refused", reason: "expired" } })
    h.clock.now++
    expect(await retry()).toMatchObject({ delivery_id: id, outcome: { kind: "refused", reason: "expired" } })
    expect(await sender.store.list({ target_durable_id: "B" })).toMatchObject([
      { delivery_id: id, state: "refused", reason: "expired", attempt: 0 },
    ])
    expect(h.wakes).toHaveLength(0)
  })

  test("a historically queued follow-up replays application only after the engine writes it", async () => {
    const h = open()
    h.session("A")
    const target = h.session("B")
    target.runtime.phaseValue = "mid_turn"
    const retry = () => send(h, "A", "B", "one", { mode: "follow_up", idempotency_key: "one" })
    const id = okId(await retry())
    // A live receiver holds its follow-up in order (#15871): each pass it runs keeps the row from expiring.
    h.clock.now += 43_200_000
    await target.drain.drain({ reason: "command" })
    h.clock.now += 43_200_000
    expect(target.runtime.transcriptEntries(id)).toBe(0)
    expect(await retry()).toMatchObject({
      delivery_id: id,
      delivery: { kind: "follow_up" },
      outcome: { kind: "pending" },
    })
    target.runtime.endTurn()
    await h.quiesce()
    expect(target.runtime.transcriptEntries(id)).toBe(1)
    expect(await retry()).toMatchObject({
      delivery_id: id,
      delivery: { kind: "follow_up" },
      outcome: { kind: "applied" },
    })
    expect(target.runtime.enqueueCount(id)).toBe(1)
    expect(h.wakes).toHaveLength(1)
  })

  test("#given a target in each runtime state #when A sends with each mode #then the sender sees the table's outcome and the row lands in the matching state", async () => {
    const h = open()
    h.session("A")
    const expected: Record<string, readonly [string, string | null]> = {
      "idle/auto": ["new_turn", "applied"],
      "idle/steer": ["error:not_steerable", "refused"],
      "idle/follow_up": ["new_turn", "applied"],
      "mid_turn/auto": ["steer", "admitted"],
      "mid_turn/steer": ["steer", "admitted"],
      // A follow-up waits in the store for its own turn (#15871), so a busy target keeps it queued.
      "mid_turn/follow_up": ["follow_up", "queued"],
      "waiting_question/auto": ["follow_up", "admitted"],
      "waiting_question/steer": ["error:not_steerable", "refused"],
      "waiting_question/follow_up": ["follow_up", "queued"],
      "compacting/auto": ["follow_up", "admitted"],
      "compacting/steer": ["error:not_steerable", "refused"],
      "compacting/follow_up": ["follow_up", "queued"],
      "offline/auto": ["queued_offline", "queued"],
      "offline/steer": ["error:turn_conflict", null],
      "offline/follow_up": ["queued_offline", "queued"],
    }
    const observed: Record<string, readonly [string, string | null]> = {}
    for (const state of ["idle", "mid_turn", "waiting_question", "compacting", "offline"] as const) {
      for (const mode of ["auto", "steer", "follow_up"] as const) {
        const id = `T-${state}-${mode}`.replace(/_/g, "-")
        const target = h.session(id, { online: state !== "offline" })
        if (state !== "idle" && state !== "offline") target.runtime.beginUserTurn()
        if (state === "waiting_question" || state === "compacting") target.runtime.phaseValue = state
        const result = await send(h, "A", id, `cell ${state}/${mode}`, {
          mode,
          ...(mode === "steer" ? { expected_turn_id: target.runtime.epoch } : {}),
        })
        await h.quiesce()
        const rows = await target.store.list({ target_durable_id: id })
        observed[`${state}/${mode}`] = [summary(result), rows[0]?.state ?? null]
      }
    }
    expect(observed).toEqual(expected)
    // Fifteen sessions, each opening its own store worker, sent to in sequence; nothing here waits on a
    // timer, so a loaded runner only needs room past the 5 s default (it took 5.1 s in a CPU-capped run).
  }, 30_000)
})

describe("#13014: a local send to a session parked on a question names the wait, as a send to another device does", () => {
  const remote = createRemoteThreadFixture().account().remote
  const down: RemoteThreadSurface = {
    ...remote,
    client: fakeRemoteClient({
      state: () => "connected",
      here: "here",
      devices: () => [],
      fail: { kind: "error", code: "device_unavailable", message: "device service down", next_action: "Retry." },
    }),
  }
  test.each([
    ["whose device service names this device", remote, { kind: "approval", device: "here" }],
    ["whose device service is down", down, { kind: "approval" }],
    ["with no device service", undefined, { kind: "approval" }],
  ] as const)(
    "#given B waits on a question and A runs on an install %s #when A sends a follow_up #then it is queued with waiting_on approval, naming this device only when the stamp has one",
    async (_label, surface, waiting) => {
      harness = createGatewayHarness(surface === undefined ? {} : { remote: surface })
      const h = harness
      h.session("A")
      const b = h.session("B")
      b.runtime.beginUserTurn()
      b.runtime.phaseValue = "waiting_question"
      // The pass at the run's start recorded turn 1, so the follow-up is promised turn 2.
      await h.quiesce()
      const result = await send(h, "A", "B", "after your question", { mode: "follow_up", idempotency_key: "k-wait" })
      if (result.kind !== "ok" || result.delivery.kind !== "follow_up")
        throw new Error(`expected follow_up, got ${JSON.stringify(result)}`)
      expect(result.delivery).toEqual({ kind: "follow_up", queue_position: 1, waiting_on: waiting, turn_id: "2" })
      // A retry under the same idempotency key replays the completed receipt's stored answer, which names the same wait.
      const replay = await send(h, "A", "B", "after your question", { mode: "follow_up", idempotency_key: "k-wait" })
      expect(replay).toMatchObject({ kind: "ok", deduplicated: true, delivery: { waiting_on: waiting } })
    },
  )

  test("#given B is busy in a turn, not on a question #when A sends a follow_up #then it is queued with no waiting_on", async () => {
    const h = open()
    h.session("A")
    h.session("B").runtime.beginUserTurn()
    const result = await send(h, "A", "B", "later", { mode: "follow_up" })
    expect(result).toMatchObject({ kind: "ok", delivery: { kind: "follow_up" } })
    expect(result.kind === "ok" && "waiting_on" in result.delivery).toBe(false)
  })
})

describe("turn_epoch_cas_and_fifo", () => {
  test("#given a mid-turn target #when a steer names the previous epoch #then it is refused turn_conflict and nothing is enqueued", async () => {
    const h = open()
    h.session("A")
    const b = h.session("B")
    b.runtime.beginUserTurn()
    b.runtime.beginUserTurn()
    const result = await send(h, "A", "B", "stale", { mode: "steer", expected_turn_id: b.runtime.epoch - 1 })
    expect(summary(result)).toBe("error:turn_conflict")
    expect(b.runtime.enqueueCalls).toEqual([])
  })

  test("#given a draft holds the head #when two messages queue behind it and the user submits #then they are admitted in send order and none overtakes the head", async () => {
    const h = open()
    h.session("A")
    const b = h.session("B")
    b.runtime.typeDraft()
    const first = okId(await send(h, "A", "B", "first"))
    const second = okId(await send(h, "A", "B", "second"))
    expect(b.runtime.enqueueCalls).toEqual([])
    expect(await stateOf(h, first)).toBe("queued")
    expect(await stateOf(h, second)).toBe("queued")
    b.runtime.submitDraft()
    await b.drain.drain({ reason: "submission" })
    expect(b.runtime.enqueueCalls.map((call) => call.delivery_id)).toEqual([first, second])
    b.runtime.endTurn()
    await h.quiesce()
    expect([await stateOf(h, first), await stateOf(h, second)]).toEqual(["applied", "applied"])
  })

  test("#given an explicit steer held by a draft #when the turn it named ends before the draft clears #then it is refused, never moved into the next turn", async () => {
    const h = open()
    h.session("A")
    const b = h.session("B")
    b.runtime.beginUserTurn()
    b.runtime.typeDraft()
    const steer = okId(await send(h, "A", "B", "steer me", { mode: "steer", expected_turn_id: b.runtime.epoch }))
    expect(await stateOf(h, steer)).toBe("queued")
    b.runtime.endTurn()
    b.runtime.beginUserTurn()
    b.runtime.clearDraft()
    await b.drain.drain({ reason: "draft_cleared" })
    const row = (await b.store.deliveryView(steer))?.row
    expect({ state: row?.state, reason: row?.reason, enqueued: b.runtime.enqueueCount(steer) }).toEqual({
      state: "refused",
      reason: "turn_conflict",
      enqueued: 0,
    })
  })
})

describe("wake_reached_no_drain", () => {
  test("#given an idle live session whose control endpoint never registered #when A sends auto and follow_up #then nothing starts and each result says queued_offline, not queued", async () => {
    const h = open()
    h.session("A")
    const target = h.session("T", { drainRegistered: false })
    for (const mode of ["auto", "follow_up"] as const) {
      const result = await send(h, "A", "T", `brief ${mode}`, { mode })
      expect(summary(result)).toBe("queued_offline")
      // The offline answer names the reopen that drains the queue (#15249): nothing wakes this
      // target on its own, so the next action is the explicit thread_create reopen.
      expect(
        result.kind === "ok" && result.delivery.kind === "queued_offline" ? result.delivery.next_action : undefined,
      ).toEqual({
        resume: "reopen",
        tool: "thread_create",
        thread: "T",
      })
    }
    await h.quiesce()
    expect(h.wakes.filter((wake) => wake.target === "T")).toHaveLength(2)
    expect(target.runtime.listAdmittedDeliveries().pending).toEqual([])
    expect((await target.store.list({ target_durable_id: "T" })).map((row) => row.state)).toEqual(["queued", "queued"])
  })

  test("#given a live drain holding an earlier delivery behind the user's draft #when another delivery is sent #then it stays queued, because the drain reported the held row", async () => {
    const h = open()
    h.session("A")
    const target = h.session("T")
    target.runtime.editorHold = "draft"
    expect(summary(await send(h, "A", "T", "first"))).toBe("follow_up")
    expect(summary(await send(h, "A", "T", "second"))).toBe("follow_up")
  })

  test("#given a live TUI claims a delivery into admitting before its wake RPC times out #when A delivers with an idempotency key #then it never stores or replays a queued_offline receipt", async () => {
    const h = open()
    const a = h.session("A")
    const target = h.session("T")
    let claimOnWake = true
    const engine = createGatewayEngine({
      store: a.store,
      now: () => h.clock.now,
      resolve: resolveFromEntries(h.entries, () => h.agentDir),
      endpoints: {
        wake: async (_endpoint, deliveryIds) => {
          if (claimOnWake) {
            await target.store.claim({
              now: h.clock.now,
              delivery_id: deliveryIds[0] ?? "",
              lane: "steer",
              self: {
                pid: process.pid,
                process_start_time: "test",
                instance_id: "tui-1",
                runtime_instance: null,
              },
            })
          }
          throw new Error("thread RPC request timed out")
        },
      },
    })
    const first = await engine.deliver({
      sender: { kind: "session", durable_id: "A" },
      target: "T",
      text: "slow wake already admitting",
      idempotency_key: "k-admitting-timeout",
    })
    expect(summary(first)).toBe("follow_up")
    expect(first.kind === "ok" && "next_action" in first.delivery).toBe(false)
    const replay = await engine.deliver({
      sender: { kind: "session", durable_id: "A" },
      target: "T",
      text: "slow wake already admitting",
      idempotency_key: "k-admitting-timeout",
    })
    expect(summary(replay)).toBe("follow_up")
    expect(replay.kind === "ok" && replay.deduplicated).toBe(true)

    claimOnWake = false
    const unclaimed = await engine.deliver({
      sender: { kind: "session", durable_id: "A" },
      target: "T",
      text: "unclaimed timeout",
      idempotency_key: "k-queued-timeout",
    })
    expect(summary(unclaimed)).toBe("queued_offline")
  })
})

describe("repeated_wake_during_streaming", () => {
  test("#given B streams #when M1 is queued and three more wakes arrive before the turn ends #then the follow-up is enqueued once and applied once, after it is emitted", async () => {
    const h = open()
    h.session("A")
    const b = h.session("B")
    b.runtime.beginUserTurn()
    const result = await send(h, "A", "B", "M1", { mode: "follow_up" })
    expect(summary(result)).toBe("follow_up")
    const m1 = okId(result)
    for (let wake = 0; wake < 3; wake++) await b.drain.drain({ reason: "command" })
    // It waits in the store for its own turn (#15871): nothing reaches the running turn.
    expect(await stateOf(h, m1)).toBe("queued")
    expect(b.runtime.enqueueCount(m1)).toBe(0)
    b.runtime.endTurn()
    await h.quiesce()
    expect({
      state: await stateOf(h, m1),
      enqueued: b.runtime.enqueueCount(m1),
      entries: b.runtime.transcriptEntries(m1),
    }).toEqual({ state: "applied", enqueued: 1, entries: 1 })
  })
})

describe("repeated_wake_during_pending_steer", () => {
  test("#given B is paused before its next tool boundary #when M2 is steered and three full reconcile passes run #then the steer is enqueued once, stays admitted, and is applied once at message_end", async () => {
    const h = open()
    h.session("A")
    const b = h.session("B")
    b.runtime.beginUserTurn()
    const result = await send(h, "A", "B", "M2", { mode: "steer", expected_turn_id: b.runtime.epoch })
    expect(summary(result)).toBe("steer")
    const m2 = okId(result)
    expect(b.runtime.listAdmittedDeliveries()).toEqual({ pending: [m2], emitted: [] })
    for (let wake = 0; wake < 3; wake++) await b.drain.drain({ reason: "command" })
    expect({ state: await stateOf(h, m2), enqueued: b.runtime.enqueueCount(m2) }).toEqual({
      state: "admitted",
      enqueued: 1,
    })
    b.runtime.toolBoundary()
    await h.quiesce()
    expect({ state: await stateOf(h, m2), entries: b.runtime.transcriptEntries(m2) }).toEqual({
      state: "applied",
      entries: 1,
    })
  })
})

describe("lost_ack_and_durable_recovery", () => {
  test("#given a completed delivery #when the same key is retried with the same and with different arguments #then it replays once and conflicts once", async () => {
    const h = open()
    h.session("A")
    h.session("B")
    const first = await send(h, "A", "B", "hello", { idempotency_key: "k1" })
    // "Completed" is established, not assumed: the applied transition is recorded after the send returns.
    await h.quiesce()
    expect(await stateOf(h, okId(first))).toBe("applied")
    const again = await send(h, "A", "B", "hello", { idempotency_key: "k1" })
    const changed = await send(h, "A", "B", "hello!", { idempotency_key: "k1" })
    expect(again).toEqual({
      ...(first as Extract<GatewayDeliveryResult, { kind: "ok" }>),
      deduplicated: true,
      outcome: { kind: "applied" },
    })
    expect(h.get("B").runtime.transcriptEntries(okId(first))).toBe(1)
    expect(summary(changed)).toBe("error:idempotency_conflict")
    expect(await h.get("B").store.list({ target_durable_id: "B" })).toHaveLength(1)
  })

  test("#given a delivery the target still holds unapplied #when the same key is retried before and after it is applied #then each replay answers the delivery's state at that moment", async () => {
    const h = open()
    h.session("A")
    const b = h.session("B")
    b.runtime.beginUserTurn()
    const first = await send(h, "A", "B", "hello", { idempotency_key: "k2", mode: "follow_up" })
    const id = okId(first)
    await b.drain.drain({ reason: "command" })
    expect(await stateOf(h, id)).toBe("queued")
    const held = await send(h, "A", "B", "hello", { idempotency_key: "k2", mode: "follow_up" })
    expect(held).toMatchObject({ kind: "ok", deduplicated: true, outcome: { kind: "pending" } })
    b.runtime.endTurn()
    await h.quiesce()
    expect(await stateOf(h, id)).toBe("applied")
    const done = await send(h, "A", "B", "hello", { idempotency_key: "k2", mode: "follow_up" })
    expect(done).toMatchObject({ kind: "ok", deduplicated: true, outcome: { kind: "applied" } })
    expect(b.runtime.enqueueCount(id)).toBe(1)
  })

  test("#given the sender dies after COMMIT and before its receipt completes #when another process retries #then an unadmitted row answers idempotency_uncertain forever and an admitted one replays its outcome", async () => {
    const h = open()
    h.session("A")
    const b = h.session("B", { online: false })
    const crashing = h.engineFor(h.store({ _test: { afterDbCommit: "throw" } }))
    const retrying = h.engineFor(h.store())
    const request = (key: string): GatewayDeliverRequest => ({
      sender: { kind: "session", durable_id: "A" },
      target: "B",
      text: `lost ${key}`,
      idempotency_key: key,
    })

    expect((await settled(crashing.deliver(request("unadmitted")))).error?.message).toContain(
      "gateway test hook afterDbCommit",
    )
    const uncertain = await retrying.deliver(request("unadmitted"))
    expect(summary(uncertain)).toBe("error:idempotency_uncertain")

    expect((await settled(crashing.deliver(request("admitted")))).error?.message).toContain(
      "gateway test hook afterDbCommit",
    )
    b.online = true
    await b.drain.drain({ reason: "start" })
    await h.quiesce()
    const replayed = await retrying.deliver(request("admitted"))
    expect(replayed.kind === "ok" && { delivery: replayed.delivery.kind, deduplicated: replayed.deduplicated }).toEqual(
      { delivery: "steer", deduplicated: true },
    )

    const stillUncertain = await retrying.deliver(request("unadmitted"))
    expect(summary(stillUncertain)).toBe("error:idempotency_uncertain")
    const rows = await b.store.list({ target_durable_id: "B" })
    expect(rows.map((row) => row.body)).toEqual(["lost unadmitted", "lost admitted"])
    expect(rows.every((row) => b.runtime.transcriptEntries(row.delivery_id) <= 1)).toBe(true)
  })

  test("#given three deliveries queued for an offline target #when every store is closed and a fresh process drains #then they are admitted in their original order", async () => {
    const h = open()
    h.session("A")
    h.session("B", { online: false })
    const ids = [
      okId(await send(h, "A", "B", "one")),
      okId(await send(h, "A", "B", "two")),
      okId(await send(h, "A", "B", "three")),
    ]
    await h.get("A").store.dispose()
    await h.get("B").store.dispose()
    const reopened = h.session("B2")
    const { createInboxDrain } = await import("./drain")
    const drain = createInboxDrain({
      store: h.store(),
      runtime: reopened.runtime,
      durableId: "B",
      sessionPath: () => reopened.runtime.sessionPath,
    })
    reopened.runtime.beginUserTurn()
    await drain.drain({ reason: "start" })
    expect(reopened.runtime.enqueueCalls.map((call) => call.delivery_id)).toEqual(ids)
  })
})

describe("causal_cycle_hop_and_rate_budgets", () => {
  // K8: A->B->A thread chains are allowed and no count limit applies unless the user sets one; only a
  // session sending to itself is refused.
  test("#given A->B->C under one root #when C sends back to A and A answers B directly #then both are delivered and carry the chain's hop count", async () => {
    const h = open()
    for (const id of ["A", "B", "C"]) h.session(id)
    const ab = okId(await send(h, "A", "B", "to B"))
    await h.quiesce()
    const bc = okId(await send(h, "B", "C", "to C", { cause_delivery_id: ab }))
    await h.quiesce()
    const ca = okId(await send(h, "C", "A", "back to A", { cause_delivery_id: bc }))
    await h.quiesce()
    const ab2 = okId(await send(h, "A", "B", "answer to B", { cause_delivery_id: ca }))
    await h.quiesce()
    const views = await Promise.all([ca, ab2].map((id) => h.get("A").store.deliveryView(id)))
    // B may still be in the turn A's first message started, so the answer is admitted (queued) or applied; never refused
    expect(
      views.map((view) => [view?.row.state === "admitted" || view?.row.state === "applied", view?.row.hop]),
    ).toEqual([
      [true, 3],
      [true, 4],
    ])
    const self = await send(h, "A", "A", "me")
    expect(self.kind === "error" && self.error.details?.guard).toBe("self_send")
  })

  test("#given a run woken by a delivery from another device (no row here, chain_count 2) #when it sends here #then the row continues at hop 3 under a fresh root, and a local cause at hop 1 beside an inbound hop 4 continues at hop 5", async () => {
    const h = open()
    for (const id of ["A", "B", "C"]) h.session(id)
    const fromDevice = okId(await send(h, "A", "B", "continued from device", { inbound_hop: 2 }))
    await h.quiesce()
    const first = (await h.get("A").store.deliveryView(fromDevice))?.row
    expect([first?.hop, first?.root_id?.startsWith("root-")]).toEqual([3, true])
    const local = okId(await send(h, "B", "C", "local cause"))
    await h.quiesce()
    const both = okId(await send(h, "C", "A", "both", { cause_delivery_id: local, inbound_hop: 4 }))
    await h.quiesce()
    const row = (await h.get("A").store.deliveryView(both))?.row
    expect([row?.hop, row?.root_id]).toEqual([5, (await h.get("A").store.deliveryView(local))?.row.root_id])
  })

  test("#given P and Q under one root #when P->Q and Q->P are sent concurrently from two processes #then both are accepted", async () => {
    const h = open()
    for (const id of ["W", "X", "P", "Q"]) h.session(id)
    const wx = okId(await send(h, "W", "X", "seed"))
    await h.quiesce()
    const xp = okId(await send(h, "X", "P", "p", { cause_delivery_id: wx, turn_id: "x1" }))
    const xq = okId(await send(h, "X", "Q", "q", { cause_delivery_id: wx, turn_id: "x1" }))
    await h.quiesce()
    const results = await Promise.all([
      send(h, "P", "Q", "p->q", { cause_delivery_id: xp }),
      send(h, "Q", "P", "q->p", { cause_delivery_id: xq }),
    ])
    expect(results.map((result) => result.kind)).toEqual(["ok", "ok"])
  })

  test("#given a chain of fresh sessions #when each forwards what it received twelve times #then every hop is accepted and the twelfth carries hop 12", async () => {
    const h = open()
    for (let index = 0; index <= 12; index++) h.session(`H${index}`)
    let cause: string | undefined
    for (let hop = 1; hop <= 12; hop++) {
      cause = okId(
        await send(h, `H${hop - 1}`, `H${hop}`, `hop ${hop}`, cause === undefined ? {} : { cause_delivery_id: cause }),
      )
      await h.quiesce()
    }
    expect((await h.get("H0").store.deliveryView(cause ?? ""))?.row.hop).toBe(12)
  }, 30_000)

  test("#given two sessions answering each other #when the chain passes 64 deliveries #then every delivery is accepted", async () => {
    const h = open()
    h.session("A")
    h.session("B")
    let cause: string | undefined
    for (let hop = 1; hop <= 70; hop++) {
      const [from, to] = hop % 2 === 1 ? ["A", "B"] : ["B", "A"]
      cause = okId(await send(h, from, to, `hop ${hop}`, cause === undefined ? {} : { cause_delivery_id: cause }))
      await h.quiesce()
      // the pair bucket (a rate, not a count) refills one token per 5 s
      h.clock.now += 5_000
    }
    expect((await h.get("A").store.deliveryView(cause ?? ""))?.row.hop).toBe(70)
  }, 60_000)

  test("#given a chain of 70 hops #when each delivery is stored #then its envelope stays the size of the first one (storage grows linearly with the chain, not with its square) and still records its hop", async () => {
    const h = open()
    h.session("A")
    h.session("B")
    const sizes: number[] = []
    let cause: string | undefined
    for (let hop = 1; hop <= 70; hop++) {
      const [from, to] = hop % 2 === 1 ? ["A", "B"] : ["B", "A"]
      cause = okId(await send(h, from, to, "x", cause === undefined ? {} : { cause_delivery_id: cause }))
      const row = (await h.get(to).store.deliveryView(cause))?.row
      if (row === undefined) throw new Error(`delivery ${cause} was not stored`)
      sizes.push(JSON.stringify(row.envelope).length)
      expect(row.hop).toBe(hop)
      await h.quiesce()
      h.clock.now += 5_000
    }
    // Ids and hop digits differ by a few bytes between rows; a stored path would add one durable id per hop.
    expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThan(16)
  }, 60_000)

  // Q 2026-11-19: no per-turn cap on how many sessions one turn may reach; a recovering sender must be able to wake every
  // session it owns from one turn.
  test("#given one sender turn #when it sends to 40 distinct sessions #then every send is delivered", async () => {
    const h = open()
    h.session("F")
    for (let index = 1; index <= 40; index++) h.phantom(`G${index}`)
    const results: string[] = []
    for (let index = 1; index <= 40; index++)
      results.push(summary(await send(h, "F", `G${index}`, "fan", { turn_id: "turn-1" })))
    expect(results).toEqual(Array.from({ length: 40 }, () => "queued_offline"))
  })

  test("#given a pair bucket of 8 #when a 9th send follows at once, a retry replays, and 5 s pass #then the 9th is refused, the retry costs nothing, and one token refills", async () => {
    const h = open()
    h.session("R")
    h.phantom("S")
    for (let index = 1; index <= 8; index++)
      expect(summary(await send(h, "R", "S", `m${index}`, { idempotency_key: `r${index}` }))).toBe("queued_offline")
    const ninth = await send(h, "R", "S", "m9", { idempotency_key: "r9" })
    expect(ninth.kind === "error" && { code: ninth.error.code, guard: ninth.error.details?.guard }).toEqual({
      code: "pair_loop_guard",
      guard: "pair_loop",
    })
    const retry = await send(h, "R", "S", "m3", { idempotency_key: "r3" })
    expect(retry.kind === "ok" && retry.deduplicated).toBe(true)
    h.clock.now += 5_000
    expect(summary(await send(h, "R", "S", "m9", { idempotency_key: "r9" }))).toBe("queued_offline")
    expect(summary(await send(h, "R", "S", "m10", { idempotency_key: "r10" }))).toBe("error:pair_loop_guard")
  })

  test("#given A sends to B in one burst #when the 9th send follows the 8th at once and the refill window then passes #then all 8 deliver, the 9th is refused pair_loop_guard with the measured burst and the wait, and the next send is accepted", async () => {
    const h = open()
    h.session("A")
    h.session("B")
    for (let index = 1; index <= 8; index++)
      expect((await send(h, "A", "B", `burst ${index}`, { idempotency_key: `b${index}` })).kind).toBe("ok")
    const ninth = await send(h, "A", "B", "burst 9", { idempotency_key: "b9" })
    if (ninth.kind !== "error") throw new Error(`expected the 9th send refused, got ${JSON.stringify(ninth)}`)
    expect(ninth.error.code).toBe("pair_loop_guard")
    expect(ninth.error.details).toEqual({ guard: "pair_loop", burst: 8, window_ms: 40_000, retry_after_ms: 5_000 })
    // The message names the sending end of the loop by its principal, whatever its wording.
    expect(ninth.error.message).toContain("session:A")
    h.clock.now += Number(ninth.error.details?.retry_after_ms)
    expect((await send(h, "A", "B", "burst 9", { idempotency_key: "b9" })).kind).toBe("ok")
  })

  test("#given roots are minted by the gateway #when a caller names its own root or continues a delivery it never received #then each is refused, and a chain continued past the root lifetime is delivered under a fresh root", async () => {
    const h = open()
    for (const id of ["A", "B", "C"]) h.session(id)
    const forged = await send(h, "A", "B", "x", { root_id: "root-mine" })
    expect(forged.kind === "error" && forged.error.details?.guard).toBe("forged_root")
    const ab = okId(await send(h, "A", "B", "to B"))
    const stolen = await send(h, "C", "A", "not mine", { cause_delivery_id: ab })
    expect(stolen.kind === "error" && stolen.error.details?.guard).toBe("unknown_cause")
    await h.quiesce()
    // an expired root is bookkeeping only: the chain goes on under a fresh root and keeps its hop count
    h.clock.now += ROOT_LIFETIME_MS + 1
    const late = okId(await send(h, "B", "C", "after the root lifetime", { cause_delivery_id: ab }))
    const lateView = await h.get("B").store.deliveryView(late)
    const firstView = await h.get("A").store.deliveryView(ab)
    expect({ hop: lateView?.row.hop, sameRoot: lateView?.row.root_id === firstView?.row.root_id }).toEqual({
      hop: 2,
      sameRoot: false,
    })
  })

  // #13004 (decision 0027 section 3): a run's cause is the delivery it consumed on either transport. One that no row here
  // holds (it came from another device) continues the hop under a new root; nothing asks where it came from.
  test("#given a run consumed a delivery no row here holds #when it sends #then the send is delivered under a new root with the inbound hop continued", async () => {
    const h = open()
    for (const id of ["A", "B"]) h.session(id)
    const sent = okId(
      await send(h, "A", "B", "continue", { cause_delivery_id: "d-from-another-device", inbound_hop: 2 }),
    )
    const view = await h.get("A").store.deliveryView(sent)
    expect({ hop: view?.row.hop, root: view?.row.root_id.startsWith("root-") }).toEqual({ hop: 3, root: true })
  })

  test("#given one root #when a session keeps fanning out under it across turns #then the 64th and later deliveries of the root are still accepted", async () => {
    const h = open()
    h.session("A")
    h.session("F")
    const seed = okId(await send(h, "A", "F", "seed"))
    await h.quiesce()
    const outcomes: string[] = []
    for (let index = 0; index < 65; index++) {
      h.phantom(`N${index}`)
      outcomes.push(
        summary(
          await send(h, "F", `N${index}`, "fan", { cause_delivery_id: seed, turn_id: `t${Math.floor(index / 16)}` }),
        ),
      )
    }
    expect(outcomes.filter((outcome) => outcome === "queued_offline")).toHaveLength(65)
    // 65 sequential fsync'd (`synchronous=FULL`) transactions: measured 5.2-5.3 s at load ~370 and
    // 8.8-13.7 s at load ~450 on a heavily loaded 14-core host, so bun's 5 s default cannot hold it.
  }, 60_000)
})

describe("workspace_scope", () => {
  test("#given two git repositories #when a session sends across them #then it is scope_denied without all_scope and accepted with it", async () => {
    const h = open()
    const root = realpathSync(mkdtempSync(join(tmpdir(), "omo-gateway-scope-")))
    try {
      // A real global config with the hermetic maintenance settings, not /dev/null: the inits and
      // commits here must not race a detached auto-maintenance child (#15109).
      writeFileSync(join(root, "gitconfig"), HERMETIC_GIT_CONFIG)
      const env = { ...process.env, HOME: root, GIT_CONFIG_GLOBAL: join(root, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" }
      const repos = ["one", "two"].map((name) => {
        const repo = join(root, name)
        mkdirSync(repo)
        execFileSync("git", ["-c", "core.hooksPath=/dev/null", "init", "-q", repo], { env, windowsHide: true })
        return repo
      })
      h.session("A", { cwd: repos[0] })
      h.session("B", { cwd: repos[1] })
      expect(summary(await send(h, "A", "B", "cross"))).toBe("error:scope_denied")
      expect(summary(await send(h, "A", "B", "cross", { all_scope: true }))).toBe("new_turn")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("cli_sender_principal", () => {
  test("#given a bindingless CLI send #when it lands #then the row carries the cli origin and principal and the target sees an external provenance header", async () => {
    const h = open()
    const b = h.session("B")
    const cli = h.engineFor(h.store())
    const result = await cli.deliver({
      sender: { kind: "cli", uid: 501, user: "tester" },
      target: "B",
      text: "from the shell",
    })
    const id = okId(result)
    await h.quiesce()
    const row = (await b.store.deliveryView(id))?.row
    expect({ sender: row?.sender, origin: row?.envelope.origin }).toEqual({
      sender: "cli:501",
      origin: {
        external: { platform: "cli", account_id: "tester", chat_id: "@cli", thread_id: "@chat", message_id: id },
      },
    })
    const text = b.runtime.textOf(id) ?? ""
    expect(text.split("\n")[0]).toStartWith("From unclassified / ")
    expect(text.split("\n")[0]).toContain("source=external")
    expect(text.split("\n")[2]).toBe(JSON.stringify("from the shell"))
    expect(b.runtime.senderOf(id)).toEqual({
      sender: { kind: "command_line", user: "tester" },
      display_text: "From unclassified / fixture\nfrom the shell",
    })
  })

  test("#given a named session sends to another #when it lands #then the receiver is told the sending session's id and name and the message as written, apart from the provenance header the model reads", async () => {
    const h = open()
    h.session("A")
    const b = h.session("B")
    const named = h.engineFor(h.store())
    const result = await named.deliver({
      sender: { kind: "session", durable_id: "A", name: "planner" },
      target: "B",
      text: "review the diff",
    })
    const id = okId(result)
    await h.quiesce()
    expect(b.runtime.senderOf(id)).toEqual({
      sender: { kind: "agent", session_id: "A", name: "planner" },
      display_text: 'From unclassified / fixture / session "planner"\nreview the diff',
    })
    expect((b.runtime.textOf(id) ?? "").split("\n")[0]).toContain('/ session "planner" [OMO_GATEWAY v=1 ')
    expect((b.runtime.textOf(id) ?? "").split("\n")[0]).toContain("source=peer_agent")

    const unnamed = await named.deliver({
      sender: { kind: "session", durable_id: "A" },
      target: "B",
      text: "and the tests",
    })
    await h.quiesce()
    expect(b.runtime.senderOf(okId(unnamed))).toEqual({
      sender: { kind: "agent", session_id: "A" },
      display_text: "From unclassified / fixture\nand the tests",
    })
  })
})

describe("held_draft_quiescence", () => {
  test("#given the receiver holds a draft #when a delivery arrives and inbox wakes repeat #then the drain writes nothing and keeps the marker until the user submits", async () => {
    const h = open()
    h.session("A")
    const b = h.session("B")
    b.runtime.typeDraft()
    const id = okId(await send(h, "A", "B", "later"))
    const marker = join(gatewayInboxDirectory(h.agentDir, "B"), id)
    const before = await b.store.stats()
    await b.drain.drain({ reason: "inbox" })
    await b.drain.drain({ reason: "inbox" })
    const after = await b.store.stats()
    const row = (await b.store.deliveryView(id))?.row
    expect({
      writes: after.writes - before.writes,
      marker: existsSync(marker),
      state: row?.state,
      attempt: row?.attempt,
    }).toEqual({ writes: 0, marker: true, state: "queued", attempt: 0 })
    b.runtime.submitDraft()
    await b.drain.drain({ reason: "submission" })
    b.runtime.endTurn()
    await h.quiesce()
    expect({
      state: (await b.store.deliveryView(id))?.row.state,
      marker: existsSync(marker),
      entries: b.runtime.transcriptEntries(id),
    }).toEqual({ state: "applied", marker: false, entries: 1 })
  })
})

describe("busy_admission", () => {
  // senpi#7890: `busy` means the engine enqueued nothing and the delivery stays with its sender; it is never admitted.
  test("#given the receiver answers busy #when a delivery arrives #then it stays queued and nothing is enqueued, and it is admitted once the receiver accepts", async () => {
    const h = open()
    h.session("A")
    const b = h.session("B")
    b.runtime.answersBusy = true
    const id = okId(await send(h, "A", "B", "later"))
    await b.drain.drain({ reason: "inbox" })
    expect({ state: (await b.store.deliveryView(id))?.row.state, enqueued: b.runtime.enqueueCalls }).toEqual({
      state: "queued",
      enqueued: [],
    })
    b.runtime.answersBusy = false
    await b.drain.drain({ reason: "inbox" })
    expect(b.runtime.enqueueCalls.map((call) => call.delivery_id)).toEqual([id])
  })
})

describe("held_target", () => {
  // senpi#7014: an idle session under a hold that is not only `unattended` keeps a peer delivery as a held notice and
  // answers admission `held`. The sender is told the delivery waits on that hold; it is never answered started.
  test("#given an idle target whose engine holds it #when A sends auto #then the answer is queued waiting on the hold and no turn starts", async () => {
    const h = open()
    h.session("A")
    const target = h.session("T")
    target.runtime.sessionHolds = ["session_hold"]
    const result = await send(h, "A", "T", "are you there")
    expect(result).toMatchObject({ kind: "ok", delivery: { kind: "follow_up", waiting_on: { kind: "hold" } } })
    expect(target.runtime.enqueueCalls).toEqual([])
  })
})
