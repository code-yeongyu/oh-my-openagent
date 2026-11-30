import { afterEach, describe, expect, test } from "bun:test"
import type { ThreadToolResult } from "../contracts"
import { GATEWAY_RECEIPT_RETENTION_MS } from "../gateway/constants"
import { hashArgs } from "../gateway/hash-args"
import { createRemoteThreadFixture } from "../thread-remote-fixture"
import type { ThreadHostSession } from "../tools"
import { storedKey } from "./receipt-record"
import { createdThreadId } from "./session-host"

// omo#14060: the connection to this device's host can close after the host made the session and before its reply
// arrived. thread_create must not leave a prompt-less thread behind: it finds the thread it made by the id the call's
// idempotency key derives, on the spot or on a retry under the same key, and admits the prompt exactly once.
const { account, surface, cleanup } = createRemoteThreadFixture()
afterEach(cleanup)

type Created = Extract<ThreadToolResult, { kind: "ok" }> & {
  thread: string
  prompt?: Record<string, unknown>
}

describe("thread_create survives a lost open reply (#14060)", () => {
  test("a same-key create replay reports the original thread as deduplicated", async () => {
    const { run, openSession } = surface(undefined, { openLosesReply: 0 })
    const args = { name: "replay", idempotency_key: "create-replay" }
    const thread = createdThreadId("dur-caller", args.idempotency_key)
    expect(await run("thread_create", args)).toMatchObject({ kind: "ok", thread, deduplicated: false })
    expect(await run("thread_create", args)).toMatchObject({ kind: "ok", thread, deduplicated: true })
    expect(openSession).toHaveBeenCalledTimes(1)
  })

  test("#given the host makes the session but the reply is lost #when thread_create runs with a prompt #then it answers that thread and admits the prompt once", async () => {
    const { run, openSession, enqueuedFor } = surface(undefined, { openLosesReply: 1 })
    const result = (await run("thread_create", {
      name: "lost-reply",
      prompt: "build it",
      idempotency_key: "atomic-1",
    })) as Created
    const id = createdThreadId("dur-caller", "atomic-1")
    expect(result).toMatchObject({ kind: "ok", thread: id })
    expect(result.prompt).toMatchObject({ delivery: { kind: expect.any(String) } })
    expect(openSession).toHaveBeenCalledTimes(1)
    expect(enqueuedFor(id)).toBe(1)
  })

  test("#given the lost reply also fails the call #when it is retried under the same key #then the retry answers the same thread, opens nothing new and admits the prompt once", async () => {
    const { run, openSession, enqueuedFor } = surface(undefined, { openLosesReply: 1, listFailsAfterLostReply: true })
    const args = { name: "lost-twice", prompt: "build it", idempotency_key: "atomic-2" }
    const first = await run("thread_create", args)
    expect(first).toMatchObject({ kind: "error" })
    const id = createdThreadId("dur-caller", "atomic-2")
    expect(enqueuedFor(id)).toBe(0)
    const retry = (await run("thread_create", args)) as Created
    expect(retry).toMatchObject({ kind: "ok", thread: id, deduplicated: true })
    expect(openSession).toHaveBeenCalledTimes(1)
    expect(enqueuedFor(id)).toBe(1)
    const again = (await run("thread_create", args)) as Created
    // #14623 H1: the recovery's answer was recorded, so a third run under the key replays it and runs nothing.
    expect(again).toEqual(retry)
    expect(openSession).toHaveBeenCalledTimes(1)
    expect(enqueuedFor(id)).toBe(1)
  })

  test("#given a host that ignores the derived id and a lost reply #when the create is retried under the same key #then idempotency_uncertain and no second thread", async () => {
    const { run, openSession } = surface(undefined, {
      openLosesReply: 1,
      listFailsAfterLostReply: true,
      ignoresDurableSessionId: true,
    })
    const args = { name: "no-capability", prompt: "build it", idempotency_key: "atomic-3" }
    expect(await run("thread_create", args)).toMatchObject({ kind: "error" })
    expect(await run("thread_create", args)).toMatchObject({ kind: "error", error: { code: "idempotency_uncertain" } })
    expect(openSession).toHaveBeenCalledTimes(1)
  })

  // #15002: a device that can prove it holds nothing under the derived id is opened again; one whose engine cannot say
  // (it predates find_session) may hold a thread nothing here finds, so the retry stays uncertain and opens nothing.
  test("#given a create on another device whose earlier run failed and a device that cannot look the thread up #when it is retried under the same key #then idempotency_uncertain and nothing reaches that device", async () => {
    const a = account({ sessionFiles: "none" })
    const { run, store } = surface(a.remote)
    const args = { device: "studio", name: "remote-retry", idempotency_key: "atomic-4" }
    // The book stores the key as its hash over the scope (#14951), so the row is seeded under that.
    const scope = {
      principal: "session:dur-caller",
      operation: "thread_create",
      idempotency_key: storedKey("session:dur-caller", "thread_create", "atomic-4"),
    }
    const now = Date.now()
    expect(await store.toolReceiptBegin({ ...scope, now, args_hash: hashArgs(args) })).toEqual({
      kind: "accepted",
      expires_at: now + GATEWAY_RECEIPT_RETENTION_MS,
    })
    await store.toolReceiptSettle({
      ...scope,
      now: Date.now(),
      error_note: JSON.stringify({ message: "internal_error" }),
    })
    expect(await run("thread_create", args)).toMatchObject({ kind: "error", error: { code: "idempotency_uncertain" } })
    expect(a.sent.filter((entry) => entry.rpc?.["type"] === "open_session")).toEqual([])
  })

  test("#given the earlier run named the thread it made before failing #when the named create is retried under the same key #then it answers that thread, not name_conflict", async () => {
    const sessions: ThreadHostSession[] = [
      {
        sessionId: "route-local",
        durableSessionId: "dur-local",
        cwd: process.cwd(),
        name: "local peer",
        status: "open",
      },
    ]
    const { run, openSession, enqueuedFor } = surface(undefined, {
      sessions,
      openLosesReply: 1,
      listFailsAfterLostReply: true,
    })
    const args = { name: "named-retry", prompt: "build it", idempotency_key: "atomic-5" }
    expect(await run("thread_create", args)).toMatchObject({ kind: "error" })
    const id = createdThreadId("dur-caller", "atomic-5")
    const made = sessions.findIndex((session) => session.durableSessionId === id)
    expect(made).toBeGreaterThan(-1)
    // The engine names the session after its open (set_session_name), before a later step of the first run failed.
    const existing = sessions[made]
    expect(existing).toBeDefined()
    if (!existing) throw new Error(`created session ${id} missing from sessions`)
    sessions[made] = { ...existing, name: "named-retry" }
    expect(await run("thread_create", args)).toMatchObject({ kind: "ok", thread: id })
    expect(openSession).toHaveBeenCalledTimes(1)
    expect(enqueuedFor(id)).toBe(1)
  })

  test("#given two creates under different keys #when both run #then each derives its own id", () => {
    expect(createdThreadId("dur-caller", "a")).not.toBe(createdThreadId("dur-caller", "b"))
    expect(createdThreadId("dur-caller", "a")).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    )
  })
})
