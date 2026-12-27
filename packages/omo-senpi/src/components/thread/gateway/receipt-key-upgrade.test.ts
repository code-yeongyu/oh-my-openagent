import type { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gatewayDatabasePath } from "./paths"
import { lookupReceipt } from "./receipt-storage-key"
import { Sql, type SqliteConnection } from "./sql"
import { migrate, type StoreContext } from "./store-ops"
import { toolReceiptBegin } from "./store-tool-receipts"
import { createGatewayHarness } from "./testing/harness"
import { settled } from "./testing/settled"

const frozen = new URL("./testing/v14/gateway-store-worker.mjs", import.meta.url)
const scope = (key: string) => ({ principal: "session:caller", operation: "thread_rename", idempotency_key: key })
const digest = (key: string) =>
  createHash("sha256")
    .update("session:caller\0thread_rename\0" + key)
    .digest()

test("an open v14 worker replays real legacy rows; new writers store only scoped digests and old writers cannot admit the same explicit key", async () => {
  const sqlite = await import("bun:sqlite")
  const h = createGatewayHarness()
  const old = h.store({ workerModuleUrl: frozen }),
    now = h.clock.now
  let db: Database | undefined
  try {
    await old.identity()
    const complete = scope("legacy-completed"),
      prepared = scope("legacy-prepared"),
      live = scope("legacy-live"),
      uncertain = scope("legacy-uncertain")
    for (const key of [complete, prepared, uncertain, live])
      expect(await old.toolReceiptBegin({ ...key, now, args_hash: "original" })).toMatchObject({ kind: "accepted" })
    expect(await old.toolReceiptSettle({ ...complete, now, result: { kind: "ok", thread: "original" } })).toBe(true)
    expect(await old.toolReceiptSettle({ ...uncertain, now, error_note: "unknown outcome" })).toBe(true)
    db = new sqlite.Database(gatewayDatabasePath(h.agentDir))
    expect(
      db
        .query(
          "SELECT count(*) AS n FROM receipts WHERE typeof(idempotency_key) = 'text' AND idempotency_key LIKE 'legacy-%'",
        )
        .get(),
    ).toEqual({ n: 4 })
    const beforeTarget = h.session("v14-target", { drainRegistered: false, storeOptions: { workerModuleUrl: frozen } })
    const beforeSender = h.session("v14-sender", { storeOptions: { workerModuleUrl: frozen } })
    const beforeSend = {
      sender: { kind: "session" as const, durable_id: beforeSender.id },
      target: beforeTarget.id,
      text: "old committed",
      idempotency_key: "legacy-delivery",
    }
    const original = await h.engineFor(old).deliver(beforeSend)
    expect(original.kind).toBe("ok")
    expect(
      db
        .query(
          "select count(*) as n from receipts where idempotency_key='legacy-delivery' and typeof(idempotency_key)='text'",
        )
        .get(),
    ).toEqual({ n: 1 })
    const next = h.store()
    await next.identity()
    expect(await next.toolReceiptBegin({ ...live, now, args_hash: "original", inspect: true })).toEqual({
      kind: "uncertain",
      error_note: "the process that began this call ended before recording its outcome",
    })
    expect(await old.toolReceiptSettle({ ...live, now, result: { kind: "ok", thread: "old-owner-finished" } })).toBe(
      true,
    )
    expect(await next.toolReceiptBegin({ ...live, now, args_hash: "original" })).toEqual({
      kind: "replay",
      result: { kind: "ok", thread: "old-owner-finished" },
      expires_at: expect.any(Number),
    })
    const replay = await h.engineFor(next).deliver(beforeSend)
    expect(replay).toMatchObject({
      kind: "ok",
      deduplicated: true,
      delivery_id: original.kind === "ok" ? original.delivery_id : "unreachable",
    })
    expect(await next.list({ target_durable_id: beforeTarget.id })).toHaveLength(1)
    expect(await next.toolReceiptBegin({ ...complete, now, args_hash: "original" })).toMatchObject({
      kind: "replay",
      result: { kind: "ok", thread: "original" },
    })
    expect(await next.toolReceiptBegin({ ...complete, now, args_hash: "other" })).toMatchObject({ kind: "conflict" })
    expect(await next.toolReceiptBegin({ ...uncertain, now, args_hash: "original" })).toMatchObject({
      kind: "uncertain",
    })
    expect(await next.toolReceiptBegin({ ...prepared, now, args_hash: "original" })).not.toMatchObject({
      kind: "accepted",
    })
    const fresh = scope("private-new-key")
    expect(await next.toolReceiptBegin({ ...fresh, now, args_hash: "a" })).toMatchObject({ kind: "accepted" })
    expect(await next.toolReceiptSettle({ ...fresh, now, result: { kind: "ok" } })).toBe(true)
    expect(db.query("SELECT status FROM receipts WHERE idempotency_key = ?").all(fresh.idempotency_key)).toEqual([])
    expect(
      db
        .query("SELECT status FROM receipts WHERE principal=? AND operation=? AND idempotency_key=?")
        .all(fresh.principal, fresh.operation, digest(fresh.idempotency_key)),
    ).toEqual([{ status: "completed" }])
    const legacyAttempt = await settled(old.toolReceiptBegin({ ...fresh, now, args_hash: "a" }))
    expect(legacyAttempt.error).toBeDefined()
    expect(
      (await settled(old.toolReceiptBegin({ ...scope("auto:not-a-delivery"), now, args_hash: "a" }))).error,
    ).toBeDefined()
    expect(await next.toolReceiptBegin({ ...fresh, now, args_hash: "a" })).toMatchObject({ kind: "replay" })
    expect(await next.toolReceiptBegin({ ...fresh, now, args_hash: "other" })).toMatchObject({ kind: "conflict" })

    const target = h.session("target", { drainRegistered: false }),
      sender = h.session("sender")
    const freshSend = {
      sender: { kind: "session" as const, durable_id: sender.id },
      target: target.id,
      text: "one effect",
      idempotency_key: "new-explicit-send",
    }
    const sent = await sender.engine.deliver(freshSend)
    expect(sent.kind).toBe("ok")
    const oldEngine = h.engineFor(old)
    const blocked = await settled(oldEngine.deliver(freshSend))
    expect(blocked.value?.kind).not.toBe("ok")
    expect(await next.list({ target_durable_id: target.id })).toHaveLength(1)
    const forged = await settled(
      oldEngine.deliver({
        ...freshSend,
        text: "forged auto",
        idempotency_key: "auto:12345678-1234-4123-8123-123456789abc",
      }),
    )
    expect(forged.value?.kind).not.toBe("ok")
    expect(await next.list({ target_durable_id: target.id })).toHaveLength(1)
    expect(await sender.engine.deliver(freshSend)).toMatchObject({ kind: "ok", deduplicated: true })
    expect(
      await oldEngine.deliver({ ...freshSend, text: "old generated auto", idempotency_key: undefined }),
    ).toMatchObject({ kind: "ok" })
    expect(await next.list({ target_durable_id: target.id })).toHaveLength(2)
  } finally {
    db?.close()
    await old.dispose()
    await h.dispose()
  }
})

