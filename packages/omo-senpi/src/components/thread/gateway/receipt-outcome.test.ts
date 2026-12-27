import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { createGatewayHarness } from "./testing/harness"
import { PAIR_BUCKET_BURST, PAIR_BUCKET_REFILL_MS, QUEUED_TTL_MS } from "./constants"
import { gatewayDatabasePath } from "./paths"
import { settled } from "./testing/settled"

test.each(["expired", "not_steerable", "turn_conflict", "target_closed"] as const)(
  "a local retained receipt exposes %s without changing its original admission",
  async (reason) => {
    const h = createGatewayHarness()
    try {
      const sender = h.session("sender")
      h.phantom("target")
      const args = {
        sender: { kind: "session" as const, durable_id: "sender" },
        target: "target",
        text: "one",
        idempotency_key: "same",
      }
      const first = await sender.engine.deliver(args)
      if (first.kind !== "ok") throw new Error("missing admission")
      await sender.store.refuseQueued({ now: h.clock.now, delivery_id: first.delivery_id, reason })
      const replay = await sender.engine.deliver(args)
      expect(replay).toMatchObject({
        kind: "ok",
        delivery: first.delivery,
        delivery_id: first.delivery_id,
        deduplicated: true,
        outcome: { kind: "refused", reason },
      })
      const rows = await sender.store.list({ target_durable_id: "target" })
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ state: "refused", reason, attempt: 0 })
      expect(h.wakes).toHaveLength(0)
      expect(await sender.store.refusalNotices(h.clock.now)).toHaveLength(0)
    } finally {
      await h.dispose()
    }
  },
)

test("refusal notice claims are durable, bounded and rate limited per original peer", async () => {
  const h = createGatewayHarness()
  try {
    const store = h.store()
    for (let i = 0; i <= PAIR_BUCKET_BURST; i++) {
      const outcome = await store.intake({
        now: h.clock.now,
        attested_device: "peer",
        target_session_kind: "interactive",
        provenance: { workspace: "qa", project: "qa" },
        record: {
          sessionId: `target-${i}`,
          deliveryId: `d-${i}`,
          text: "one",
          displayText: "one",
          deliverAs: "followUp",
          chainCount: 1,
          sender: { kind: "agent", session_id: "caller" },
        },
      })
      if (outcome.kind !== "queued") throw new Error(`intake: ${outcome.kind}`)
      const [row] = await store.list({ target_durable_id: `target-${i}` })
      if (row === undefined) throw new Error("missing queued row")
      await store.refuseQueued({ now: h.clock.now, delivery_id: row.delivery_id, reason: "expired" })
    }
    const candidates = await store.refusalNotices(h.clock.now)
    expect(candidates.length).toBeLessThanOrEqual(32)
    const claims = []
    for (const notice of candidates) claims.push(await store.claimRefusalNotice({ now: h.clock.now, notice }))
    expect(claims.filter(Boolean)).toHaveLength(PAIR_BUCKET_BURST)
    for (const notice of candidates) expect(await store.claimRefusalNotice({ now: h.clock.now, notice })).toBe(false)
    h.clock.now += PAIR_BUCKET_REFILL_MS
    const remaining = await store.refusalNotices(h.clock.now)
    expect(remaining).toHaveLength(1)
    const notice = remaining[0]
    if (notice === undefined) throw new Error("missing rate-limited notice")
    expect(await store.claimRefusalNotice({ now: h.clock.now, notice })).toBe(true)
    expect(await store.refusalNotices(h.clock.now)).toHaveLength(0)
  } finally {
    await h.dispose()
  }
})

