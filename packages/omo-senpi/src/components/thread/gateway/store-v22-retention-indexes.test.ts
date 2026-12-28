import { Database } from "bun:sqlite"
import { afterEach, expect, test } from "bun:test"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"

import { gatewayDatabasePath } from "./paths"
import { GATEWAY_MIGRATIONS, gatewayReaderFloor } from "./schema"
import { createGatewayHarness, type GatewayHarness } from "./testing/harness"

let harness: GatewayHarness | undefined
afterEach(async () => {
  await harness?.dispose()
  harness = undefined
})

const V22_STEP = GATEWAY_MIGRATIONS.findIndex((step) =>
  step.some((statement) => statement.includes("deliveries_terminal_retention")),
)

function explain(db: Database, sql: string, params: unknown[] = []): string {
  return (db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...(params as never[])) as { detail: string }[])
    .map((row) => row.detail)
    .join(" | ")
}

test("#given a v21 gateway store #when this build opens it #then it migrates to v22, keeps reader_floor at 14, and plans all retention sweep queries with indexes", async () => {
  const h = (harness = createGatewayHarness())
  const path = gatewayDatabasePath(h.agentDir)
  mkdirSync(dirname(path), { recursive: true })
  const db = new Database(path)
  try {
    db.exec("PRAGMA journal_mode = WAL")
    for (const step of GATEWAY_MIGRATIONS.slice(0, V22_STEP)) for (const statement of step) db.exec(statement)
    db.exec(`PRAGMA user_version = ${V22_STEP}`)
  } finally {
    db.close()
  }

  const store = h.store()
  expect(await store.list({ target_durable_id: "B" })).toEqual([])

  const check = new Database(path, { readonly: true })
  try {
    expect(check.query("PRAGMA user_version").get()).toEqual({ user_version: GATEWAY_MIGRATIONS.length })
    expect(gatewayReaderFloor(V22_STEP + 1)).toBe(14)

    expect(
      explain(
        check,
        "DELETE FROM deliveries WHERE delivery_id IN (SELECT d.delivery_id FROM deliveries d WHERE d.state IN ('applied', 'refused') AND d.updated_at <= ? AND d.delivery_id NOT IN (SELECT r.delivery_id FROM receipts r WHERE r.delivery_id IS NOT NULL) LIMIT 256)",
        [h.clock.now],
      ),
    ).toContain("deliveries_terminal_retention")

    expect(
      explain(
        check,
        "DELETE FROM causal_roots WHERE root_id IN (SELECT r.root_id FROM causal_roots r WHERE r.expires_at <= ? AND NOT EXISTS (SELECT 1 FROM causal_edges e WHERE e.root_id = r.root_id) LIMIT 256)",
        [h.clock.now],
      ),
    ).toContain("causal_roots_expiry")

    expect(
      explain(
        check,
        "DELETE FROM rate_buckets WHERE rowid IN (SELECT rowid FROM rate_buckets WHERE updated_at <= ? LIMIT 256)",
        [h.clock.now],
      ),
    ).toContain("rate_buckets_updated")

    expect(
      explain(
        check,
        "DELETE FROM session_meta WHERE durable_id IN (SELECT m.durable_id FROM session_meta m WHERE m.incarnation IS NULL AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.target_durable_id = m.durable_id) LIMIT 256)",
      ),
    ).toContain("session_meta_idle")
  } finally {
    check.close()
  }
})
