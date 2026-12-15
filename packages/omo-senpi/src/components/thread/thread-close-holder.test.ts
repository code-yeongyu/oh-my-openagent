import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { B_RETIRED_AT, createRemoteThreadFixture } from "./thread-remote-fixture"

const { account, surface, cleanup } = createRemoteThreadFixture()
afterEach(cleanup)

type Sent = { readonly via: string; readonly device?: string; readonly rpc?: Readonly<Record<string, unknown>> }
const typed = (sent: readonly Sent[], type: string) => sent.filter((entry) => entry.rpc?.["type"] === type)

// omo#15268: a close made here of a thread another device holds must retire it on that device, where its engine and its
// deliveries live; a mark kept only here leaves it resumable there.
describe("thread_close of a thread another device holds retires it on the holder (omo#15268)", () => {
  test("#given b holds a thread nothing runs #when thread_close names it here #then b's engine retires it, the close answers retired for b, and nothing opens it", async () => {
    const a = account({ rowState: "ended", live: [] })
    const { run } = surface(a.remote, { sessionsDirectory: true })

    const closed = await run("thread_close", { thread: "dur-on-b" })

    expect(closed).toMatchObject({ kind: "ok", thread: "dur-on-b", device: "b", closed: true, reason: "retired" })
    expect(closed).not.toHaveProperty("engine_retired")
    expect(typed(a.sent, "retire_session")).toEqual([
      { via: "endpoint", device: "b", rpc: { type: "retire_session", durableSessionId: "dur-on-b" } },
    ])
    expect(typed(a.sent, "open_session")).toEqual([])
    expect(await run("thread_close", { thread: "dur-on-b" })).toMatchObject({
      closed: false,
      reason: "already_retired",
    })
  })

  test("#given b's engine cannot retire a session by id #when thread_close names b's thread nothing runs #then it is retired here only and the answer says b's engine does not enforce it", async () => {
    const a = account({ rowState: "ended", live: [], retireSession: "unsupported" })
    const { run } = surface(a.remote, { sessionsDirectory: true })

    expect(await run("thread_close", { thread: "dur-on-b" })).toMatchObject({
      kind: "ok",
      device: "b",
      closed: true,
      reason: "retired",
      engine_retired: false,
    })
  })

  test("#given b does not answer the retirement #when thread_close names b's thread nothing runs #then the close fails typed and nothing is retired here", async () => {
    const a = account({ rowState: "ended", live: [], retireSession: "uncertain" })
    const { run } = surface(a.remote, { sessionsDirectory: true })

    expect(await run("thread_close", { thread: "dur-on-b" })).toMatchObject({ kind: "error" })
    expect(typed(a.sent, "retire_session")).toHaveLength(1)
    expect(await run("thread_close", { thread: "dur-on-b" })).toMatchObject({ kind: "error" })
    expect(typed(a.sent, "retire_session")).toHaveLength(2)
  })

  test("#given b's listing reads its thread ended while b's engine runs it #when thread_close names it #then the close falls through to the live close there and retires it after", async () => {
    const a = account({ rowState: "ended" })
    const { run } = surface(a.remote, { sessionsDirectory: true })

    expect(await run("thread_close", { thread: "dur-on-b" })).toMatchObject({
      kind: "ok",
      device: "b",
      closed: true,
      reason: "closed",
    })
    const types = a.sent
      .map((entry) => entry.rpc?.["type"])
      .filter((type) => type === "retire_session" || type === "unload_session")
    expect(types).toEqual(["retire_session", "unload_session", "retire_session"])
  })

  test("#given b's thread is live #when thread_close closes it #then b's engine also retires it once it is closed", async () => {
    const a = account()
    const { run } = surface(a.remote, { sessionsDirectory: true })

    expect(await run("thread_close", { thread: "dur-on-b" })).toMatchObject({ kind: "ok", device: "b", closed: true })
    const types = a.sent.map((entry) => entry.rpc?.["type"])
    expect(types.indexOf("retire_session")).toBeGreaterThan(types.indexOf("unload_session"))
  })
})

// A third device never saw the close: b's engine is the record it reads, through find_session.
describe("a thread b's engine retired takes no send and no read from a device that did not close it (omo#15268)", () => {
  test.each(["thread_send", "thread_read"] as const)(
    "#given b's engine retired its thread #when %s names it from a device that never closed it #then it answers target_retired for b and nothing opens or wakes it",
    async (tool) => {
      const a = account({ rowState: "ended", live: [], retiredOnB: ["dur-on-b"] })
      const { run } = surface(a.remote, { sessionsDirectory: true })

      const answer = await run(tool, {
        thread: "dur-on-b",
        ...(tool === "thread_send" ? { message: "still there?" } : {}),
      })

      expect(answer).toMatchObject({
        kind: "error",
        error: {
          code: "target_retired",
          details: { thread: "dur-on-b", device: "b", retired_at: B_RETIRED_AT },
        },
      })
      expect(typed(a.sent, "open_session")).toEqual([])
      expect(a.sent.filter((entry) => entry.via === "wake")).toEqual([])
    },
  )
})

