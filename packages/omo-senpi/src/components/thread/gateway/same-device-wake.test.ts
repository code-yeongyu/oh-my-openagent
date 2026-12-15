import { afterEach, describe, expect, test } from "bun:test"
import { appendFileSync, statSync } from "node:fs"
import { join } from "node:path"

import { writeSessionFile } from "../wake/testing/fake-wake-host"
import { createLocalTransport } from "./local-transport"
import { resultFromRow } from "./result"
import { createSameDeviceWake } from "./same-device-wake"
import { createGatewayHarness, type GatewayHarness } from "./testing/harness"
import type { OutboundDelivery } from "./transport"

// The same-device leg behind its switch (#13037 design 5.3, A3.1.6) and what a queued row answers (A2.6, A2.11).

let harness: GatewayHarness | undefined
afterEach(async () => {
  await harness?.dispose()
  harness = undefined
})

function delivery(target: string): OutboundDelivery {
  return {
    sender: { kind: "session", durable_id: "a" },
    caller_id: "a",
    target: { kind: "local", thread_id: target },
    text: "hello",
    mode: "auto",
    idempotency_key: `k-${target}-${Math.random()}`,
    args: {},
  }
}

function setup(options: {
  readonly enabled: boolean
  readonly carrier: boolean
  readonly header?: Record<string, unknown>
}) {
  const h = (harness = createGatewayHarness())
  const sender = h.session("a")
  h.phantom("t")
  const sessions = join(h.agentDir, "sessions")
  const sessionFile = writeSessionFile(sessions, "t", options.header ?? {})
  const carried: string[] = []
  const transport = createLocalTransport(
    sender.engine,
    createSameDeviceWake({
      store: sender.store,
      sessionsDirectory: sessions,
      enabled: () => options.enabled,
      ...(options.carrier
        ? {
            carrier: {
              wake: async (durableId: string) => {
                carried.push(durableId)
              },
            },
          }
        : {}),
    }),
  )
  return { h, sender, transport, carried, sessionFile }
}

describe("the same-device switch", () => {
  test("#given the default switch (off) #when a session sends to one that is not running #then it is queued offline as today and no wake row is written", async () => {
    const { sender, transport, carried } = setup({ enabled: false, carrier: true })
    expect(await transport.deliver(delivery("t"))).toMatchObject({ kind: "ok", delivery: { kind: "queued_offline" } })
    expect(await sender.store.woken.list()).toEqual([])
    expect(carried).toEqual([])
  })

  test("#given the switch on and a sender that is a carrier #when it sends #then the wake row is written, the carrier takes it, and the answer is queued waiting on the wake", async () => {
    const { sender, transport, carried } = setup({ enabled: true, carrier: true })
    const result = await transport.deliver(delivery("t"))
    expect(result.kind === "ok" && result.delivery).toEqual({
      kind: "follow_up",
      queue_position: 1,
      waiting_on: { kind: "wake" },
    })
    expect(await sender.store.woken.list()).toMatchObject([{ durable_id: "t", state: "requested" }])
    expect(carried).toEqual(["t"])
  })

  test("#given the switch on and no carrier running #when it sends #then the answer preserves the reopen action with wake_unavailable", async () => {
    const { sender, transport } = setup({ enabled: true, carrier: false })
    expect(await transport.deliver(delivery("t"))).toMatchObject({
      kind: "ok",
      delivery: {
        kind: "queued_offline",
        reason: "wake_unavailable",
        next_action: { resume: "reopen", tool: "thread_create", thread: "t" },
      },
    })
    expect(await sender.store.woken.list()).toMatchObject([{ durable_id: "t", state: "requested" }])
  })

  test("#given a session the carrier found held by a hold a delivery cannot release, its file unchanged since #when a session sends to it #then the answer is queued waiting on the hold, and no wake is requested that the carrier would refuse (#15457)", async () => {
    const { sender, transport, carried, sessionFile } = setup({ enabled: true, carrier: true })
    await sender.store.sessionWait.write({
      durable_id: "t",
      wait: "held",
      hold_kinds: ["session_hold"],
      file_size: statSync(sessionFile).size,
    })
    const result = await transport.deliver(delivery("t"))
    expect(result.kind === "ok" && result.delivery).toEqual({
      kind: "follow_up",
      queue_position: 1,
      // The hold carries its own advice (#15457); the delivery itself carries no reopen action, since it is not offline.
      waiting_on: { kind: "hold", next_action: expect.any(String) },
    })
    expect(await sender.store.woken.list()).toEqual([])
    expect(carried).toEqual([])
  })

  test.each<[string, "held" | "waiting", readonly string[], boolean]>([
    ["a held state whose session file has grown since (a person may have resumed it)", "held", ["session_hold"], true],
    ["a held state made only of holds a delivery releases", "held", ["unattended"], false],
    ["a person's wait, which the carrier opens again", "waiting", [], false],
  ])(
    "#given %s #when a session sends to it #then the wake is requested and the carrier takes it",
    async (_label, wait, holdKinds, grown) => {
      const { sender, transport, carried, sessionFile } = setup({ enabled: true, carrier: true })
      await sender.store.sessionWait.write({
        durable_id: "t",
        wait,
        hold_kinds: holdKinds,
        file_size: statSync(sessionFile).size,
      })
      if (grown) appendFileSync(sessionFile, "{}\n")
      expect(await transport.deliver(delivery("t"))).toMatchObject({
        kind: "ok",
        delivery: { kind: "follow_up", waiting_on: { kind: "wake" } },
      })
      expect(await sender.store.woken.list()).toMatchObject([{ durable_id: "t", state: "requested" }])
      expect(carried).toEqual(["t"])
    },
  )

  test.each<[string, Record<string, unknown>]>([
    ["a child session", { spawnedBy: { parentSessionId: "p", rootSessionId: "p", taskId: "x" } }],
    ["a session of a kind this build does not know", { kind: "robot" }],
  ])(
    "#given the switch on and %s as the target #when it sends #then it stays queued offline and nothing is requested",
    async (_label, header) => {
      const { sender, transport, carried } = setup({ enabled: true, carrier: true, header })
      expect(await transport.deliver(delivery("t"))).toMatchObject({ kind: "ok", delivery: { kind: "queued_offline" } })
      expect(await sender.store.woken.list()).toEqual([])
      expect(carried).toEqual([])
    },
  )
})

