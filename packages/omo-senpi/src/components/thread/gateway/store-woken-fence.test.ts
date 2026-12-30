import { Database } from "bun:sqlite"
import { afterEach, expect, test } from "bun:test"
import { mkdirSync, rmSync } from "node:fs"

import { WAKE_LEASE_MS } from "./constants"
import { gatewayDatabasePath, gatewayWakeMarkerPath } from "./paths"
import type { GatewayStore } from "./store"
import { createGatewayHarness, type GatewayHarness } from "./testing/harness"
import { settled } from "./testing/settled"
import type { WokenSessionFence } from "./woken-types"

let harness: GatewayHarness | undefined
afterEach(async () => {
  await harness?.dispose()
  harness = undefined
})

const key = { durable_id: "s1" }
const wake = { ...key, session_file: "/sessions/s1.jsonl" }

async function start(store: GatewayStore): Promise<WokenSessionFence> {
  await store.woken.request(wake)
  const result = await store.woken.start(key)
  if (result.kind !== "started") throw new Error(result.kind)
  return { ...key, generation: result.row.generation }
}

async function rejectsStaleWrites(store: GatewayStore, stale: WokenSessionFence): Promise<void> {
  const before = await store.woken.list()
  const lost = { kind: "lost_lease" } as const
  expect(await store.woken.renew(stale)).toEqual(lost)
  expect(await store.woken.setState({ ...stale, state: "open" })).toEqual(lost)
  expect(await store.woken.recordWaiting(stale)).toEqual(lost)
  expect(await store.woken.clearWaiting(stale)).toEqual(lost)
  expect(await store.woken.retryLater(stale)).toEqual(lost)
  expect(await store.woken.waitForPerson(stale)).toEqual(lost)
  expect(await store.woken.end(stale)).toEqual(lost)
  expect(await store.woken.list()).toEqual(before)
}

for (const release of ["retryLater", "waitForPerson"] as const) {
  test(`#given a lease returned by ${release} #when stale writes arrive #then the requested row keeps its deadline`, async () => {
    const h = (harness = createGatewayHarness())
    const owner = h.store()
    const lease = await start(owner)
    const released = await owner.woken[release](lease)
    if (!("row" in released)) throw new Error(released.kind)
    await rejectsStaleWrites(owner, lease)
    const requested = { ...key, generation: released.row.generation, requested: true } as const
    const other = h.store()
    expect(await other.woken.renew(requested)).toEqual({ kind: "lost_lease" })
    const waiting = await other.woken.waitForPerson(requested)
    if (waiting.kind !== "ok" || waiting.row.next_attempt_at === null) throw new Error(waiting.kind)
    h.clock.now = waiting.row.next_attempt_at
    const next = await start(other)
    expect(next.generation).toBe(lease.generation + 1)
    expect(await owner.woken.end(requested)).toEqual({ kind: "lost_lease" })
    expect(await other.woken.end(next)).toEqual({ kind: "ended" })
  })
}

for (const exit of ["end", "last retry"] as const) {
  test(`#given a takeover followed by ${exit} #when the same session is reopened #then all earlier leases stay retired`, async () => {
    const h = (harness = createGatewayHarness())
    const first = h.store()
    const stale = await start(first)
    h.clock.now += WAKE_LEASE_MS
    const second = h.store()
    const taken = await second.woken.takeOver(key)
    if (taken.kind !== "taken_over") throw new Error(taken.kind)
    let last = { ...key, generation: taken.row.generation }
    if (exit === "end") {
      expect(await second.woken.end(last)).toEqual({ kind: "ended" })
    } else {
      for (let attempt = 1; attempt < 3; attempt++) {
        const deferred = await second.woken.retryLater(last)
        if (deferred.kind !== "deferred" || deferred.row.next_attempt_at === null) throw new Error(deferred.kind)
        h.clock.now = deferred.row.next_attempt_at
        last = await start(second)
      }
      expect(await second.woken.retryLater(last)).toEqual({ kind: "failed", attempts: 3 })
    }
    await first.dispose()
    await second.dispose()
    const reopened = h.store()
    const current = await start(reopened)
    await rejectsStaleWrites(h.store(), stale)
    await rejectsStaleWrites(reopened, last)
    expect(current.generation).toBeGreaterThan(last.generation)
    expect(await reopened.woken.gated(key)).toBe(true)
    expect(await reopened.woken.renew(current)).toMatchObject({ kind: "renewed" })
  })
}

