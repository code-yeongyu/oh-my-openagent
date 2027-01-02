import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"

import { OPEN_INTAKE_SQL } from "./open-intake-sql"
import { gatewayDatabasePath } from "./paths"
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
