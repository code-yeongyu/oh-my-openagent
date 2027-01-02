import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"

import { OPEN_INTAKE_SQL } from "./open-intake-sql"
import { gatewayDatabasePath } from "./paths"
import { GATEWAY_MIGRATIONS, gatewayReaderFloor, RESERVED_TURN_INDEXES } from "./schema"
import { Sql, type SqliteConnection } from "./sql"
import { createGatewayHarness } from "./testing/harness"

test("#given five open deliveries #when history grows from 200 to 20,000 #then openSessions visits only five rows", async () => {
  const h = createGatewayHarness()
  try {
    const store = h.store()
    await store.identity()
    const db = new Database(gatewayDatabasePath(h.agentDir))
    try {
      const sql = new Sql(db as unknown as SqliteConnection)
      let visits = 0
      db.function("visit", () => {
        visits++
        return 1
      })
      const counts: number[] = []
      for (const [first, last] of [[1, 205], [206, 20_005]] as const) {
        db.exec(`WITH RECURSIVE ids(n) AS (VALUES(${first}) UNION ALL SELECT n+1 FROM ids WHERE n < ${last})
          INSERT INTO deliveries (delivery_id, target_durable_id, seq, sender, envelope, body, bytes, mode_requested,
            state, root_id, hop, created_at, updated_at, expires_at)
          SELECT 'd'||n, 'target', n, 'session:s', '{"provenance":{"workspace":"w","project":"p"}}', 'x', 1, 'auto',
            CASE WHEN n <= 5 THEN 'queued' ELSE 'applied' END, 'r', 1, 1, 1, 9999999999999 FROM ids`)
        expect(await store.intakeMarks.openSessions()).toEqual([{ durable_id: "target", devices: [], local: true }])
        // Count candidates before SQLite evaluates the state filter, using the worker's ordered query.
        visits = 0
        const rows = sql.all(
          ["target_durable_id", "device", "state", "admitted_by", "ledger_id"],
          OPEN_INTAKE_SQL.replace("WHERE ", "WHERE visit() AND "),
          [],
          "target_durable_id",
        )
        expect(rows).toHaveLength(5)
        counts.push(visits)
      }
      expect(counts).toEqual([5, 5])
      const plan = db.query(`EXPLAIN QUERY PLAN ${OPEN_INTAKE_SQL} ORDER BY target_durable_id`).all()
      expect(plan).toContainEqual(expect.objectContaining({ detail: "SCAN deliveries USING INDEX deliveries_open_sessions" }))
    } finally {
      db.close()
    }
  } finally {
    await h.dispose()
  }
})

for (const layout of ["promised turns", "open sessions"]) {
  test(`#given a v23 store with only the ${layout} indexes #when upgraded #then both sets of indexes are present`, async () => {
    const h = createGatewayHarness()
    try {
      const path = gatewayDatabasePath(h.agentDir)
      mkdirSync(dirname(path), { recursive: true })
      const seed = new Database(path)
      try {
        for (const step of GATEWAY_MIGRATIONS.slice(0, 23)) for (const statement of step) seed.exec(statement)
        if (layout === "open sessions") {
          for (const name of RESERVED_TURN_INDEXES) seed.exec(`DROP INDEX ${name}`)
          seed.exec("CREATE INDEX deliveries_open_sessions ON deliveries (target_durable_id, state) WHERE state IN ('queued', 'admitting', 'admitted')")
        }
        seed.exec("PRAGMA user_version = 23")
      } finally {
        seed.close()
      }
      expect(await h.store().intakeMarks.openSessions()).toEqual([])
      const db = new Database(path)
      try {
        expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: GATEWAY_MIGRATIONS.length })
        expect(gatewayReaderFloor(24)).toBe(14)
        const indexes = db.query("SELECT name FROM pragma_index_list('deliveries')").all()
        for (const name of [...RESERVED_TURN_INDEXES, "deliveries_open_sessions"]) expect(indexes).toContainEqual({ name })
      } finally {
        db.close()
      }
    } finally {
      await h.dispose()
    }
  })
}
