import { Database } from "bun:sqlite"
import { afterEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { join } from "node:path"

import {
  DELIVERY_RETENTION_MS,
  GATEWAY_RECEIPT_RETENTION_MS,
  QUEUED_TTL_MS,
  RETENTION_SWEEP_BATCH,
  RETENTION_SWEEP_INTERVAL_MS,
} from "./constants"
import { gatewayDatabasePath, gatewayInboxDirectory } from "./paths"
import { receiptDigest } from "./receipt-storage-key"
import { Sql, type SqliteConnection } from "./sql"
import type { GatewayStore } from "./store"
import { enqueue, migrate, type StoreContext } from "./store-ops"
import { toolReceiptBegin } from "./store-tool-receipts"
import { createGatewayHarness, type GatewayHarness } from "./testing/harness"
import { settled } from "./testing/settled"

const DAY = 24 * 60 * 60 * 1000

let harness: GatewayHarness | undefined

afterEach(async () => {
  await harness?.dispose()
  harness = undefined
})

function insertDelivery(
  db: Database,
  id: string,
  state: string,
  updatedAt: number,
  extra: { readonly target?: string; readonly seq: number; readonly root?: string; readonly expiresAt?: number },
): void {
  db.run(
    'INSERT INTO deliveries (delivery_id, target_durable_id, seq, sender, envelope, body, bytes, mode_requested, state, root_id, hop, created_at, updated_at, expires_at) VALUES (?, ?, ?, \'session:A\', \'{"provenance":{"workspace":"Example","project":"project"}}\', \'body\', 4, \'auto\', ?, ?, 1, ?, ?, ?)',
    [
      id,
      extra.target ?? "B",
      extra.seq,
      state,
      extra.root ?? "root-x",
      updatedAt,
      updatedAt,
      extra.expiresAt ?? updatedAt + DAY,
    ],
  )
}

function ids(db: Database, table: string, column: string): string[] {
  return db
    .query(`SELECT ${column} AS id FROM ${table} ORDER BY ${column}`)
    .all()
    .map((row) => String((row as { id: unknown }).id))
}

/** A tool receipt admission: one write transaction, which runs the retention sweep when one is due. */
async function toolCall(store: GatewayStore, now: number, key: string) {
  const admitted = await store.toolReceiptBegin({
    principal: "session:A",
    operation: "thread_rename",
    idempotency_key: `call-${key}`,
    args_hash: "h",
    now,
  })
  if (admitted.kind !== "accepted") throw new Error(JSON.stringify(admitted))
}

describe("gateway store retention", () => {
  test("#given rows past their retention next to rows something still reads #when a write transaction sweeps #then only the unreferenced old rows are gone", async () => {
    const h = (harness = createGatewayHarness())
    const t0 = h.clock.now
    const store = h.store()
    expect(await store.journalMode()).toBe("wal")
    const db = new Database(gatewayDatabasePath(h.agentDir))
    try {
      db.run("PRAGMA busy_timeout = 5000")
      db.run(
        "INSERT INTO causal_roots (root_id, origin_principal, created_at, expires_at) VALUES ('root-old', 'session:A', ?, ?), ('root-live', 'session:A', ?, ?)",
        [t0, t0 + 7 * DAY, t0, t0 + 40 * DAY],
      )
      db.run(
        "INSERT INTO causal_edges (root_id, from_durable_id, to_durable_id, delivery_id, created_at) VALUES ('root-old', 'A', 'B', 'd-applied', ?), ('root-live', 'A', 'B', 'd-recent', ?)",
        [t0, t0],
      )
      insertDelivery(db, "d-applied", "applied", t0, { seq: 1, root: "root-old" })
      insertDelivery(db, "d-refused", "refused", t0, { seq: 2 })
      insertDelivery(db, "d-queued", "queued", t0, { seq: 3, expiresAt: t0 + 40 * DAY })
      insertDelivery(db, "d-admitted", "admitted", t0, { seq: 4, expiresAt: t0 + 40 * DAY })
      insertDelivery(db, "d-receipt", "applied", t0, { seq: 5 })
      insertDelivery(db, "d-recent", "applied", t0 + 30 * DAY, { seq: 6, root: "root-live" })
      db.run(
        "INSERT INTO receipts (principal, operation, idempotency_key, args_hash, status, delivery_id, owner_instance, created_at, updated_at, expires_at) VALUES ('session:A', 'deliver', ?, 'h', 'completed', 'd-receipt', 'i', ?, ?, ?)",
        [receiptDigest("session:A", "deliver", "k"), t0, t0, t0 + 60 * DAY],
      )
      db.run(
        "INSERT INTO rate_buckets (sender, target_durable_id, tokens, updated_at) VALUES ('session:A', 'B', 0, ?), ('session:C', 'B', 0, ?)",
        [t0, t0 + 31 * DAY - 1_000],
      )
      db.run("INSERT INTO session_meta (durable_id, next_seq) VALUES ('B', 8), ('S-gone', 3)")
      h.clock.now = t0 + 31 * DAY
      await toolCall(store, h.clock.now, "trigger")
      expect({
        deliveries: ids(db, "deliveries", "delivery_id"),
        causal_roots: ids(db, "causal_roots", "root_id"),
        causal_edges: ids(db, "causal_edges", "root_id"),
        rate_buckets: ids(db, "rate_buckets", "sender"),
        session_meta: ids(db, "session_meta", "durable_id"),
      }).toEqual({
        deliveries: ["d-admitted", "d-queued", "d-receipt", "d-recent"],
        causal_roots: ["root-live"],
        causal_edges: ["root-live"],
        rate_buckets: ["session:C"],
        session_meta: ["B"],
      })
    } finally {
      db.close()
    }
  })

  // One store throughout: the next sweep's due time is kept per open store, so a second store would
  // sweep regardless of what the first sweep scheduled.
  test("#given more expired deliveries than one sweep may delete #when two write transactions run on one store #then the first deletes one batch and the second, due at once, deletes the rest", async () => {
    const h = (harness = createGatewayHarness())
    const t0 = h.clock.now
    const store = h.store()
    expect(await store.journalMode()).toBe("wal")
    const db = new Database(gatewayDatabasePath(h.agentDir))
    try {
      db.run("PRAGMA busy_timeout = 5000")
      const total = RETENTION_SWEEP_BATCH + 44
      db.transaction(() => {
        for (let seq = 1; seq <= total; seq++) insertDelivery(db, `d-${seq}`, "refused", t0, { seq })
      })()
      h.clock.now = t0 + DELIVERY_RETENTION_MS + 1
      await toolCall(store, h.clock.now, "first")
      expect(ids(db, "deliveries", "delivery_id")).toHaveLength(total - RETENTION_SWEEP_BATCH)
      await toolCall(store, h.clock.now, "second")
      expect(ids(db, "deliveries", "delivery_id")).toHaveLength(0)
    } finally {
      db.close()
    }
  })

  test("#given more expired receipts than one sweep may delete #when two write transactions run on one store #then the first deletes one batch and the second, due at once, deletes the rest", async () => {
    const h = (harness = createGatewayHarness())
    const t0 = h.clock.now
    const store = h.store()
    expect(await store.journalMode()).toBe("wal")
    const db = new Database(gatewayDatabasePath(h.agentDir))
    try {
      db.run("PRAGMA busy_timeout = 5000")
      const total = RETENTION_SWEEP_BATCH + 44
      db.transaction(() => {
        for (let index = 1; index <= total; index++) {
          db.run(
            "INSERT INTO receipts (principal, operation, idempotency_key, args_hash, status, delivery_id, owner_instance, created_at, updated_at, expires_at) VALUES ('session:A', 'thread_rename', ?, 'h', 'completed', NULL, 'i', ?, ?, ?)",
            [receiptDigest("session:A", "thread_rename", `k-${index}`), t0, t0, t0 + DAY],
          )
        }
      })()
      h.clock.now = t0 + 2 * DAY
      // The receipt check of a keyed call clears only its own key's expired receipt.
      await toolCall(store, h.clock.now, "first")
      expect(db.query("SELECT 1 FROM receipts WHERE expires_at <= ?").all(h.clock.now)).toHaveLength(
        total - RETENTION_SWEEP_BATCH,
      )
      await toolCall(store, h.clock.now, "second")
      expect(ids(db, "receipts", "hex(idempotency_key)")).toEqual(
        ["call-first", "call-second"]
          .map((key) => receiptDigest("session:A", "thread_rename", key).toString("hex").toUpperCase())
          .sort(),
      )
    } finally {
      db.close()
    }
  })

  test("#given more expired receipts than one sweep may delete #when only peer tool calls write (no enqueue) #then each call deletes at most one batch, the backlog drains over successive calls, and a later backlog waits for the sweep interval", async () => {
    const h = (harness = createGatewayHarness())
    const t0 = h.clock.now
    const store = h.store()
    expect(await store.journalMode()).toBe("wal")
    const db = new Database(gatewayDatabasePath(h.agentDir))
    const seed = (prefix: string, count: number, expiresAt: number) =>
      db.transaction(() => {
        for (let index = 1; index <= count; index++) {
          db.run(
            "INSERT INTO receipts (principal, operation, idempotency_key, args_hash, status, delivery_id, owner_instance, created_at, updated_at, expires_at) VALUES ('session:A', 'thread_rename', ?, 'h', 'completed', NULL, 'i', ?, ?, ?)",
            [receiptDigest("session:A", "thread_rename", `${prefix}-${index}`), t0, t0, expiresAt],
          )
        }
      })()
    const count = (principal: string) => db.query("SELECT 1 FROM receipts WHERE principal = ?").all(principal).length
    const toolCall = async (key: string) => {
      const scope = { principal: "session:caller", operation: "thread_list", idempotency_key: key }
      expect(await store.toolReceiptBegin({ ...scope, now: h.clock.now, args_hash: "h" })).toEqual({
        kind: "accepted",
        expires_at: h.clock.now + GATEWAY_RECEIPT_RETENTION_MS,
      })
      expect(await store.toolReceiptSettle({ ...scope, now: h.clock.now, result: { kind: "ok" } })).toBe(true)
    }
    try {
      db.run("PRAGMA busy_timeout = 5000")
      const total = RETENTION_SWEEP_BATCH + 44
      seed("old", total, t0 + DAY)
      h.clock.now = t0 + 2 * DAY
      await toolCall("call-1")
      expect(count("session:A")).toBe(total - RETENTION_SWEEP_BATCH)
      await toolCall("call-2")
      expect(count("session:A")).toBe(0)

      seed("later", 1, t0 + DAY)
      h.clock.now += RETENTION_SWEEP_INTERVAL_MS - 1
      await toolCall("call-3")
      expect(count("session:A")).toBe(1)
      h.clock.now += 1
      await toolCall("call-4")
      expect({ later: count("session:A"), calls: count("session:caller") }).toEqual({ later: 0, calls: 4 })
    } finally {
      db.close()
    }
  })

  type KeyedCall = {
    readonly principal: string
    readonly operation: string
    readonly call: (h: GatewayHarness, key: string) => Promise<void>
  }
  const keyedCalls: readonly (readonly [string, KeyedCall])[] = [
    [
      "peer tool call",
      {
        principal: "session:caller",
        operation: "thread_list",
        call: async (h, key) => {
          const scope = { principal: "session:caller", operation: "thread_list", idempotency_key: key }
          const store = h.get("A").store
          expect(await store.toolReceiptBegin({ ...scope, now: h.clock.now, args_hash: "h" })).toEqual({
            kind: "accepted",
            expires_at: h.clock.now + GATEWAY_RECEIPT_RETENTION_MS,
          })
          expect(await store.toolReceiptSettle({ ...scope, now: h.clock.now, result: { kind: "ok" } })).toBe(true)
        },
      },
    ],
    [
      "keyed send",
      {
        principal: "session:A",
        operation: "deliver",
        call: async (h, key) => {
          const sent = await h.get("A").engine.deliver({
            sender: { kind: "session", durable_id: "A" },
            target: "B",
            text: "hello",
            idempotency_key: key,
          })
          expect(sent.kind).toBe("ok")
        },
      },
    ],
  ]

  test.each(keyedCalls)(
    "#given more expired receipts than one sweep may delete, one of them under the calling key #when a %s reuses that expired key #then the call deletes at most one batch of receipts in total, and the next call drains the rest",
    async (_name, entry) => {
      const h = (harness = createGatewayHarness())
      const t0 = h.clock.now
      h.session("A")
      h.session("B")
      expect(await h.get("A").store.journalMode()).toBe("wal")
      const db = new Database(gatewayDatabasePath(h.agentDir))
      const prefix = "old"
      const expired = () =>
        Number(
          (db.query("SELECT COUNT(*) AS n FROM receipts WHERE expires_at <= ?").get(h.clock.now) as { n: number }).n,
        )
      try {
        db.run("PRAGMA busy_timeout = 5000")
        const total = RETENTION_SWEEP_BATCH + 44
        db.transaction(() => {
          for (let index = 1; index <= total; index++) {
            db.run(
              "INSERT INTO receipts (principal, operation, idempotency_key, args_hash, status, delivery_id, owner_instance, created_at, updated_at, expires_at) VALUES (?, ?, ?, 'h', 'completed', NULL, 'i', ?, ?, ?)",
              [
                entry.principal,
                entry.operation,
                receiptDigest(entry.principal, entry.operation, `${prefix}-${index}`),
                t0,
                t0,
                t0 + DAY,
              ],
            )
          }
        })()
        h.clock.now = t0 + 2 * DAY
        const before = expired()
        await entry.call(h, `${prefix}-${total}`)
        const afterFirst = expired()
        await entry.call(h, `${prefix}-fresh`)
        expect({ before, deletedByFirstCall: before - afterFirst, leftAfterSecondCall: expired() }).toEqual({
          before: total,
          deletedByFirstCall: RETENTION_SWEEP_BATCH,
          leftAfterSecondCall: 0,
        })
      } finally {
        db.close()
      }
    },
  )

  test("#given a sweep that hit no batch bound #when another write follows within the sweep interval #then it deletes nothing, and the first write after the interval does", async () => {
    const h = (harness = createGatewayHarness())
    const t0 = h.clock.now
    const store = h.store()
    expect(await store.journalMode()).toBe("wal")
    const db = new Database(gatewayDatabasePath(h.agentDir))
    try {
      db.run("PRAGMA busy_timeout = 5000")
      insertDelivery(db, "d-swept", "refused", t0, { seq: 1 })
      h.clock.now = t0 + DELIVERY_RETENTION_MS + 1
      await toolCall(store, h.clock.now, "first")
      expect(ids(db, "deliveries", "delivery_id")).toEqual([])
      insertDelivery(db, "d-waits", "refused", t0, { seq: 2 })
      h.clock.now += RETENTION_SWEEP_INTERVAL_MS - 1
      await toolCall(store, h.clock.now, "second")
      expect(ids(db, "deliveries", "delivery_id")).toEqual(["d-waits"])
      h.clock.now += 1
      await toolCall(store, h.clock.now, "third")
      expect(ids(db, "deliveries", "delivery_id")).toEqual([])
    } finally {
      db.close()
    }
  })

  test("#given an enqueue rolls back after running retention #when another session had an expiring delivery #then its wake marker and sweep schedule stay intact and the next write sweeps (#17153)", async () => {
    const h = (harness = createGatewayHarness())
    const a = h.session("A", { storeOptions: { _test: { beforeDbCommit: "throw" } } })
    const s = h.session("S")
    const c = h.session("C", { online: false })
    h.session("B")
    const send = (name: string) =>
      s.engine.deliver({
        sender: { kind: "session", durable_id: "S" },
        target: "C",
        text: name,
        idempotency_key: name,
      })
    const expired = await send("expired")
    h.clock.now += 2 * RETENTION_SWEEP_INTERVAL_MS
    const live = await send("live")
    if (expired.kind !== "ok" || live.kind !== "ok") throw new Error("fixture did not enqueue")

    const inbox = gatewayInboxDirectory(h.agentDir, "C")
    const expiredMarker = join(inbox, expired.delivery_id)
    const liveMarker = join(inbox, live.delivery_id)
    expect(existsSync(expiredMarker)).toBe(true)
    expect(existsSync(liveMarker)).toBe(true)

    h.clock.now += QUEUED_TTL_MS - 2 * RETENTION_SWEEP_INTERVAL_MS
    const failed = await settled(
      a.engine.deliver({
        sender: { kind: "session", durable_id: "A" },
        target: "B",
        text: "boom",
        idempotency_key: "boom",
      }),
    )
    expect(failed.error).toBeDefined()

    const db = new Database(gatewayDatabasePath(h.agentDir))
    try {
      const stateOf = (id: string) =>
        (db.query("SELECT state FROM deliveries WHERE delivery_id = ?").get(id) as { state: string } | null)?.state
      // Rollback must preserve both the queued row and its wake marker.
      expect(stateOf(expired.delivery_id)).toBe("queued")
      expect(stateOf(live.delivery_id)).toBe("queued")
      expect(existsSync(expiredMarker)).toBe(true)
      expect(existsSync(liveMarker)).toBe(true)

      // The next committed write on the same connection must still run the sweep immediately (not 1h later).
      h.clock.now += 1
      await toolCall(a.store, h.clock.now, "after-rollback")
      expect(stateOf(expired.delivery_id)).toBe("refused")
      expect(stateOf(live.delivery_id)).toBe("queued")
      expect(existsSync(expiredMarker)).toBe(false)
      expect(existsSync(liveMarker)).toBe(true)
    } finally {
      db.close()
    }

    // Reconnecting C applies the live delivery once and never admits the expired one.
    c.online = true
    await c.drain.drain({ reason: "inbox" })
    await h.quiesce()
    expect(c.runtime.enqueueCount(live.delivery_id)).toBe(1)
    expect(c.runtime.enqueueCount(expired.delivery_id)).toBe(0)
  })

  test("#given a joined extension transaction rolls back after enqueue ran retention #when the next write commits on the same connection #then the marker survived rollback and the next write sweeps immediately (#17153)", async () => {
    const h = (harness = createGatewayHarness())
    const s = h.session("S")
    h.session("C", { online: false })
    const expired = await s.engine.deliver({
      sender: { kind: "session", durable_id: "S" },
      target: "C",
      text: "expired",
      idempotency_key: "joined-expired",
    })
    if (expired.kind !== "ok") throw new Error("fixture did not enqueue")
    const expiredMarker = join(gatewayInboxDirectory(h.agentDir, "C"), expired.delivery_id)
    expect(existsSync(expiredMarker)).toBe(true)

    const db = new Database(gatewayDatabasePath(h.agentDir))
    try {
      const connection: SqliteConnection = {
        exec: (sql) => db.exec(sql),
        function: (name, options, fn) => db.function(name, options, fn as never),
        setAuthorizer: () => {
          throw new Error("no authorizer here")
        },
        close: () => db.close(),
      }
      const ctx: StoreContext = {
        sql: new Sql(connection),
        config: {
          agent_dir: h.agentDir,
          instance_id: "joined-test",
          runtime_instance: "joined-runtime",
          legacy_mailbox_directories: [],
          busy_timeout_ms: 5000,
          lock_wait_max_ms: 30000,
          test_hooks: {},
        },
        self: {
          pid: process.pid,
          process_start_time: "1",
          instance_id: "joined-test",
          runtime_instance: "joined-runtime",
        },
        stats: { writes: 0, marker_unlinks: 0, transactions: 0 },
        emit: () => {},
        hook: async () => {},
        delay: async () => {},
      }
      migrate(ctx)
      const dueNow = h.clock.now + QUEUED_TTL_MS
      const effects: (() => void)[] = []
      const compensations: (() => void)[] = []
      db.exec("BEGIN IMMEDIATE")
      const joined = await enqueue(
        { ...ctx, afterCommit: effects, afterRollback: compensations },
        {
          provenance: { workspace: "qa", project: "qa" },
          now: dueNow,
          delivery_id: "joined-send-1",
          target_durable_id: "B",
          sender_principal: "session:A",
          sender_node: "A",
          sender_turn: null,
          cause_delivery_id: null,
          claimed_root_id: null,
          origin: { session: "A" },
          actor: "session:A",
          body: "hi",
          mode: "auto",
          expected_turn_id: null,
          binding: null,
          receipt: { idempotency_key: "joined-send-1", args_hash: "h" },
          endpoint_kind: null,
        },
      )
      expect(joined.kind).toBe("inserted")
      // Outer extension transaction rolls back: compensations run, effects do not.
      db.exec("ROLLBACK")
      for (const undo of compensations) undo()

      const stateOf = (id: string) =>
        (db.query("SELECT state FROM deliveries WHERE delivery_id = ?").get(id) as { state: string } | null)?.state
      expect(stateOf(expired.delivery_id)).toBe("queued")
      expect(existsSync(expiredMarker)).toBe(true)

      // Next committed write on the exact same Sql connection sweeps immediately.
      const admitted = await toolReceiptBegin(ctx, {
        principal: "session:A",
        operation: "thread_rename",
        idempotency_key: "after-joined-rollback",
        args_hash: "h",
        now: dueNow + 1,
      })
      expect(admitted.kind).toBe("accepted")
      expect(stateOf(expired.delivery_id)).toBe("refused")
      expect(existsSync(expiredMarker)).toBe(false)
    } finally {
      db.close()
    }
  })

  test("#given NULL, duplicate, multi-operation, and expired receipts across mixed delivery states #when retention sweeps #then it matches the exact live-receipt protection contract without correlated scans (#17148)", async () => {
    const h = (harness = createGatewayHarness())
    const t0 = h.clock.now
    const store = h.store()
    expect(await store.journalMode()).toBe("wal")
    const db = new Database(gatewayDatabasePath(h.agentDir))
    try {
      db.run("PRAGMA busy_timeout = 5000")
      const sweepNow = t0 + DELIVERY_RETENTION_MS + 10
      const exactCutoff = sweepNow - DELIVERY_RETENTION_MS

      // Mixed states and exact updated_at boundary.
      insertDelivery(db, "d-boundary-delete", "applied", exactCutoff, { seq: 1 })
      insertDelivery(db, "d-boundary-keep", "applied", exactCutoff + 1, { seq: 2 })
      insertDelivery(db, "d-refused-delete", "refused", exactCutoff, { seq: 3 })
      insertDelivery(db, "d-queued-old", "queued", exactCutoff, { seq: 4, expiresAt: sweepNow + DAY })
      insertDelivery(db, "d-admitted-old", "admitted", exactCutoff, { seq: 5, expiresAt: sweepNow + DAY })
      insertDelivery(db, "d-live-dup-receipt", "applied", exactCutoff, { seq: 6 })
      insertDelivery(db, "d-live-notice-receipt", "refused", exactCutoff, { seq: 7 })
      insertDelivery(db, "d-expired-receipt", "applied", exactCutoff, { seq: 8 })

      const addReceipt = db.prepare(
        "INSERT INTO receipts (principal, operation, idempotency_key, args_hash, status, delivery_id, owner_instance, created_at, updated_at, expires_at) VALUES (?, ?, ?, 'h', 'completed', ?, 'i', ?, ?, ?)",
      )
      db.transaction(() => {
        // Many NULL delivery_id receipts must never break NOT IN semantics.
        for (let i = 0; i < 40; i++) {
          addReceipt.run(
            "session:A",
            "thread_list",
            receiptDigest("session:A", "thread_list", `null-${i}`),
            null,
            t0,
            t0,
            sweepNow + DAY,
          )
        }
        // Duplicate live receipts referencing the same delivery_id.
        addReceipt.run(
          "session:A",
          "deliver",
          receiptDigest("session:A", "deliver", "dup-1"),
          "d-live-dup-receipt",
          t0,
          t0,
          sweepNow + DAY,
        )
        addReceipt.run(
          "session:B",
          "deliver",
          receiptDigest("session:B", "deliver", "dup-2"),
          "d-live-dup-receipt",
          t0,
          t0,
          sweepNow + DAY,
        )
        // Live receipt under a non-deliver operation referencing a delivery_id.
        addReceipt.run(
          "device:peer",
          "outcome_notice",
          receiptDigest("device:peer", "outcome_notice", "n-1"),
          "d-live-notice-receipt",
          t0,
          t0,
          sweepNow + DAY,
        )
        // Expired receipt is removed in the same sweep, allowing its old delivery to be pruned immediately.
        addReceipt.run(
          "session:A",
          "deliver",
          receiptDigest("session:A", "deliver", "exp-1"),
          "d-expired-receipt",
          t0,
          t0,
          sweepNow,
        )
      })()
      addReceipt.finalize()

      const plan = db
        .query(
          "EXPLAIN QUERY PLAN DELETE FROM deliveries WHERE delivery_id IN (SELECT d.delivery_id FROM deliveries d WHERE d.state IN ('applied', 'refused') AND d.updated_at <= ? AND d.delivery_id NOT IN (SELECT r.delivery_id FROM receipts r WHERE r.delivery_id IS NOT NULL) LIMIT ?)",
        )
        .all(exactCutoff, RETENTION_SWEEP_BATCH) as { detail: string }[]
      expect(plan.some((row) => row.detail.includes("CORRELATED"))).toBe(false)
      expect(plan.some((row) => row.detail.includes("LIST SUBQUERY"))).toBe(true)

      h.clock.now = sweepNow
      await toolCall(store, h.clock.now, "verify-equivalence")
      expect(ids(db, "deliveries", "delivery_id")).toEqual([
        "d-admitted-old",
        "d-boundary-keep",
        "d-live-dup-receipt",
        "d-live-notice-receipt",
        "d-queued-old",
      ])
    } finally {
      db.close()
    }
  })
})
