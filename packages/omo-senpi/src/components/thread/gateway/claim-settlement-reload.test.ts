import { afterEach, describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { appendFileSync } from "node:fs"
import { join } from "node:path"

import { createInboxDrain } from "./drain"
import { processStartTime } from "./process-identity"
import { FakeSessionRuntime } from "./testing/fake-runtime"
import { createGatewayHarness, type GatewayHarness } from "./testing/harness"
import { settled } from "./testing/settled"
import type { DeliveryRow, ProcessIdentity } from "./types"

let harness: GatewayHarness | undefined

afterEach(async () => {
  await harness?.dispose()
  harness = undefined
})

async function deadIdentity(): Promise<ProcessIdentity> {
  const child = Bun.spawn(["cat"], { stdin: "pipe", stdout: "ignore", stderr: "ignore" })
  const startTime = await processStartTime(child.pid)
  child.stdin.end()
  await child.exited
  return { pid: child.pid, process_start_time: startTime, instance_id: randomUUID(), runtime_instance: null }
}

describe("omo#18472: claim settlement across same-process reload, Stop/held rows, and folded_delivery_ids", () => {
  test("Stop -> message held -> reload (new instance_id in same process) -> Resume settles applied without double delivery", async () => {
    const h = (harness = createGatewayHarness())
    h.session("A")
    h.phantom("B")
    const runtime = new FakeSessionRuntime(join(h.agentDir, "sessions", "B.jsonl"), "B", h.agentDir)
    const store1 = h.store()
    const drain1 = createInboxDrain({
      store: store1,
      runtime,
      durableId: "B",
      sessionPath: () => runtime.sessionPath,
      now: () => h.clock.now,
    })

    const sent = await h.get("A").engine.deliver({
      sender: { kind: "session", durable_id: "A" },
      target: "B",
      text: "held across reload",
    })
    if (sent.kind !== "ok") throw new Error(`unexpected deliver failure: ${sent.error.code}`)

    const self1 = await store1.identity()
    const claimed = await store1.claim({
      now: h.clock.now,
      delivery_id: sent.delivery_id,
      self: self1,
      lane: "follow_up",
    })
    expect(claimed.kind).toBe("claimed")
    await store1.recordOutcome({
      now: h.clock.now,
      delivery_id: sent.delivery_id,
      self: self1,
      outcome: { kind: "admitted", admission_kind: "held", turn_epoch: 0 },
    })

    h.clock.now += 25 * 60 * 60 * 1000
    const open = await store1.openClaims()
    expect(open.open).toBe(false)
    expect(open.expired_targets).not.toContain("B")

    const store2 = h.store()
    const self2 = await store2.identity()
    expect(self2.pid).toBe(self1.pid)
    expect(self2.instance_id).not.toBe(self1.instance_id)

    const resumed = await store2.reconcile({
      now: h.clock.now,
      target_durable_id: "B",
      self: self2,
      ledger: { pending: [], emitted: [sent.delivery_id] },
      session_path: runtime.sessionPath,
    })
    expect(resumed.dual_runtime).toEqual([])
    expect((await store2.deliveryView(sent.delivery_id))?.row.state).toBe("applied")
    drain1.stop()
  })

  test("same-process reload while a message is already written to transcript settles applied and never delivers twice", async () => {
    const h = (harness = createGatewayHarness())
    h.session("A")
    h.phantom("B")
    const runtime = new FakeSessionRuntime(join(h.agentDir, "sessions", "B.jsonl"), "B", h.agentDir)
    const store1 = h.store()
    const drain1 = createInboxDrain({
      store: store1,
      runtime,
      durableId: "B",
      sessionPath: () => runtime.sessionPath,
      now: () => h.clock.now,
    })

    const sent = await h.get("A").engine.deliver({
      sender: { kind: "session", durable_id: "A" },
      target: "B",
      text: "delivered before reload",
    })
    if (sent.kind !== "ok") throw new Error(`unexpected deliver failure: ${sent.error.code}`)

    const firstEmitted = new Promise<string>((resolve) => runtime.onEmitted(resolve))
    await drain1.drain({ reason: "start" })
    expect(await firstEmitted).toBe(sent.delivery_id)
    drain1.stop()

    const store2 = h.store()
    const runtime2 = new FakeSessionRuntime(runtime.sessionPath, "B", h.agentDir, { reopen: true })
    const drain2 = createInboxDrain({
      store: store2,
      runtime: runtime2,
      durableId: "B",
      sessionPath: () => runtime2.sessionPath,
      now: () => h.clock.now + 5_000,
    })
    const res = await drain2.drain({ reason: "start" })
    expect(res.admitted).toEqual([])
    expect((await store2.deliveryView(sent.delivery_id))?.row.state).toBe("applied")
    expect(runtime2.enqueueCount(sent.delivery_id)).toBe(0)
    drain2.stop()
  })

  test("process death after Resume wrote held deliveries in session-resumed folded_delivery_ids settles applied, not expired or requeued", async () => {
    const h = (harness = createGatewayHarness())
    h.session("A")
    h.phantom("B")
    const runtime = new FakeSessionRuntime(join(h.agentDir, "sessions", "B.jsonl"), "B", h.agentDir)
    const store = h.store()

    const sent = await h.get("A").engine.deliver({
      sender: { kind: "session", durable_id: "A" },
      target: "B",
      text: "held then resumed before crash",
    })
    if (sent.kind !== "ok") throw new Error(`unexpected deliver failure: ${sent.error.code}`)

    const dead = await deadIdentity()
    const crashing = createInboxDrain({
      store,
      runtime,
      durableId: "B",
      sessionPath: () => runtime.sessionPath,
      now: () => h.clock.now,
      _test: {
        identity: dead,
        afterClaim: (_row: DeliveryRow) => {
          throw new Error("simulated crash after Resume wrote transcript")
        },
      },
    })
    await settled(crashing.drain({ reason: "start" }))

    appendFileSync(
      runtime.sessionPath,
      `${JSON.stringify({
        type: "custom_message",
        customType: "session-resumed",
        details: { folded_delivery_ids: [sent.delivery_id] },
      })}\n`,
    )

    h.clock.now += 25 * 60 * 60 * 1000
    const reconciled = await store.reconcile({
      now: h.clock.now,
      target_durable_id: "B",
      self: null,
      ledger: { pending: [], emitted: [] },
      session_path: runtime.sessionPath,
    })
    expect(reconciled.queued).toEqual([])
    expect((await store.deliveryView(sent.delivery_id))?.row.state).toBe("applied")
  })

  test("carrier sweep never expires a held delivery past TTL, and folded_delivery_ids on session_control_delivery settles applied", async () => {
    const h = (harness = createGatewayHarness())
    h.session("A")
    h.phantom("B")
    const runtime = new FakeSessionRuntime(join(h.agentDir, "sessions", "B.jsonl"), "B", h.agentDir)
    const store = h.store()

    const held = await h.get("A").engine.deliver({
      sender: { kind: "session", durable_id: "A" },
      target: "B",
      text: "held across dead process past TTL",
    })
    const folded = await h.get("A").engine.deliver({
      sender: { kind: "session", durable_id: "A" },
      target: "B",
      text: "folded into another delivery",
    })
    if (held.kind !== "ok" || folded.kind !== "ok") throw new Error("unexpected deliver failure")

    const dead = await deadIdentity()
    for (const id of [held.delivery_id, folded.delivery_id]) {
      const c = await store.claim({ now: h.clock.now, delivery_id: id, self: dead, lane: "follow_up" })
      expect(c.kind).toBe("claimed")
      await store.recordOutcome({
        now: h.clock.now,
        delivery_id: id,
        self: dead,
        outcome: { kind: "admitted", admission_kind: "held", turn_epoch: 0 },
      })
    }

    appendFileSync(
      runtime.sessionPath,
      `${JSON.stringify({
        type: "custom_message",
        customType: "session_control_delivery",
        details: { delivery_id: "other-delivery", folded_delivery_ids: [folded.delivery_id] },
      })}\n`,
    )

    h.clock.now += 48 * 60 * 60 * 1000
    const swept = await store.reconcile({
      now: h.clock.now,
      target_durable_id: "B",
      self: null,
      ledger: { pending: [], emitted: [] },
      session_path: runtime.sessionPath,
    })
    expect(swept.dual_runtime).toEqual([])
    expect((await store.deliveryView(folded.delivery_id))?.row.state).toBe("applied")
    const heldView = await store.deliveryView(held.delivery_id)
    expect(heldView?.row.state).toBe("admitted")
    expect(heldView?.row.reason).toBeNull()

    const self2 = await store.identity()
    const reopened = await store.reconcile({
      now: h.clock.now,
      target_durable_id: "B",
      self: self2,
      ledger: { pending: [], emitted: [] },
      session_path: runtime.sessionPath,
    })
    expect(reopened.queued.map((r) => r.delivery_id)).toEqual([held.delivery_id])
  })
})
