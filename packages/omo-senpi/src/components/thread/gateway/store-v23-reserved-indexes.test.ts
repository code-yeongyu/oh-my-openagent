import { Database } from "bun:sqlite"
import { afterEach, expect, test } from "bun:test"
import { mkdirSync } from "node:fs"
import { dirname, join } from "node:path"

import { createInboxDrain } from "./drain"
import { gatewayDatabasePath } from "./paths"
import { GATEWAY_MIGRATIONS, gatewayReaderFloor } from "./schema"
import { FakeSessionRuntime } from "./testing/fake-runtime"
import { createGatewayHarness, type GatewayHarness } from "./testing/harness"

/**
 * #18164: one message to a long-lived session read every delivery it ever got. The promised-turn
 * lookups (`reserveTurn`, `turnFloor`) had no index holding `reserved_turn_epoch`, and the
 * reconcile pass took its order from UNIQUE (target_durable_id, seq), walking the whole history
 * to find the few open rows. This owns the bound: the same plans, reading only the open rows and
 * the last index entry, at 200 and at 20,000 historical deliveries, with the promised numbers
 * and an older binary's writes on the same store unchanged.
 */
let harness: GatewayHarness | undefined
afterEach(async () => {
  await harness?.dispose()
  harness = undefined
})

const V23_STEP = GATEWAY_MIGRATIONS.findIndex((step) =>
  step.some((statement) => statement.includes("deliveries_reserved_turn")),
)

const ENVELOPE = JSON.stringify({ provenance: { workspace: "Example", project: "project" } })
const BODY = "x".repeat(512)

/** A v22 store holding `history` terminal follow-ups and two open ones for `target`, each promised its seq as its turn. */
function seedHistory(db: Database, target: string, history: number): void {
  const insert = db.prepare(
    `INSERT INTO deliveries (delivery_id, target_durable_id, seq, sender, envelope, mode_requested, mode_effective, body, bytes, state, root_id, hop, created_at, updated_at, expires_at, reserved_turn_epoch)
     VALUES (?, ?, ?, 'session:sender', ?, 'follow_up', 'follow_up', ?, ${BODY.length}, ?, 'root-1', 1, 1, 1, 9999999999999, ?)`,
  )
  db.transaction(() => {
    for (let seq = 1; seq <= history; seq++)
      insert.run(`${target}-old-${seq}`, target, seq, ENVELOPE, BODY, seq % 2 === 0 ? "applied" : "refused", seq)
    for (let seq = history + 1; seq <= history + 2; seq++)
      insert.run(`${target}-open-${seq}`, target, seq, ENVELOPE, BODY, "queued", seq)
  })()
  insert.finalize()
}

function explain(db: Database, sql: string, params: unknown[]): string {
  return (db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...(params as never[])) as { detail: string }[])
    .map((row) => row.detail)
    .join(" | ")
}

