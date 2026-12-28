import { afterEach, expect, test } from "bun:test"
import { linkSync, readdirSync, statSync } from "node:fs"
import { join } from "node:path"

import { WAKE_LEASE_MS } from "../gateway/constants"
import { createInboxDrain } from "../gateway/drain"
import { FakeSessionRuntime } from "../gateway/testing/fake-runtime"
import { createGatewayHarness } from "../gateway/testing/harness"
import { createCarrier } from "./carrier"
import { connectCarrierHost } from "./carrier-connection"
import { STOPPED, startFakeEngineHost } from "./testing/fake-engine-host"
import { writeSessionFile } from "./testing/fake-wake-host"

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

// #16797: the opener disappeared between start and open_session. The live terminal owns
// the transcript and the delivery arrives just before the abandoned lease expires.
async function abandonedOpening(errorCode?: string) {
  const h = createGatewayHarness()
  cleanups.push(() => h.dispose())
  const host = await startFakeEngineHost({
    openRefusal: () => (errorCode ? { success: false, error: errorCode, errorCode } : undefined),
  })
  cleanups.push(() => host.close())
  const sessionsDirectory = join(h.agentDir, "sessions")
  const sessionPath = writeSessionFile(sessionsDirectory, "B")
  const owner = h.store()
  const store = h.store()
  const key = { durable_id: "B" }
  await owner.woken.request({ ...key, session_file: sessionPath })
  expect(await owner.woken.start(key)).toMatchObject({ kind: "started" })
  h.clock.now += WAKE_LEASE_MS - 1
  h.phantom("B")
  const sender = h.session("A")
  const runtime = new FakeSessionRuntime(sessionPath, "B", "/tmp")
  const drain = createInboxDrain({
    store,
    runtime,
    durableId: "B",
    sessionPath: () => sessionPath,
    now: () => h.clock.now,
    wakeGated: () => store.woken.gated(key),
  })
  let replaceDuringOpen = false
  const carrier = createCarrier({
    store,
    sessionsDirectory,
    ensureHost: async () => {
      if (replaceDuringOpen) {
        h.clock.now += WAKE_LEASE_MS
        await owner.woken.takeOver(key)
      }
    },
    connect: () => connectCarrierHost({ socket: host.socketPath, keyRoot: () => h.agentDir }),
    sameDevice: () => true,
    schedule: () => () => undefined,
  })
  cleanups.push(() => carrier.stop())
  async function enqueue(mode: "auto" | "follow_up" = "auto") {
    const sent = await sender.engine.deliver({
      sender: { kind: "session", durable_id: "A" },
      target: "B",
      text: "hello",
      mode,
    })
    if (sent.kind !== "ok") throw new Error(`delivery failed: ${sent.kind}`)
    return sent
  }
  return {
    carrier,
    drain,
    enqueue,
    h,
    host,
    key,
    runtime,
    sessionPath,
    store,
    replace: () => {
      replaceDuringOpen = true
    },
  }
}

test("#given a live terminal #when an expired opener meets its owner #then a fresh marker admits the row once", async () => {
  const { carrier, drain, enqueue, h, runtime, store } = await abandonedOpening("session_path_in_use")
  const sent = await enqueue()
  const inbox = join(h.agentDir, "gateway", "inbox", "B")
  const [name] = readdirSync(inbox)
  if (name === undefined) throw new Error("expected an inbox marker")
  const marker = join(inbox, name)
  // Windows file numbers exceed 2^53, so they are compared as bigint, and a second link keeps the old number taken (#17955).
  linkSync(marker, join(h.agentDir, "old-marker"))
  const fileNumber = () => statSync(marker, { bigint: true }).ino
  const before = fileNumber()
  await carrier.sweep()
  await drain.drain({ reason: "inbox" })
  expect(runtime.enqueueCalls).toEqual([])

  h.clock.now++
  await carrier.sweep()

  expect(await store.woken.list()).toEqual([])
  expect(fileNumber()).not.toBe(before)
  await drain.drain({ reason: "inbox" })
  h.clock.now += WAKE_LEASE_MS
  await carrier.sweep()
  await drain.drain({ reason: "inbox" })
  expect(runtime.enqueueCalls).toEqual([{ lane: "start", delivery_id: sent.delivery_id }])
})

test("#given a newer lease while opening #when the stale response arrives #then only the stale attachment is released", async () => {
  const { carrier, enqueue, h, host, key, replace, store } = await abandonedOpening()
  await enqueue()
  replace()
  h.clock.now++
  await carrier.sweep()
  expect(await store.woken.list()).toMatchObject([{ generation: 3, state: "opening", opened_at: null }])
  expect(await store.woken.wakeCount(key)).toBe(0)
  expect(host.frames.filter((frame) => frame.type === "release_attachment")).toHaveLength(1)
  expect(host.frames.some((frame) => frame.type === "wake" || frame.type === "release_session")).toBe(false)
})

test("#given a transient takeover refusal #when the sweep returns #then the gate is down and a retry is scheduled", async () => {
  const { carrier, enqueue, h, store } = await abandonedOpening("host_stopping")
  await enqueue()
  h.clock.now++
  await carrier.sweep()
  expect(await store.woken.list()).toMatchObject([
    { state: "requested", attempts: 1, next_attempt_at: h.clock.now + 10_000 },
  ])
})

test("#given an expired opening #when the replacement opens #then it activates before asking the engine to drain", async () => {
  const { carrier, enqueue, h, host, store } = await abandonedOpening()
  await enqueue()
  h.clock.now++
  await carrier.sweep()
  expect(await store.woken.list()).toMatchObject([{ state: "open", generation: 2, opened_at: h.clock.now }])
  expect(host.frames.filter((frame) => frame.type === "wake")).toHaveLength(1)
})

test("#given a held session #when a takeover opens it #then it stays held without a wake", async () => {
  const { carrier, enqueue, h, host, key, sessionPath, store } = await abandonedOpening()
  host.setSnapshot(sessionPath, STOPPED)
  await enqueue()
  h.clock.now++
  await carrier.sweep()
  expect(await store.sessionWait.read(key)).toMatchObject({ wait: "held" })
  expect(host.frames.filter((frame) => frame.type === "wake")).toEqual([])
})

test("#given a promised follow-up #when a terminal draft outlasts takeover #then its promised turn starts once after the draft clears", async () => {
  const { carrier, drain, enqueue, h, runtime } = await abandonedOpening("session_path_in_use")
  const sent = await enqueue("follow_up")
  if (!("turn_id" in sent.delivery) || sent.delivery.turn_id === undefined) throw new Error("missing promised turn")
  runtime.typeDraft()
  h.clock.now++
  await carrier.sweep()
  await drain.drain({ reason: "inbox" })
  expect(runtime.enqueueCalls).toEqual([])
  runtime.clearDraft()
  await drain.drain({ reason: "inbox" })
  await drain.drain({ reason: "inbox" })
  expect(String(runtime.epoch)).toBe(sent.delivery.turn_id)
  expect(runtime.enqueueCalls).toEqual([{ lane: "start", delivery_id: sent.delivery_id }])
})