test("#given a reused request object #when the current lease exhausts its retries #then the row is retired", async () => {
  const h = (harness = createGatewayHarness())
  const store = h.store()
  const queued = { ...key, requested: true } as const
  for (let attempt = 1; attempt <= 3; attempt++) {
    const lease = { ...queued, ...(await start(store)) }
    const retry = await store.woken.retryLater(lease)
    if (attempt === 3) {
      expect(retry).toEqual({ kind: "failed", attempts: 3 })
    } else {
      if (retry.kind !== "deferred" || retry.row.next_attempt_at === null) throw new Error(retry.kind)
      h.clock.now = retry.row.next_attempt_at
    }
  }
  expect(await store.woken.list()).toEqual([])
})

test("#given an expired lease #when it is released while takeover waits for the writer #then the request stays unleased", async () => {
  const h = (harness = createGatewayHarness())
  const owner = h.store()
  const lease = await start(owner)
  const other = h.store({ _test: { busyTimeoutMs: 10, lockWaitMaxMs: 2000 } })
  await other.woken.list()
  h.clock.now += WAKE_LEASE_MS
  const db = new Database(gatewayDatabasePath(h.agentDir))
  let released = false
  const off = other.onEvent((event) => {
    if (released || event.kind !== "busy" || event.op !== "woken_take_over") return
    db.exec("COMMIT")
    released = true
  })
  try {
    db.exec("BEGIN IMMEDIATE")
    db.query(
      "UPDATE woken_sessions SET state = 'requested', lease_owner = NULL, lease_expires_at = NULL WHERE generation = ?",
    ).run(lease.generation)
    const outcome = await other.woken.takeOver(key)
    expect(released).toBe(true)
    expect(outcome).toMatchObject({ kind: "not_leased" })
    expect(await owner.woken.list()).toMatchObject([{ state: "requested", lease_owner: null, lease_expires_at: null }])
  } finally {
    off()
    db.close()
  }
})

test("#given a requested row #when cleanup is repeated after recreation #then only the new request can be ended", async () => {
  const h = (harness = createGatewayHarness())
  const store = h.store()
  const first = await store.woken.request(wake)
  const old = { ...key, generation: first.row.generation, requested: true } as const
  expect(await store.woken.end(old)).toEqual({ kind: "ended" })
  const next = await store.woken.request(wake)
  expect(await store.woken.end(old)).toEqual({ kind: "lost_lease" })
  const current = { ...old, generation: next.row.generation }
  expect(await store.woken.end(current)).toEqual({ kind: "ended" })
})

test("#given a later deletion of an older generation #when a session is recreated #then the generation floor cannot regress", async () => {
  const h = (harness = createGatewayHarness())
  const store = h.store()
  const other = await store.woken.request({ durable_id: "s2", session_file: "/sessions/s2.jsonl" })
  await start(store)
  h.clock.now += WAKE_LEASE_MS
  const successor = h.store()
  const takeover = await successor.woken.takeOver(key)
  if (takeover.kind !== "taken_over") throw new Error(takeover.kind)
  const retired = { ...key, generation: takeover.row.generation }
  expect(await successor.woken.end(retired)).toEqual({ kind: "ended" })
  expect(await store.woken.end({ durable_id: "s2", generation: other.row.generation, requested: true })).toEqual({
    kind: "ended",
  })
  const fresh = await start(store)
  expect(fresh.generation).toBeGreaterThan(retired.generation)
  await rejectsStaleWrites(successor, retired)
})

test("#given a failure publishing the wake marker #when deletion rolls back #then both the row and its generation floor roll back", async () => {
  const h = (harness = createGatewayHarness())
  const store = h.store()
  const lease = await start(store)
  const marker = gatewayWakeMarkerPath(h.agentDir)
  rmSync(marker)
  mkdirSync(marker)
  try {
    expect((await settled(store.woken.end(lease))).error).toBeDefined()
  } finally {
    rmSync(marker, { recursive: true })
  }
  expect(await store.woken.renew(lease)).toMatchObject({ kind: "renewed" })
  const other = await store.woken.request({ durable_id: "s2", session_file: "/sessions/s2.jsonl" })
  expect(other.row.generation).toBe(0)
  expect(await store.woken.end(lease)).toEqual({ kind: "ended" })
})
