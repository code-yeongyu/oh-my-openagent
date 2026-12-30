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

const V21_STEP = GATEWAY_MIGRATIONS.findIndex((step) =>
  step.some((statement) => statement.includes("deliveries_claimed_state")),
)

function explain(db: Database, sql: string, params: unknown[] = []): string {
  return (db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...(params as never[])) as { detail: string }[])
    .map((row) => row.detail)
    .join(" | ")
}

test("#given a v20 gateway store #when this build opens it #then it migrates to v21, keeps reader_floor at 14, and plans all hot sweep/receipt lookups with partial indexes", async () => {
  const h = (harness = createGatewayHarness())
  const path = gatewayDatabasePath(h.agentDir)
  mkdirSync(dirname(path), { recursive: true })
  const db = new Database(path)
  try {
    db.exec("PRAGMA journal_mode = WAL")
    for (const step of GATEWAY_MIGRATIONS.slice(0, V21_STEP)) for (const statement of step) db.exec(statement)
    db.exec(`PRAGMA user_version = ${V21_STEP}`)
    // Ensure a malformed non-JSON receipt row survives migration without crashing json_extract.
    db.query(
      `INSERT INTO receipts (principal, operation, idempotency_key, args_hash, status, delivery_id, owner_instance, result, created_at, updated_at, expires_at)
       VALUES ('session:A', 'thread_send:remote', ?, 'hash', 'completed', NULL, 'inst', 'not-json', 1, 1, 9999999999999)`,
    ).run(new Uint8Array(32).fill(1))
  } finally {
    db.close()
  }

  const store = h.store()
  expect(await store.list({ target_durable_id: "B" })).toEqual([])

  const check = new Database(path, { readonly: true })
  try {
    expect(check.query("PRAGMA user_version").get()).toEqual({ user_version: GATEWAY_MIGRATIONS.length })
    expect(gatewayReaderFloor(V21_STEP + 1)).toBe(14)

    expect(explain(check, "SELECT 1 AS n FROM deliveries WHERE state IN ('admitting', 'admitted') LIMIT 1")).toContain(
      "deliveries_claimed_state",
    )

    expect(
      explain(
        check,
        "SELECT DISTINCT target_durable_id FROM deliveries WHERE state IN ('admitting', 'admitted') AND admitted_by IS NOT NULL AND expires_at <= ? LIMIT 100",
        [h.clock.now],
      ),
    ).toContain("deliveries_claimed_state")

    expect(
      explain(
        check,
        "SELECT delivery_id, target_durable_id FROM deliveries WHERE state = 'queued' AND ledger_id IS NULL AND expires_at <= ? LIMIT 100",
        [h.clock.now],
      ),
    ).toContain("deliveries_queued_expiry")

    expect(
      explain(check, "SELECT rowid FROM receipts WHERE operation = 'deliver' AND delivery_id = ?", [
        "00000000-0000-4000-8000-000000000001",
      ]),
    ).toContain("receipts_delivery_id")

    expect(
      explain(
        check,
        "SELECT rowid FROM receipts WHERE principal = ? AND operation = 'deliver' AND delivery_id = ? AND status = 'completed' AND expires_at > ?",
        ["session:A", "00000000-0000-4000-8000-000000000001", h.clock.now],
      ),
    ).toContain("receipts_delivery_id")

    expect(
      explain(
        check,
        "SELECT idempotency_key, result FROM receipts WHERE principal = ? AND operation = ? AND status = 'completed' AND expires_at > ? AND json_valid(result) AND json_extract(result, '$.delivery_id') = ?",
        ["session:A", "thread_send:remote", h.clock.now, "00000000-0000-4000-8000-000000000001"],
      ),
    ).toContain("receipts_remote_delivery_id")
  } finally {
    check.close()
  }
})
