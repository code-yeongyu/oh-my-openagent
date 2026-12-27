import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { ThreadToolResult } from "../contracts"
import { createGatewayStore, type GatewayStore } from "../gateway/store"
import { createReceipts, RECEIPT_HORIZON_MS, RECEIPT_RECOVERY_MAX_KEYS, withReceiptExpiry } from "./receipts"

// #14951 review 6064335726 (HIGH): a control call's idempotency key acts at most once WITHIN its horizon, on the one
// receipt protocol the tools and the thread SDK both run. Driven over a real gateway store on a virtual clock; the body
// counts its effects, so a second effect anywhere fails the case.

const dirs: string[] = []
const stores: GatewayStore[] = []
afterEach(async () => {
  for (const store of stores.splice(0)) await store.dispose()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const T0 = 1_800_000_000_000

for (const operation of ["thread_list", "thread_read"] as const) {
  test(`#given completed ${operation} repeats #when one is cancelled and another fails #then neither touches the row or reserves recovery`, async () => {
    let state: "replay" | "in_progress" | "accepted" = "replay"
    const writes: string[] = []
    const receipts = createReceipts(
      {
        toolReceiptBegin: async () => ({ kind: state, expires_at: T0 + RECEIPT_HORIZON_MS, result: { kind: "ok" } }),
        toolReceiptSettle: async () => {
          writes.push("settle")
          return true
        },
        toolReceiptRelease: async () => {
          writes.push("release")
          return false
        },
      },
      () => T0,
    )
    const scope = { operation, principal: "cli:501", idempotency_key: "read" }
    const other = { ...scope }
    expect(await receipts.admit(scope, {})).toMatchObject({ kind: "run" })
    expect(await receipts.admit(other, {})).toMatchObject({ kind: "run" })
    await receipts.abandon(scope, undefined)
    await receipts.fail(other, new Error("read failed"))
    expect(writes).toEqual([])
    // A leaked recovery slot would incorrectly take over this reservation.
    state = "in_progress"
    expect(await receipts.admit(scope, {})).toMatchObject({
      kind: "answer",
      result: { error: { code: "idempotency_in_progress" } },
    })
    state = "accepted"
    await receipts.admit(scope, {})
    await receipts.settle(scope, { kind: "ok", scope: "workspace", threads: [] }, undefined)
    expect(writes).toEqual(["settle"])
  })
}

function world() {
  const agentDir = mkdtempSync(join(tmpdir(), "receipts-horizon-"))
  dirs.push(agentDir)
  const clock = { now: T0 }
  const open = () => {
    const store = createGatewayStore({ agentDir, now: () => clock.now })
    stores.push(store)
    return createReceipts(store, () => clock.now)
  }
  let effects = 0
  const call = async (receipts: ReturnType<typeof createReceipts>, key: string, args: unknown = { thread: "t-1" }) => {
    const scope = { principal: "cli:501", operation: "thread_close" as const, idempotency_key: key }
    const admission = await receipts.admit(scope, args, { explicit: true })
    if (admission.kind === "answer") return admission.result
    effects += 1
    const result: ThreadToolResult = {
      kind: "ok",
      thread: "t-1",
      closed: true,
      reason: "closed",
      dropped_deliveries: [],
    }
    await receipts.settle(scope, result, admission.retrying)
    return withReceiptExpiry(result, admission.expires_at)
  }
  return { clock, open, call, effects: () => effects }
}

describe("the repeat horizon of a control call's idempotency key", () => {
  test("#given a keyed call #when it is repeated one ms before the horizon #then it answers the first outcome with the same expiry and acts once", async () => {
    const w = world()
    const receipts = w.open()
    const first = await w.call(receipts, "k")
    w.clock.now = T0 + RECEIPT_HORIZON_MS - 1
    const again = await w.call(receipts, "k")
    expect(w.effects()).toBe(1)
    expect(again).toEqual(first)
    expect(first).toMatchObject({ receipt_expires_at: new Date(T0 + RECEIPT_HORIZON_MS).toISOString() })
  })

  test("#given a keyed call #when it is repeated at the horizon #then the key is a new call and acts again", async () => {
    const w = world()
    const receipts = w.open()
    await w.call(receipts, "k")
    w.clock.now = T0 + RECEIPT_HORIZON_MS
    const later = await w.call(receipts, "k")
    expect(w.effects()).toBe(2)
    expect(later).toMatchObject({ receipt_expires_at: new Date(T0 + 2 * RECEIPT_HORIZON_MS).toISOString() })
  })

  test("#given a keyed call #when the store restarts inside the horizon and the call is repeated #then the receipt answers it and nothing acts twice", async () => {
    const w = world()
    const first = await w.call(w.open(), "k")
    await stores.splice(0).pop()?.dispose()
    w.clock.now = T0 + 60_000
    const afterRestart = await w.call(w.open(), "k")
    expect(w.effects()).toBe(1)
    expect(afterRestart).toEqual(first)
  })

  test("#given a keyed call #when the key is reused with other arguments inside the horizon #then idempotency_conflict and nothing acts", async () => {
    const w = world()
    const receipts = w.open()
    await w.call(receipts, "k", { thread: "t-1" })
    const reused = await w.call(receipts, "k", { thread: "t-2" })
    expect(reused).toMatchObject({ kind: "error", error: { code: "idempotency_conflict" } })
    expect(w.effects()).toBe(1)
  })
})

describe("unsettled receipt tracking bounds", () => {
  const closedOk: ThreadToolResult = {
    kind: "ok",
    thread: "t-1",
    closed: true,
    reason: "closed",
    dropped_deliveries: [],
  }

  test("#given a settle failure #when the repeat horizon passes or the key resolves #then stale unsettled notes expire and do not poison later calls", async () => {
    let clock = T0
    let mode: "accepted" | "in_progress" | "replay" = "accepted"
    const receipts = createReceipts(
      {
        toolReceiptBegin: async () =>
          mode === "replay"
            ? { kind: "replay", expires_at: clock + RECEIPT_HORIZON_MS, result: { kind: "ok" } }
            : { kind: mode, expires_at: clock + RECEIPT_HORIZON_MS },
        toolReceiptSettle: async () => {
          throw new Error("store unavailable")
        },
        toolReceiptRelease: async () => false,
      },
      () => clock,
    )
    const scope = { principal: "cli:501", operation: "thread_close" as const, idempotency_key: "k-expire" }
    expect(await receipts.admit(scope, { thread: "t-1" })).toMatchObject({ kind: "run" })
    await receipts.settle(scope, closedOk, undefined)

    mode = "in_progress"
    clock = T0 + RECEIPT_HORIZON_MS - 1
    expect(await receipts.admit(scope, { thread: "t-1" })).toMatchObject({
      kind: "answer",
      result: { error: { code: "idempotency_uncertain" } },
    })

    // Once the receipt horizon passes, the stale unsettled entry expires.
    clock = T0 + RECEIPT_HORIZON_MS
    expect(await receipts.admit(scope, { thread: "t-1" })).toMatchObject({
      kind: "answer",
      result: { error: { code: "idempotency_in_progress" } },
    })

    // A non-in_progress admission clears any prior unsettled note for that key.
    const scope2 = { principal: "cli:501", operation: "thread_close" as const, idempotency_key: "k-resolve" }
    mode = "accepted"
    expect(await receipts.admit(scope2, { thread: "t-1" })).toMatchObject({ kind: "run" })
    await receipts.settle(scope2, closedOk, undefined)
    mode = "replay"
    await receipts.admit(scope2, { thread: "t-1" })
    mode = "in_progress"
    expect(await receipts.admit(scope2, { thread: "t-1" })).toMatchObject({
      kind: "answer",
      result: { error: { code: "idempotency_in_progress" } },
    })
  })

  test("#given repeated settle failures #when more than RECEIPT_RECOVERY_MAX_KEYS fail or dispose runs #then unsettled entries stay bounded and release on dispose", async () => {
    const clock = T0
    let mode: "accepted" | "in_progress" = "accepted"
    const receipts = createReceipts(
      {
        toolReceiptBegin: async () => ({ kind: mode, expires_at: clock + RECEIPT_HORIZON_MS }),
        toolReceiptSettle: async () => {
          throw new Error("store unavailable")
        },
        toolReceiptRelease: async () => false,
      },
      () => clock,
    )
    const total = RECEIPT_RECOVERY_MAX_KEYS + 16
    for (let i = 0; i < total; i++) {
      const scope = { principal: "cli:501", operation: "thread_close" as const, idempotency_key: `k-${i}` }
      await receipts.admit(scope, { i })
      await receipts.settle(scope, closedOk, undefined)
    }

    mode = "in_progress"
    const oldest = { principal: "cli:501", operation: "thread_close" as const, idempotency_key: "k-0" }
    const newest = { principal: "cli:501", operation: "thread_close" as const, idempotency_key: `k-${total - 1}` }
    expect(await receipts.admit(oldest, { i: 0 })).toMatchObject({
      kind: "answer",
      result: { error: { code: "idempotency_in_progress" } },
    })
    expect(await receipts.admit(newest, { i: total - 1 })).toMatchObject({
      kind: "answer",
      result: { error: { code: "idempotency_uncertain" } },
    })

    receipts.dispose()
    expect(await receipts.admit(newest, { i: total - 1 })).toMatchObject({
      kind: "answer",
      result: { error: { code: "idempotency_in_progress" } },
    })
  })
})