test("#given a different WAL writer #when a CLI and a device read completed deliveries #then their reads take no write lock and preserve ownership", async () => {
  const h = createGatewayHarness()
  try {
    const setup = h.store()
    const target = h.session("local")
    const now = h.clock.now
    const sent = await h.engineFor(setup).deliver({
      sender: { kind: "cli", uid: 501, user: "tester" },
      target: target.id,
      text: "one",
      idempotency_key: "first",
    })
    if (sent.kind !== "ok") throw new Error("missing delivery")
    await h.quiesce()
    expect(target.runtime.enqueueCount(sent.delivery_id)).toBe(1)
    const intake = await setup.intake({
      now,
      attested_device: "peer",
      target_session_kind: "interactive",
      provenance: { workspace: "qa", project: "qa" },
      record: {
        sessionId: "remote",
        deliveryId: "second",
        text: "two",
        displayText: "two",
        deliverAs: "followUp",
        chainCount: 1,
        sender: { kind: "agent", session_id: "caller" },
      },
    })
    if (intake.kind !== "queued") throw new Error("missing intake")
    await setup.refuseQueued({ now, delivery_id: intake.row_id, reason: "expired" })
    const local = { now, principal: "cli:501", delivery_id: sent.delivery_id, target_durable_id: target.id }
    const peer = { now, principal: "device:peer", delivery_id: "second", target_durable_id: "remote" }
    const applied = { kind: "applied" } as const
    const refused = { kind: "refused", reason: "expired" } as const
    const unknown = { kind: "outcome_unavailable" } as const
    await h.quiesce()
    const store = h.store({ _test: { busyTimeoutMs: 15, lockWaitMaxMs: 80 } })
    const before = await store.stats()
    const wakes = h.wakes.length
    const holder = new Database(gatewayDatabasePath(h.agentDir))
    try {
      holder.exec("BEGIN IMMEDIATE")
      const reads = await Promise.all([
        settled(store.receiptOutcome(local)),
        settled(store.receiptOutcome(peer)),
        settled(
          store.receiptOutcomes([
            local,
            { ...local, principal: "cli:502" },
            { ...peer, principal: "device:other" },
            { ...peer, target_durable_id: target.id },
            peer,
          ]),
        ),
      ])
      expect(reads).toEqual([
        { value: applied },
        { value: refused },
        { value: [applied, unknown, unknown, unknown, refused] },
      ])
      expect(await store.stats()).toEqual(before)
      expect(h.wakes).toHaveLength(wakes)
    } finally {
      holder.close()
    }
  } finally {
    await h.dispose()
  }
})

test("#given a batch with an expiring message and a retained session result #when it settles #then only mutating reads take the write lock", async () => {
  const h = createGatewayHarness()
  try {
    h.phantom("pending")
    h.session("sender")
    const store = h.store()
    const sender = h.engineFor(store)
    const cli = { kind: "cli" as const, uid: 501, user: "tester" }
    const first = await sender.deliver({ sender: cli, target: "pending", text: "first", idempotency_key: "first" })
    const second = await sender.deliver({
      sender: { kind: "session", durable_id: "sender" },
      target: "pending",
      text: "second",
      idempotency_key: "second",
    })
    if (first.kind !== "ok" || second.kind !== "ok") throw new Error("missing delivery")
    await store.refuseQueued({ now: h.clock.now, delivery_id: second.delivery_id, reason: "target_closed" })
    const now = h.clock.now + QUEUED_TTL_MS
    const script = { now, principal: "cli:501", target_durable_id: "pending", delivery_id: first.delivery_id }
    const session = { ...script, principal: "session:sender", delivery_id: second.delivery_id }
    const before = await store.stats()
    const expired = { kind: "refused", reason: "expired" } as const
    const closed = { kind: "refused", reason: "target_closed" } as const
    expect(await store.receiptOutcomes([{ ...script, now: now - 1 }, script, script, session, script])).toEqual([
      { kind: "pending" },
      expired,
      expired,
      closed,
      expired,
    ])
    const after = await store.stats()
    expect(after.transactions - before.transactions).toBe(3)
    expect(after.marker_unlinks - before.marker_unlinks).toBe(1)
    const db = new Database(gatewayDatabasePath(h.agentDir))
    try {
      expect(
        db
          .query(
            "SELECT json_extract(result, '$.outcome.reason') AS reason FROM receipts WHERE principal = ? AND delivery_id = ?",
          )
          .get(session.principal, session.delivery_id),
      ).toEqual({ reason: "target_closed" })
    } finally {
      db.close()
    }
  } finally {
    await h.dispose()
  }
})