test("#given a v22 store with 200 and 20,000 historical deliveries #when this build opens it #then it migrates to v23 at reader floor 14 and every per-message lookup reads only open rows and the last promised turn", async () => {
  // given
  const h = (harness = createGatewayHarness())
  const path = gatewayDatabasePath(h.agentDir)
  mkdirSync(dirname(path), { recursive: true })
  const seed = new Database(path)
  try {
    seed.exec("PRAGMA journal_mode = WAL")
    for (const step of GATEWAY_MIGRATIONS.slice(0, V23_STEP)) for (const statement of step) seed.exec(statement)
    seed.exec(`PRAGMA user_version = ${V23_STEP}`)
    seedHistory(seed, "C", 200)
    seedHistory(seed, "B", 20_000)
    seed.query("INSERT INTO session_meta (durable_id, next_seq, turn_epoch_issued) VALUES ('B', 20003, 7)").run()
  } finally {
    seed.close()
  }

  // when
  const store = h.store()
  expect(await store.list({ target_durable_id: "B", states: ["queued"] })).toHaveLength(2)

  // then
  const check = new Database(path)
  try {
    expect(check.query("PRAGMA user_version").get()).toEqual({ user_version: GATEWAY_MIGRATIONS.length })
    expect(gatewayReaderFloor(V23_STEP + 1)).toBe(14)

    for (const [target, history] of [
      ["C", 200],
      ["B", 20_000],
    ] as const) {
      // The next promise: a covering-index seek to the session's last promised turn, however long its history is.
      const reservePlan = explain(
        check,
        "SELECT MAX(reserved_turn_epoch) AS m FROM deliveries WHERE target_durable_id = ? AND reserved_turn_epoch IS NOT NULL",
        [target],
      )
      expect(reservePlan).toContain("SEARCH deliveries USING COVERING INDEX deliveries_reserved_turn")
      expect(reservePlan).not.toContain("SCAN")

      // The drain's floor over open rows only: a terminal promise above every open one cannot widen it.
      const floorPlan = explain(
        check,
        "SELECT MAX(reserved_turn_epoch) AS m FROM deliveries WHERE target_durable_id = ? AND state IN ('queued', 'admitting', 'admitted') AND reserved_turn_epoch IS NOT NULL",
        [target],
      )
      expect(floorPlan).toContain("SEARCH deliveries USING COVERING INDEX deliveries_open_reserved_turn")
      expect(floorPlan).not.toContain("SCAN")

      // The reconcile pass's open rows, in seq order: the state index or v24's partial open-session index,
      // never the UNIQUE (target_durable_id, seq) walk over the whole history.
      const openPlan = explain(
        check,
        "SELECT * FROM deliveries WHERE target_durable_id = ? AND state IN ('queued', 'admitting', 'admitted') ORDER BY +seq",
        [target],
      )
      expect(openPlan).toMatch(
        /SEARCH deliveries USING (?:COVERING )?INDEX deliveries_(?:target_state_seq|open_sessions)\b/,
      )
      expect(openPlan).not.toContain("sqlite_autoindex")
      expect(openPlan).not.toContain("SCAN deliveries")

      // The answers themselves do not move with the history either: two open rows, promised history + 1 and + 2.
      const open = check
        .query(
          "SELECT reserved_turn_epoch AS turn FROM deliveries WHERE target_durable_id = ? AND state IN ('queued', 'admitting', 'admitted') ORDER BY +seq",
        )
        .all(target) as { turn: number }[]
      expect(open.map((row) => row.turn)).toEqual([history + 1, history + 2])
    }

    // An older omo beside this one: its plain MAX (no IS NOT NULL, no new index in its plan) still
    // answers, its insert and state change are maintained in the new indexes by SQLite, and the
    // floor it records lets it keep using the store.
    const olderMax = check
      .query("SELECT MAX(reserved_turn_epoch) AS m FROM deliveries WHERE target_durable_id = 'B'")
      .get() as { m: number }
    expect(olderMax.m).toBe(20_002)
    check
      .query(
        `INSERT INTO deliveries (delivery_id, target_durable_id, seq, sender, envelope, mode_requested, mode_effective, body, bytes, state, root_id, hop, created_at, updated_at, expires_at, reserved_turn_epoch)
         VALUES ('B-older', 'B', 20003, 'session:sender', ?, 'follow_up', 'follow_up', ?, ${BODY.length}, 'queued', 'root-1', 1, 1, 1, 9999999999999, ?)`,
      )
      .run(ENVELOPE, BODY, olderMax.m + 1)
    check.query("UPDATE session_meta SET next_seq = 20004 WHERE durable_id = 'B'").run()
    check.query("UPDATE deliveries SET state = 'applied' WHERE delivery_id = 'B-open-20002'").run()
    expect(check.query("SELECT value FROM gateway_meta WHERE key = 'reader_floor'").get()).toEqual({ value: "14" })
  } finally {
    check.close()
  }

  // The new drain's floor names the older binary's promise (20003), not the applied 20002 or the history.
  h.session("A")
  h.phantom("B")
  const sessionPath = join(h.agentDir, "sessions", "B.jsonl")
  const runtime = new FakeSessionRuntime(sessionPath, "B", h.agentDir)
  runtime.beginUserTurn()
  const drain = createInboxDrain({
    store,
    runtime,
    durableId: "B",
    sessionPath: () => sessionPath,
    now: () => h.clock.now,
  })
  await drain.drain({ reason: "inbox" })
  expect(runtime.reservedThrough).toBe(20_003)

  // And the next follow-up is promised exactly the next id above every promise already made.
  const sent = await h
    .get("A")
    .engine.deliver({ sender: { kind: "session", durable_id: "A" }, target: "B", text: "next", mode: "follow_up" })
  if (sent.kind !== "ok" || !("turn_id" in sent.delivery))
    throw new Error(`expected a promised turn, got ${JSON.stringify(sent)}`)
  expect(sent.delivery.turn_id).toBe("20004")
})
