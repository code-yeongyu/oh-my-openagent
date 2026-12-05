import { Database } from "bun:sqlite"
import { afterEach, expect, test } from "bun:test"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"

import { gatewayDatabasePath } from "./paths"
import { GATEWAY_MIGRATIONS, gatewayReaderFloor } from "./schema"
import { createGatewayHarness, type GatewayHarness } from "./testing/harness"
import { settled } from "./testing/settled"

let harness: GatewayHarness | undefined
afterEach(async () => {
  await harness?.dispose()
  harness = undefined
})

function gateway() {
  const h = (harness = createGatewayHarness())
  return { store: h.store(), path: gatewayDatabasePath(h.agentDir) }
}

function v19(path: string): Database {
  mkdirSync(dirname(path), { recursive: true })
  const db = new Database(path)
  for (const step of GATEWAY_MIGRATIONS.slice(0, 19)) for (const statement of step) db.exec(statement)
  db.exec("PRAGMA user_version = 19; INSERT INTO gateway_meta VALUES ('reader_floor', '14')")
  return db
}

const insertReceipt = `INSERT INTO receipts (principal, operation, idempotency_key, args_hash, status,
  delivery_id, owner_instance, created_at, updated_at, expires_at) VALUES ('session:caller', ?, ?, 'hash',
  'completed', ?, 'instance', 1, 2, 3)`

test("#given a v19 store #when upgraded to v20 #then realm, receipts and legacy parentage are untouched, and custody starts empty", async () => {
  const { store, path } = gateway()
  const db = v19(path)
  try {
    db.exec(
      "INSERT INTO thread_creations (creator_durable_id, created_durable_id, created_at) VALUES ('lead', 'legacy-child', 1)",
    )
    db.query(insertReceipt).run("thread_rename", Buffer.alloc(32, 1), null)
    const realm = db.query("SELECT value FROM gateway_meta WHERE key = 'realm_id'").get()
    const receipts = db.query("SELECT * FROM receipts").all()
    const parentage = db.query("SELECT * FROM thread_creations").all()

    await store.identity()

    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 20 })
    expect(db.query("SELECT value FROM gateway_meta WHERE key = 'reader_floor'").get()).toEqual({ value: "14" })
    expect(db.query("SELECT value FROM gateway_meta WHERE key = 'realm_id'").get()).toEqual(realm)
    expect(db.query("SELECT * FROM receipts").all()).toEqual(receipts)
    expect(db.query("SELECT * FROM thread_creations").all()).toEqual(parentage)
    expect(db.query("SELECT * FROM connector_floor").all()).toEqual([])
    expect(db.query("SELECT * FROM connector_children").all()).toEqual([])

    const receipt = db.query(insertReceipt)
    expect(() => receipt.run("thread_rename", "explicit-key", null)).toThrow(
      "explicit receipt keys require an upgraded writer",
    )
    expect(() => receipt.run("thread_rename", Buffer.alloc(32, 2), null)).not.toThrow()
    const delivery = "12345678-1234-4123-8123-123456789abc"
    expect(() => receipt.run("deliver", `auto:${delivery}`, delivery)).not.toThrow()
  } finally {
    db.close()
  }
})

test("#given fresh storage #then both tables have only custody fields, are core-owned, and need no newer reader", async () => {
  const { store, path } = gateway()
  await store.identity()
  const db = new Database(path, { readonly: true })
  try {
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: GATEWAY_MIGRATIONS.length })
    expect(db.query("SELECT name FROM pragma_table_info('connector_floor') ORDER BY cid").values()).toEqual([
      ["binding_id"],
      ["min_gen"],
    ])
    expect(db.query("SELECT name FROM pragma_table_info('connector_children') ORDER BY cid").values()).toEqual([
      ["binding_id"],
      ["lead_id"],
      ["thread"],
      ["kind"],
      ["gen"],
      ["created_at"],
      ["closed_at"],
    ])
    expect(
      db
        .query(
          `SELECT s.name FROM sqlite_schema s LEFT JOIN extension_objects e ON e.type = s.type AND e.name = s.name
        WHERE s.tbl_name IN ('connector_floor', 'connector_children') AND (e.name IS NULL OR e.owner IS NOT NULL)`,
        )
        .all(),
    ).toEqual([])
    expect(gatewayReaderFloor(20)).toBe(gatewayReaderFloor(19))
    expect(db.query("SELECT value FROM gateway_meta WHERE key = 'reader_floor'").get()).toEqual({ value: "14" })
  } finally {
    db.close()
  }
})