test("lookupReceipt resolves every live/expired BLOB+TEXT slot matrix in one query and skips no-op expiry DELETEs", async () => {
  const sqlite = await import("bun:sqlite")
  const dir = mkdtempSync(join(tmpdir(), "receipt-lookup-matrix-"))
  const dbPath = join(dir, "gateway.sqlite")
  const db = new sqlite.Database(dbPath)
  const executed: string[] = []
  const rawExec = db.exec.bind(db)
  db.exec = ((statement: string) => {
    executed.push(statement)
    return rawExec(statement)
  }) as typeof db.exec
  const ctx: StoreContext = {
    sql: new Sql(db as unknown as SqliteConnection),
    config: {
      agent_dir: dir,
      busy_timeout_ms: 5000,
      lock_wait_max_ms: 5000,
      instance_id: "inst-matrix",
      runtime_instance: null,
      legacy_mailbox_directories: [],
      test_hooks: {},
    },
    self: { pid: process.pid, process_start_time: null, instance_id: "inst-matrix", runtime_instance: null },
    stats: { writes: 0, marker_unlinks: 0, transactions: 0 },
    emit: () => {},
    hook: async () => {},
    delay: async () => {},
    databasePath: dbPath,
  }
  try {
    await migrate(ctx)
    const now = 1_700_000_000_000
    const principal = "session:caller"
    const operation = "thread_rename"
    const states = ["none", "live", "expired"] as const
    const insertSlot = (key: string | Uint8Array, argsHash: string, expiresAt: number) => {
      if (typeof key === "string") {
        // v15 installs a BEFORE INSERT guard against raw TEXT keys; mirror legacy-receipt-hash.test.ts by
        // seeding a temporary BLOB slot and rewriting its primary key to simulate a pre-v15 legacy TEXT row.
        const placeholder = digest(`__legacy-seed__:${key}`)
        ctx.sql.run(
          "INSERT INTO receipts (principal, operation, idempotency_key, args_hash, status, delivery_id, owner_instance, result, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, 'completed', NULL, 'inst-other', '{\"ok\":true}', ?, ?, ?)",
          [principal, operation, placeholder, argsHash, now - 1000, now - 1000, expiresAt],
        )
        ctx.sql.run(
          "UPDATE receipts SET idempotency_key = ? WHERE principal = ? AND operation = ? AND idempotency_key = ?",
          [key, principal, operation, placeholder],
        )
        return
      }
      ctx.sql.run(
        "INSERT INTO receipts (principal, operation, idempotency_key, args_hash, status, delivery_id, owner_instance, result, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, 'completed', NULL, 'inst-other', '{\"ok\":true}', ?, ?, ?)",
        [principal, operation, key, argsHash, now - 1000, now - 1000, expiresAt],
      )
    }

    for (const blobState of states) {
      for (const textState of states) {
        const callerKey = `matrix-${blobState}-${textState}`
        const digestKey = digest(callerKey)
        if (blobState !== "none") {
          insertSlot(digestKey, "blob-hash", blobState === "live" ? now + 60_000 : now - 1)
        }
        if (textState !== "none") {
          insertSlot(callerKey, "text-hash", textState === "live" ? now + 60_000 : now - 1)
        }
        executed.length = 0
        const found = lookupReceipt(ctx, principal, operation, callerKey, now)
        expect(executed).toHaveLength(1)
        if (blobState === "live") {
          expect(found.live?.args_hash).toBe("blob-hash")
          expect(found.storageKey).toEqual(digestKey)
          expect(found.expiredBlob).toBe(false)
        } else if (textState === "live") {
          expect(found.live?.args_hash).toBe("text-hash")
          expect(found.storageKey).toBe(callerKey)
          expect(found.expiredBlob).toBe(false)
        } else {
          expect(found.live).toBeUndefined()
          expect(found.storageKey).toEqual(digestKey)
          expect(found.expiredBlob).toBe(blobState === "expired")
        }
      }
    }

    // Prime retention sweep interval before checking per-call SQL budget.
    await toolReceiptBegin(ctx, { principal, operation, idempotency_key: "prime", args_hash: "p", now })

    // Fresh admission runs zero DELETE FROM receipts statements and a single lookup SELECT.
    executed.length = 0
    expect(
      await toolReceiptBegin(ctx, { principal, operation, idempotency_key: "fresh-1", args_hash: "h1", now }),
    ).toMatchObject({
      kind: "accepted",
    })
    expect(executed.filter((s) => s.includes("DELETE FROM receipts"))).toHaveLength(0)
    expect(executed.filter((s) => s.includes("FROM receipts"))).toHaveLength(1)

    // Inspect runs a single SELECT against receipts.
    executed.length = 0
    expect(
      await toolReceiptBegin(ctx, {
        principal,
        operation,
        idempotency_key: "fresh-1",
        args_hash: "h1",
        now,
        inspect: true,
      }),
    ).toMatchObject({ kind: "in_progress" })
    expect(executed).toHaveLength(1)

    // Expired BLOB slot deletes once and admits a fresh receipt (seeded after the initial sweep so the key-level path clears it).
    insertSlot(digest("expired-reuse"), "old-hash", now - 1)
    executed.length = 0
    expect(
      await toolReceiptBegin(ctx, {
        principal,
        operation,
        idempotency_key: "expired-reuse",
        args_hash: "reused",
        now,
      }),
    ).toMatchObject({ kind: "accepted" })
    expect(executed.filter((s) => s.includes("DELETE FROM receipts"))).toHaveLength(1)
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
