import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { join } from "node:path"
import { createInboxDrain } from "./drain"
import { Sql, type SqliteConnection } from "./sql"
import type { GatewayStore } from "./store"
import { enqueue, migrate, reconcile, type StoreContext } from "./store-ops"
import { FakeSessionRuntime } from "./testing/fake-runtime"
import { createGatewayHarness } from "./testing/harness"
import { reserveTurn } from "./turn-reservation"

async function measure(history: number) {
  const h = createGatewayHarness()
  const db = new Database(":memory:")
  try {
    const base = h.store()
    h.phantom("A")
    h.phantom("B")
    let visits = 0
    // Count candidates before residual predicates, including rows SQLite discards.
    // A zero-argument non-deterministic function leaves the covering indexes usable.
    db.function("visit", { deterministic: false }, () => ++visits)
    const connection: SqliteConnection = {
      exec: (sql) => db.exec(sql.replace(/\bFROM\s+deliveries\s+WHERE\s+/gi, "$&visit() AND ")),
      function: (name, options, fn) => db.function(name, options, fn as never),
      setAuthorizer: () => {
        throw new Error("unexpected authorizer")
      },
      close: () => db.close(),
    }
    const ctx: StoreContext = {
      sql: new Sql(connection),
      config: {
        agent_dir: h.agentDir,
        instance_id: "test",
        runtime_instance: null,
        legacy_mailbox_directories: [],
        busy_timeout_ms: 5000,
        lock_wait_max_ms: 30000,
        test_hooks: {},
      },
      self: await base.identity(),
      stats: { writes: 0, marker_unlinks: 0, transactions: 0 },
      emit: () => {},
      hook: async () => {},
      delay: async () => {},
    }
    await migrate(ctx)
    db.exec(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n < ${history + 5})
      INSERT INTO deliveries (delivery_id,target_durable_id,seq,sender,envelope,mode_requested,mode_effective,body,bytes,state,root_id,hop,created_at,updated_at,expires_at,reserved_turn_epoch)
      SELECT 'row-'||n,'B',n,'session:A','{"provenance":{"workspace":"qa","project":"qa"}}','follow_up','follow_up','x',1,
        CASE WHEN n <= ${history} THEN 'applied' ELSE 'queued' END,'root',1,${h.clock.now},${h.clock.now},9999999999999,n FROM ids;
      INSERT INTO session_meta (durable_id,turn_epoch_issued,next_seq) VALUES ('B',1,${history + 6})`)
    let passes = 0
    const store: GatewayStore = {
      ...base,
      enqueue: (request) => enqueue(ctx, request),
      reconcile: (request) => {
        passes++
        return reconcile(ctx, request)
      },
    }
    const path = join(h.agentDir, "sessions", "B.jsonl")
    const runtime = new FakeSessionRuntime(path, "B", h.agentDir)
    runtime.beginUserTurn()
    const drain = createInboxDrain({ store, runtime, durableId: "B", sessionPath: () => path, now: () => h.clock.now })
    const wake = () => drain.drain({ reason: "inbox" })
    visits = 0
    expect(reserveTurn(ctx, "B")).toBe(history + 6)
    const reserve = visits
    visits = 0
    await wake()
    expect(runtime.reservedThrough).toBe(history + 5)
    const single = visits
    visits = 0
    passes = 0
    await Promise.all(Array.from({ length: 5 }, wake))
    const burst = visits
    drain.stop()
    visits = 0
    const sent = await h
      .engineFor(store)
      .deliver({ sender: { kind: "session", durable_id: "A" }, target: "B", text: "next", mode: "follow_up" })
    expect(sent).toMatchObject({ kind: "ok", delivery: { turn_id: String(history + 6) } })
    return { reserve, single, burst, passes, accept: visits }
  } finally {
    db.close()
    await h.dispose()
  }
}

test("#given five open follow-ups #when history grows #then delivery row visits stay constant", async () => {
  const small = await measure(200)
  const large = await measure(20_000)
  expect(large).toEqual(small)
  expect(small.reserve).toBe(1)
  expect(small.single).toBeGreaterThanOrEqual(5)
  expect(small.burst).toBe(small.single)
  expect(small.passes).toBe(1)
  expect(small.accept).toBeGreaterThan(0)
})
