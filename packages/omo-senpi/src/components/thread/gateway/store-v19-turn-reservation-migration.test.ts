import { Database } from "bun:sqlite"
import { afterEach, expect, test } from "bun:test"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"

import { createInboxDrain } from "./drain"
import { gatewayDatabasePath } from "./paths"
import { GATEWAY_MIGRATIONS, TURN_RESERVATION_COLUMNS } from "./schema"
import { createGatewayHarness, type GatewayHarness } from "./testing/harness"

// Storage contract (#15871): v19 adds a follow-up's promised turn id and each session's issued one as two INTEGER
// columns. A store written by the build before it opens with every queued row it held, the new columns empty, and
// its drain admits those rows in their original order, as the build that queued them would have.

let harness: GatewayHarness | undefined
afterEach(async () => {
  await harness?.dispose()
  harness = undefined
})

const V19_STEP = GATEWAY_MIGRATIONS.findIndex((step) =>
  step.some((statement) => statement.includes("reserved_turn_epoch")),
)

function columnTypes(db: Database, table: string): Record<string, string> {
  return Object.fromEntries(
    (db.query(`PRAGMA table_info(${table})`).all() as { name: string; type: string }[]).map((c) => [c.name, c.type]),
  )
}

test("#given the schema #when the turn-reservation step is looked up #then it is the last step and adds exactly its two INTEGER columns", () => {
  expect(V19_STEP).toBe(GATEWAY_MIGRATIONS.length - 1)
  expect(GATEWAY_MIGRATIONS[V19_STEP]).toEqual(
    TURN_RESERVATION_COLUMNS.map(([table, column]) => `ALTER TABLE ${table} ADD COLUMN ${column} INTEGER`),
  )
})

test("#given a v18 store holding a queued follow-up and a queued auto row #when this build opens and drains it #then it reaches v19, loses no row, leaves the new columns empty, and admits both in their original order", async () => {
  const h = (harness = createGatewayHarness())
  const path = gatewayDatabasePath(h.agentDir)
  mkdirSync(dirname(path), { recursive: true })
  const db = new Database(path)
  try {
    db.exec("PRAGMA journal_mode = WAL")
    for (const step of GATEWAY_MIGRATIONS.slice(0, V19_STEP)) for (const statement of step) db.exec(statement)
    db.exec(`PRAGMA user_version = ${V19_STEP}`)
    const insert = db.query(
      `INSERT INTO deliveries (delivery_id, target_durable_id, seq, sender, envelope, body, bytes, mode_requested, state, root_id, hop, created_at, updated_at, expires_at)
       VALUES (?, 'B', ?, 'session:A', ?, ?, ?, ?, 'queued', 'root-1', 1, ?, ?, ?)`,
    )
    for (const [id, seq, mode, body] of [
      ["v18-follow-up", 1, "follow_up", "first"],
      ["v18-auto", 2, "auto", "second"],
    ] as const)
      insert.run(
        id,
        seq,
        JSON.stringify({
          provenance: { workspace: "w", project: "p" },
          origin: { session: "A" },
          actor: "A",
          via: ["A"],
          root_id: "root-1",
          hop: 1,
          delivery_id: id,
        }),
        body,
        body.length,
        mode,
        h.clock.now,
        h.clock.now,
        h.clock.now + 60_000,
      )
  } finally {
    db.close()
  }

  // when
  const store = h.store()
  const rows = await store.list({ target_durable_id: "B" })

  // then: every row survives, still queued, with no promised turn
  expect(rows.map((row) => [row.delivery_id, row.state, row.reserved_turn_epoch])).toEqual([
    ["v18-follow-up", "queued", null],
    ["v18-auto", "queued", null],
  ])
  const check = new Database(path, { readonly: true })
  try {
    expect(check.query("PRAGMA user_version").get()).toEqual({ user_version: GATEWAY_MIGRATIONS.length })
    expect(columnTypes(check, "deliveries")["reserved_turn_epoch"]).toBe("INTEGER")
    expect(columnTypes(check, "session_meta")["turn_epoch_issued"]).toBe("INTEGER")
  } finally {
    check.close()
  }

  // and a drain admits them as the build that queued them would: in their order, none dropped
  const receiver = h.session("B-reopened")
  const drain = createInboxDrain({
    store,
    runtime: receiver.runtime,
    durableId: "B",
    sessionPath: () => receiver.runtime.sessionPath,
  })
  receiver.runtime.beginUserTurn()
  await drain.drain({ reason: "start" })
  expect(receiver.runtime.enqueueCalls.map((call) => call.delivery_id)).toEqual(["v18-follow-up", "v18-auto"])
})