// Measured on two devices: A's listing still read b's thread live after b parked it, and b's host refused the send
// `unknown_session`; the send must ask b's engine, which reports the retirement.
describe("a send to b's thread whose listing lags b's retirement (omo#15268)", () => {
  test("#given b's row still reads live while b's engine retired the session #when thread_send names it #then b's host refuses unknown_session, b's engine is asked, and the send answers target_retired", async () => {
    const a = account({ live: [], retiredOnB: ["dur-on-b"] })
    const { run } = surface(a.remote, { sessionsDirectory: true })

    expect(await run("thread_send", { thread: "dur-on-b", message: "still there?" })).toMatchObject({
      kind: "error",
      error: { code: "target_retired", details: { thread: "dur-on-b", device: "b", retired_at: B_RETIRED_AT } },
    })
    expect(typed(a.sent, "open_session")).toEqual([])
  })
})

// The holder's half: a retirement another device asked for lives only in this device's engine store.
describe("a session this device's engine retired at another device's request takes no send here (omo#15268)", () => {
  test("#given this device's engine store retired a session #when thread_send names it here #then it is refused target_retired and nothing is queued; an explicit reopen asks the engine to lift it", async () => {
    const a = account()
    const { run, agentDir, enqueuedFor, openSession } = surface(a.remote, {
      diskSessions: ["dur-saved"],
      sessionsDirectory: true,
    })
    mkdirSync(join(agentDir, "retired-sessions"), { recursive: true })
    writeFileSync(
      join(agentDir, "retired-sessions", "dur-saved.json"),
      JSON.stringify({ version: 1, retiredAt: B_RETIRED_AT, reason: "requested" }),
    )

    expect(await run("thread_send", { thread: "dur-saved", message: "report" })).toMatchObject({
      kind: "error",
      error: { code: "target_retired", details: { thread: "dur-saved", retired_at: B_RETIRED_AT } },
    })
    expect(enqueuedFor("dur-saved")).toBe(0)

    await run("thread_create", { thread: "dur-saved" })
    expect(openSession.mock.calls.map(([request]) => request.reopenRetired)).toEqual([true])
  })
})

// #15211's engine half on the device that holds the thread: omo's mark alone leaves the engine free to restore it.
describe("thread_close of a thread on this device also retires it in this device's engine (omo#15268)", () => {
  test("#given a thread here nothing runs #when thread_close names it twice #then this device's engine is asked each time, and the answers are retired then already_retired", async () => {
    const a = account()
    const { run, engineRetired } = surface(a.remote, { diskSessions: ["dur-saved"], sessionsDirectory: true })

    const first = await run("thread_close", { thread: "dur-saved" })
    expect(first).toMatchObject({ kind: "ok", thread: "dur-saved", closed: true, reason: "retired" })
    expect(first).not.toHaveProperty("engine_retired")
    expect(await run("thread_close", { thread: "dur-saved" })).toMatchObject({
      closed: false,
      reason: "already_retired",
    })
    expect(engineRetired).toEqual(["dur-saved", "dur-saved"])
  })

  test("#given a live thread here #when thread_close closes it #then this device's engine retires it after the close", async () => {
    const a = account()
    const { run, engineRetired, closed } = surface(a.remote, { sessionsDirectory: true })

    expect(await run("thread_close", { thread: "dur-local" })).toMatchObject({ kind: "ok", closed: true })
    expect(closed.length).toBeGreaterThan(0)
    expect(engineRetired).toEqual(["dur-local"])
  })

  test.each(["unenforced", "throws"] as const)(
    "#given this device's engine %s on retire_session #when thread_close names a thread here nothing runs #then it is retired for omo and the answer says the engine did not record it",
    async (engineRetire) => {
      const a = account()
      const { run } = surface(a.remote, { diskSessions: ["dur-saved"], sessionsDirectory: true, engineRetire })

      expect(await run("thread_close", { thread: "dur-saved" })).toMatchObject({
        kind: "ok",
        closed: true,
        reason: "retired",
        engine_retired: false,
      })
    },
  )
})

test("#given a retired local seat still listed by its host #when listing and reading #then it is hidden and refused like send (#16630)", async () => {
  const { run, agentDir } = surface(account().remote, { sessionsDirectory: true })
  mkdirSync(join(agentDir, "retired-sessions"), { recursive: true })
  writeFileSync(
    join(agentDir, "retired-sessions", "dur-local.json"),
    JSON.stringify({ version: 1, retiredAt: B_RETIRED_AT, reason: "requested" }),
  )
  const refused = { kind: "error", error: { code: "target_retired", details: { thread: "dur-local" } } }
  expect(await run("thread_send", { thread: "dur-local", message: "report" })).toMatchObject(refused)
  expect(await run("thread_read", { thread: "dur-local", limit: 1 })).toMatchObject(refused)
  const listed = await run("thread_list", { all_scope: true })
  expect(listed).toMatchObject({ kind: "ok" })
  expect(listed).not.toMatchObject({
    threads: expect.arrayContaining([expect.objectContaining({ thread: "dur-local" })]),
  })
})
