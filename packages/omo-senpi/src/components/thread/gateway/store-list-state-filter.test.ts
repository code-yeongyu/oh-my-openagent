import { Database } from "bun:sqlite"
import { afterEach, expect, test } from "bun:test"

import { gatewayDatabasePath } from "./paths"
import { createGatewayHarness, type GatewayHarness } from "./testing/harness"
import { withQueuedTurns } from "../tools/queued-turns"

let harness: GatewayHarness | undefined
afterEach(async () => {
  await harness?.dispose()
  harness = undefined
})

const PROVENANCE_ENVELOPE = JSON.stringify({ provenance: { workspace: "Example", project: "project" } })

test("#given a session with historical applied/refused deliveries and active queued/admitting rows #when store.list filters by states #then only matching states return in seq order using deliveries_target_state_seq", async () => {
  const h = (harness = createGatewayHarness())
  const store = h.store()
  await store.list({ target_durable_id: "sess-1" })

  const db = new Database(gatewayDatabasePath(h.agentDir))
  try {
    const insert = db.prepare(
      `INSERT INTO deliveries (delivery_id, target_durable_id, seq, sender, sender_turn, envelope, mode_requested, mode_effective, body, bytes, state, root_id, hop, created_at, updated_at, expires_at, reserved_turn_epoch)
       VALUES (?, ?, ?, 'session:sender', ?, ?, 'follow_up', 'follow_up', 'msg', 3, ?, ?, 0, 1, 1, 9999999999999, ?)`,
    )
    db.transaction(() => {
      insert.run("del-applied", "sess-1", 1, "t-1", PROVENANCE_ENVELOPE, "applied", "root-a", null)
      insert.run("del-refused", "sess-1", 2, "t-2", PROVENANCE_ENVELOPE, "refused", "root-a", null)
      insert.run("del-admitting", "sess-1", 3, "t-3", PROVENANCE_ENVELOPE, "admitting", "root-a", 11)
      insert.run("del-queued", "sess-1", 4, "t-4", PROVENANCE_ENVELOPE, "queued", "root-b", 12)
    })()
    insert.finalize()

    const planSingle = (
      db
        .query("EXPLAIN QUERY PLAN SELECT * FROM deliveries WHERE target_durable_id = ? AND state = ? ORDER BY seq")
        .all("sess-1", "queued") as { detail: string }[]
    )
      .map((r) => r.detail)
      .join(" | ")
    expect(planSingle).toContain("deliveries_target_state_seq")

    const planMulti = (
      db
        .query(
          "EXPLAIN QUERY PLAN SELECT * FROM deliveries WHERE target_durable_id = ? AND state IN (?, ?) ORDER BY +seq",
        )
        .all("sess-1", "queued", "admitting") as { detail: string }[]
    )
      .map((r) => r.detail)
      .join(" | ")
    expect(planMulti).toContain("deliveries_target_state_seq")
  } finally {
    db.close()
  }

  expect((await store.list({ target_durable_id: "sess-1", states: [] })).map((r) => r.delivery_id)).toEqual([])
  expect((await store.list({ target_durable_id: "sess-1", states: ["queued"] })).map((r) => r.delivery_id)).toEqual([
    "del-queued",
  ])
  expect(
    (await store.list({ target_durable_id: "sess-1", states: ["queued", "admitting"] })).map((r) => r.delivery_id),
  ).toEqual(["del-admitting", "del-queued"])
  expect((await store.list({ root_id: "root-a", states: ["applied"] })).map((r) => r.delivery_id)).toEqual([
    "del-applied",
  ])
  expect((await store.list({ target_durable_id: "sess-1" })).map((r) => r.delivery_id)).toEqual([
    "del-applied",
    "del-refused",
    "del-admitting",
    "del-queued",
  ])

  const read = (await withQueuedTurns(store, { kind: "ok", thread: "sess-1" } as never)) as {
    readonly queued_turns?: readonly {
      readonly turn_id: string
      readonly status: string
      readonly delivery_id: string
    }[]
  }
  expect(read.queued_turns).toEqual([
    { turn_id: "11", status: "queued", delivery_id: "del-admitting" },
    { turn_id: "12", status: "queued", delivery_id: "del-queued" },
  ])
})
