import { afterEach, expect, test } from "bun:test"
import { join } from "node:path"

import { createInboxDrain } from "./drain"
import type { GatewayStore } from "./store"
import { FakeSessionRuntime } from "./testing/fake-runtime"
import { createGatewayHarness, type GatewayHarness } from "./testing/harness"

/**
 * #18164: wakes arrive two to six at a time when an answer starts and when messages land, and each
 * one used to queue a drain pass of its own, re-reading the store for an unchanged input. A pass
 * reads the store only once it begins, so wakes that arrive before then share it; a wake that
 * arrives while a pass is running gets the next pass, which later wakes share the same way.
 */
let harness: GatewayHarness | undefined
afterEach(async () => {
  await harness?.dispose()
  harness = undefined
})

test("#given wakes arriving before a pass begins and during a pass #when they drain #then each batch shares one pass and a later wake gets its own", async () => {
  // given a drain whose passes are counted at the reconcile barrier, the first of them held open
  const h = (harness = createGatewayHarness())
  const base = h.store()
  let passes = 0
  let releaseFirst: () => void = () => undefined
  const firstHeld = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  let firstEntered: () => void = () => undefined
  const firstPassEntered = new Promise<void>((resolve) => {
    firstEntered = resolve
  })
  const store: GatewayStore = {
    ...base,
    reconcile: async (request) => {
      passes += 1
      if (passes === 1) {
        firstEntered()
        await firstHeld
      }
      return base.reconcile(request)
    },
  }
  const sessionPath = join(h.agentDir, "sessions", "B.jsonl")
  const runtime = new FakeSessionRuntime(sessionPath, "B", h.agentDir)
  const drain = createInboxDrain({
    store,
    runtime,
    durableId: "B",
    sessionPath: () => sessionPath,
    now: () => h.clock.now,
  })

  // when three wakes arrive before any pass can begin, they share the one pass and its result
  const burst = [drain.drain({ reason: "inbox" }), drain.drain({ reason: "idle" }), drain.drain({ reason: "emitted" })]
  await firstPassEntered
  expect(passes).toBe(1)

  // and two wakes arrive while that pass is running, they share the next pass, not the running one
  const during = [drain.drain({ reason: "inbox" }), drain.drain({ reason: "command" })]
  releaseFirst()
  const burstResults = await Promise.all(burst)
  const duringResults = await Promise.all(during)

  // then exactly two passes ran, and every wake in a batch saw its pass's result
  expect(passes).toBe(2)
  expect(burstResults[1]).toBe(burstResults[0])
  expect(burstResults[2]).toBe(burstResults[0])
  expect(duringResults[1]).toBe(duringResults[0])
  expect(duringResults[0]).not.toBe(burstResults[0])

  // a wake after both passes gets a pass of its own
  await drain.drain({ reason: "inbox" })
  expect(passes).toBe(3)
  drain.stop()
})
