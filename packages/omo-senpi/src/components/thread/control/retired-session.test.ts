// #15211: a closed session is retired. A later delivery is refused as data instead of resuming it, a second close says it
// is already retired, and only an explicit reopen (thread_create({ thread })) brings it back.
import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createRemoteThreadFixture } from "../thread-remote-fixture"

const { account, surface, cleanup } = createRemoteThreadFixture()
afterEach(cleanup)

const RETIRED = { kind: "error", error: { code: "not_resumable", details: { reason: "retired" } } }

describe("#given a session closed with thread_close #when a later delivery names it #then it is refused and never resumes it (#15211)", () => {
  test("#given a live local session closed on request #when thread_send names its id #then not_resumable reason retired and nothing is queued", async () => {
    const tools = surface(account().remote)
    expect(await tools.run("thread_close", { thread: "dur-local" })).toMatchObject({ kind: "ok", closed: true })
    expect(await tools.run("thread_send", { thread: "dur-local", message: "synthetic" })).toMatchObject(RETIRED)
    expect(await tools.store.list({ target_durable_id: "dur-local" })).toEqual([])
  })

  // The same answer sdk.test.ts asserts for the SDK and `omo thread close`: no surface answers not_live for a file here.
  test("#given a session that is only a file here #when thread_close names it #then it is retired, and a later send is refused", async () => {
    const tools = surface(account().remote, { diskSessions: ["dur-saved"] })
    expect(await tools.run("thread_close", { thread: "dur-saved" })).toEqual({
      kind: "ok",
      thread: "dur-saved",
      closed: true,
      reason: "retired",
      dropped_deliveries: [],
      engine_enforced: false,
    })
    expect(await tools.run("thread_send", { thread: "dur-saved", message: "synthetic" })).toMatchObject(RETIRED)
    expect(await tools.store.list({ target_durable_id: "dur-saved" })).toEqual([])
  })

  test("#given a retired session #when thread_close names it again #then it answers closed, already retired, not not_live", async () => {
    const tools = surface(account().remote, { diskSessions: ["dur-saved"] })
    await tools.run("thread_close", { thread: "dur-saved" })
    expect(await tools.run("thread_close", { thread: "dur-saved" })).toEqual({
      kind: "ok",
      thread: "dur-saved",
      closed: true,
      reason: "already_retired",
      dropped_deliveries: [],
      engine_enforced: false,
    })
  })

  test("#given a retired session #when its caller reopens it with thread_create #then deliveries flow again", async () => {
    const tools = surface(account().remote, { sessionsDirectory: true })
    const dir = join(tools.agentDir, "sessions", "--saved--")
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, "2026-11-27T10-00-00-000Z_dur-saved.jsonl"),
      `${JSON.stringify({ type: "session", version: 3, id: "dur-saved", timestamp: "2026-11-27T10:00:00.000Z", cwd: process.cwd() })}\n`,
    )
    await tools.run("thread_close", { thread: "dur-saved" })
    expect(await tools.run("thread_create", { thread: "dur-saved" })).toMatchObject({ kind: "ok", thread: "dur-saved" })
    expect(await tools.run("thread_send", { thread: "dur-saved", message: "synthetic" })).toMatchObject({ kind: "ok" })
  })
})