test("#given an extension already owns a new table name #then v20 rolls back without adopting it", async () => {
  const { store, path } = gateway()
  const db = v19(path)
  try {
    db.exec(`CREATE TABLE Connector_Children (value TEXT);
      INSERT INTO Connector_Children VALUES ('preserved');
      INSERT INTO extension_objects VALUES ('table', 'connector_children', 'connector')`)

    expect((await settled(store.identity())).error?.message).toMatch(/connector_children already exists/i)
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 19 })
    expect(db.query("SELECT owner FROM extension_objects WHERE name = 'connector_children'").get()).toEqual({
      owner: "connector",
    })
    expect(db.query("SELECT * FROM Connector_Children").all()).toEqual([{ value: "preserved" }])
    expect(db.query("SELECT name FROM sqlite_schema WHERE name = 'connector_floor'").get()).toBeNull()
  } finally {
    db.close()
  }
})

test("#given an existing child #then a different lead or binding cannot look it up or insert another claim", async () => {
  const { store, path } = gateway()
  await store.identity()
  const db = new Database(path)
  try {
    const insert = db.query("INSERT INTO connector_children VALUES (?, ?, ?, 'local', ?, 10, NULL)")
    insert.run("binding-a", "lead-a", "child", 0)
    const lookup = db.query(`SELECT gen, closed_at FROM connector_children
      WHERE binding_id = ? AND lead_id = ? AND thread = ? AND closed_at IS NULL`)
    expect(lookup.get("binding-a", "lead-a", "child")).toEqual({ gen: 0, closed_at: null })
    expect(lookup.get("binding-a", "lead-b", "child")).toBeNull()
    expect(lookup.get("binding-b", "lead-a", "child")).toBeNull()
    expect(() => insert.run("binding-a", "lead-a", "child", 1)).toThrow("UNIQUE constraint failed")
    expect(() => insert.run("binding-a", "lead-b", "child", 1)).toThrow("connector child custody cannot change")
    expect(() => insert.run("binding-b", "lead-a", "child", 1)).toThrow("connector child custody cannot change")
    expect(() => db.exec("UPDATE connector_children SET lead_id = 'lead-b' WHERE thread = 'child'")).toThrow(
      "connector child custody cannot change",
    )
    expect(() =>
      db.exec(
        "INSERT OR REPLACE INTO connector_children VALUES ('binding-b', 'lead-a', 'child', 'local', 1, 10, NULL)",
      ),
    ).toThrow("connector child custody cannot change")
    expect(() => insert.run("binding-a", "", "other", 1)).toThrow("CHECK constraint failed")
    expect(() => insert.run("binding-a", "lead-a", "other", -1)).toThrow("CHECK constraint failed")
    expect(() =>
      db.exec("INSERT INTO connector_children VALUES ('binding-a', 'lead-a', 'other', '', 1, 10, NULL)"),
    ).toThrow("CHECK constraint failed")
    db.exec("UPDATE connector_children SET closed_at = 20 WHERE thread = 'child'")
    expect(lookup.get("binding-a", "lead-a", "child")).toBeNull()
    expect(() => insert.run("binding-a", "lead-b", "child", 1)).toThrow("connector child custody cannot change")
    expect(() => insert.run("binding-a", "lead-b", "new-child", 1)).not.toThrow()
  } finally {
    db.close()
  }
})

test("#given a binding generation floor #then later writers can raise or repeat it but cannot move it backwards", async () => {
  const { store, path } = gateway()
  await store.identity()
  const db = new Database(path)
  try {
    const upsert = db.query(`INSERT INTO connector_floor VALUES (?, ?)
      ON CONFLICT(binding_id) DO UPDATE SET min_gen = excluded.min_gen`)
    upsert.run("binding-a", 0)
    upsert.run("binding-a", 3)
    upsert.run("binding-a", 3)
    upsert.run("binding-b", 1)
    expect(() => upsert.run("binding-a", 2)).toThrow("connector generation floor cannot decrease")
    expect(() => db.exec("UPDATE connector_floor SET min_gen = 2 WHERE binding_id = 'binding-a'")).toThrow(
      "connector generation floor cannot decrease",
    )
    expect(() => db.exec("INSERT OR REPLACE INTO connector_floor VALUES ('binding-a', 2)")).toThrow(
      "connector generation floor cannot decrease",
    )
    expect(() => upsert.run("binding-c", -1)).toThrow("CHECK constraint failed")
    expect(() => upsert.run("binding-c", 0.5)).toThrow("cannot store REAL value")
    expect(() => upsert.run("binding-c", Number.MAX_SAFE_INTEGER + 1)).toThrow("CHECK constraint failed")
    expect(db.query("SELECT * FROM connector_floor ORDER BY binding_id").all()).toEqual([
      { binding_id: "binding-a", min_gen: 3 },
      { binding_id: "binding-b", min_gen: 1 },
    ])
  } finally {
    db.close()
  }
})
