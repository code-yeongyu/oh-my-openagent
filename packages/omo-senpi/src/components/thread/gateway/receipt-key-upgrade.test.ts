import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { gatewayDatabasePath } from "./paths"
import { createGatewayHarness } from "./testing/harness"
import { settled } from "./testing/settled"

const frozen = new URL("./testing/v14/gateway-store-worker.mjs", import.meta.url)
const scope = (key: string) => ({ principal: "session:caller", operation: "thread_rename", idempotency_key: key })
const digest = (key: string) =>
  createHash("sha256")
    .update("session:caller\0thread_rename\0" + key)
    .digest()

test("an open v14 worker replays real legacy rows; new writers store only scoped digests and old writers cannot admit the same explicit key", async () => {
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
    db = new Database(gatewayDatabasePath(h.agentDir))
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