describe("what a queued row answers", () => {
  test("#given a woken row, a held state and a person's wait #when the session's waiting is read #then a hold comes before the wake, and a person's wait reads approval", async () => {
    const h = (harness = createGatewayHarness())
    const store = h.store()
    expect(await store.sessionWait.waitingOn({ durable_id: "t" })).toBeNull()
    await store.woken.request({ durable_id: "t", session_file: "/sessions/t.jsonl" })
    expect(await store.sessionWait.waitingOn({ durable_id: "t" })).toEqual({ kind: "wake" })
    await store.sessionWait.write({ durable_id: "t", wait: "held", hold_kinds: ["session_hold"], file_size: 1 })
    expect(await store.sessionWait.waitingOn({ durable_id: "t" })).toEqual({ kind: "hold" })
    await store.sessionWait.write({ durable_id: "t", wait: "waiting", hold_kinds: [], file_size: 1 })
    expect(await store.sessionWait.waitingOn({ durable_id: "t" })).toEqual({ kind: "approval" })
  })

  test("#given a row the engine answered started while the session is held #when it is answered #then the wait is reported before the admission kind, naming this device", async () => {
    const h = (harness = createGatewayHarness())
    const sender = h.session("a")
    h.phantom("t")
    const sent = await sender.engine.deliver({ sender: { kind: "session", durable_id: "a" }, target: "t", text: "x" })
    if (sent.kind !== "ok") throw new Error("send refused")
    const [row] = await sender.store.list({ target_durable_id: "t" })
    if (row === undefined) throw new Error("no row")
    const started = { ...row, state: "admitted" as const, admission_kind: "started", turn_epoch: 1 }
    expect(resultFromRow(started, 1, null, false, false, { kind: "hold", device: "dev-here" })).toMatchObject({
      delivery: { kind: "follow_up", waiting_on: { kind: "hold", device: "dev-here" } },
    })
    expect(resultFromRow(started, 1, null, false, false)).toMatchObject({ delivery: { kind: "new_turn" } })
  })

  test("#given a row the engine answered held (a Stop or an interrupted run a peer cannot release, senpi#7014) #when it is answered #then it is queued waiting on a hold, never started", async () => {
    const h = (harness = createGatewayHarness())
    const sender = h.session("a")
    h.phantom("t")
    const sent = await sender.engine.deliver({ sender: { kind: "session", durable_id: "a" }, target: "t", text: "x" })
    if (sent.kind !== "ok") throw new Error("send refused")
    const [row] = await sender.store.list({ target_durable_id: "t" })
    if (row === undefined) throw new Error("no row")
    const held = { ...row, state: "admitted" as const, admission_kind: "held", turn_epoch: 0 }
    expect(resultFromRow(held, 1, null, false, false)).toMatchObject({
      delivery: { kind: "follow_up", queue_position: 1, waiting_on: { kind: "hold" } },
    })
  })
})
