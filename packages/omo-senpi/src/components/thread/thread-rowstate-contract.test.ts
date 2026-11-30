import { afterEach, expect, test } from "bun:test"
import { once } from "node:events"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createConnection, createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fakeHostTransport } from "../../../../senpi-task/src/runners/rpc-host/__fixtures__/fake-host-transport"
import { createThreadComponent } from "./component"
import { createGatewayStore } from "./gateway/store"
import { createLiveThreadSurface } from "./live-surface"
import { createThreadTools } from "./tools"
import { B_ROW, createRemoteThreadFixture } from "./thread-remote-fixture"
import { guardedResume, ResumeStopped, untilStopped } from "./control/resume"
import { createThreadSdk } from "./sdk"

const fixture = createRemoteThreadFixture()
afterEach(fixture.cleanup)

type PermissionParser = (input: Record<string, unknown>, cwd: string) => readonly unknown[]

/** The registered thread tools' permission parsers, with the component's own delivery bookkeeping driving the reply allowance. */
function permissionParsers(agentDir: string) {
  const handlers = new Map<string, ((payload: unknown, ctx?: unknown) => unknown)[]>()
  const parsers = new Map<string, PermissionParser>()
  const unused = async (): Promise<never> => {
    throw new Error("unused host operation")
  }
  const pi = {
    cwd: process.cwd(),
    registerTool: (tool: { name: string; permissionParser?: PermissionParser }) => {
      if (tool.permissionParser) parsers.set(tool.name, tool.permissionParser)
    },
    on: (event: string, handler: (payload: unknown, ctx?: unknown) => unknown) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler])
    },
    registerCommand() {},
    registerFlag() {},
    getFlag: () => undefined,
    sendMessage() {},
    sendUserMessage() {},
  }
  createThreadComponent({
    host: {
      socket: join(agentDir, "rpc.sock"),
      listSessions: async () => [],
      openSession: unused,
      getMessages: unused,
      getState: unused,
      prompt: unused,
      interrupt: unused,
      setSessionName: unused,
      setModel: unused,
      getAvailableModels: unused,
      setThinkingLevel: unused,
      getAvailableThinkingLevels: unused,
    },
    stateDirectory: join(agentDir, "state"),
    agentDir: () => agentDir,
    store: createGatewayStore({ agentDir }),
  }).register(
    pi as never,
    { logger: { info() {}, error() {}, warn() {} }, config: { getFlag: () => undefined } } as never,
  )
  const ctx = { sessionManager: { getSessionId: () => "receiver" } }
  const dispatch = async (event: string, payload: Record<string, unknown> = {}) => {
    for (const handler of handlers.get(event) ?? []) await handler({ type: event, ...payload }, ctx)
  }
  const parser = (name: string): PermissionParser => {
    const found = parsers.get(name)
    if (!found) throw new Error(`${name} declares no permission parser`)
    return found
  }
  return { dispatch, parser }
}

test("a resume asks under its own permission: neither a peer's reply allowance nor a thread_send rule covers it", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "thr-resume-permission-"))
  try {
    const sender = "0195f0c2-1a2b-7c3d-8e4f-a1b2c3d4e5f6"
    const { dispatch, parser } = permissionParsers(agentDir)
    await dispatch("agent_start")
    await dispatch("message_start", {
      message: {
        role: "custom",
        customType: "session_control_delivery",
        details: { delivery_id: "d-1", sender: { kind: "agent", session_id: sender } },
      },
    })
    // The consumed delivery gives its sender a reply allowance, so a send back needs no prompt.
    expect(parser("thread_send")({ thread: sender, message: "answer" }, process.cwd())).toEqual([
      { permission: "thread_send", patterns: [sender], always: [sender], autoApproveAsk: true },
    ])
    // Resuming that sender's interrupted run is a stronger act than a reply: it asks under thread_resume, unapproved.
    expect(parser("thread_create")({ thread: sender, resume: true }, process.cwd())).toEqual([
      { permission: "thread_resume", patterns: ["*"], always: ["*"] },
    ])
  } finally {
    rmSync(agentDir, { recursive: true, force: true })
  }
})

test("human resume output reports the hold release, never delivery, and prints each refusal", async () => {
  const { runThreadCommand } = await import(new URL("../../../../omo-native/bin/lib/thread.js", import.meta.url).href)
  for (const reason of [
    undefined,
    "not_paused",
    "stopped",
    "resume_through_parent",
    "stale",
    "unsupported",
    "guard_support_unproven",
    "identity_mismatch",
    "unrecognized_hold",
    "engine_turn_cap",
  ]) {
    let output = ""
    const capture = {
      write: (s: string) => {
        output += s
      },
    }
    const result = reason
      ? {
          kind: "error",
          error: { code: "not_resumable", message: `not resumed (${reason})`, next_action: "Read current state." },
        }
      : { kind: "ok", thread: "target", resumed: true, turn_started: true, held_deliveries: 3 }
    const exit = await runThreadCommand(["resume", "target"], {
      platform: "linux",
      env: {},
      pluginRoot: "/unused",
      stdout: capture,
      stderr: capture,
      importThreadClient: async () => ({}),
      importSdk: async () => ({
        createThreadSdk: () => ({ resume: async () => result, dispose: async () => {} }),
        processAccountId: () => 1,
      }),
    })
    expect(exit).toBe(reason ? 1 : 0)
    expect(output).toContain(reason ?? "Held peer deliveries before resume: 3")
  }
})

test("remote resume is refused before dispatch even for a live interrupted listing", async () => {
  const b = fixture.account({
    liveState: { paused: true, pause: { pauseSeq: 2, records: [{ kind: "session_hold", key: "interrupted-run" }] } },
  })
  const { run } = fixture.surface(b.remote)
  const answer = await run("thread_create", { thread: B_ROW.durable_id, resume: true })
  // A typed refusal with its recovery, never a silent no-op: the row widens to other devices with #15274.
  expect(answer).toMatchObject({
    kind: "error",
    error: {
      code: "unsupported",
      next_action: expect.any(String),
      details: { thread: B_ROW.durable_id, reason: "guard_support_unproven", device: B_ROW.device },
    },
  })
  expect(b.sent.some((frame) => frame.via === "wake" || frame.rpc?.type === "resume_session")).toBe(false)
})

test("only one guarded resume is sent for an interrupted session; Stop, missing guards and target changes run nothing", async () => {
  const hold = { kind: "session_hold", key: "interrupted-run" }
  const caps = ["session_row_hold", "resume_session"]
  for (const [name, capabilities, selected, records, seq, shouldRun] of [
    ["interrupted", caps, "selected", [hold], 2, true],
    ["unattended reopen", caps, "selected", [hold, { kind: "unattended", key: "unattended" }], 2, true],
    [
      "third hold",
      caps,
      "selected",
      [hold, { kind: "unattended", key: "unattended" }, { kind: "unattended", key: "closing" }],
      3,
      false,
    ],
    ["fenced", caps, "selected", [hold, { kind: "run_fence", key: "private" }], 3, false],
    ["stopped", caps, "selected", [hold, { kind: "session_hold", key: "session_hold:3" }], 3, false],
    ["parent", caps, "selected", [{ kind: "inherited_hold", key: "inherited_hold" }], 2, false],
    ["unknown", caps, "selected", [{ kind: "new-kind", key: "other" }], 2, false],
    ["missing sequence", caps, "selected", [hold], undefined, false],
    ["changed identity", caps, "different", [hold], 2, false],
    ["old engine", ["resume_session"], "selected", [hold], 2, false],
  ] as const) {
    const sent: Readonly<Record<string, unknown>>[] = []
    const result = await guardedResume("selected", { capabilities }, async (command) => {
      sent.push(command)
      return command.type === "get_state"
        ? { sessionId: selected, paused: true, pause: { pauseSeq: seq, records } }
        : { resumed: true, turnStarted: true }
    })
    expect(result.kind, name).toBe(shouldRun ? "ok" : "error")
    expect(
      sent.filter((c) => c.type === "resume_session"),
      name,
    ).toEqual(shouldRun ? [{ type: "resume_session", expectedSeq: 2, unlessStopped: true }] : [])
    if (name === "old engine") expect(sent).toHaveLength(0)
  }
  // A caller's stop (the omo SDK root's signal or deadline) before resume_session is written changes nothing and is
  // thrown for the root to answer; once it is written the resume may have landed, so the answer is uncertain.
  const state = { sessionId: "selected", paused: true, pause: { pauseSeq: 2, records: [hold] } }
  for (const [name, stopAt] of [
    ["before the call", "start"],
    ["during get_state", "get_state"],
    ["during resume_session", "resume_session"],
  ] as const) {
    const stop = new AbortController()
    if (stopAt === "start") stop.abort()
    const sent: string[] = []
    const answer = guardedResume("selected", { capabilities: caps }, (command) =>
      untilStopped(stop.signal, async () => {
        sent.push(String(command.type))
        if (command.type !== stopAt) return command.type === "get_state" ? state : { resumed: true, turnStarted: true }
        stop.abort()
        return await new Promise<never>(() => {})
      }),
    )
    if (stopAt === "resume_session") {
      expect(await answer, name).toMatchObject({
        kind: "error",
        error: { code: "idempotency_uncertain", details: { reason: "stopped_after_request" } },
      })
      expect(sent, name).toEqual(["get_state", "resume_session"])
    } else {
      const stopped = await answer.then(
        () => undefined,
        (error: unknown) => error,
      )
      expect(stopped, name).toBeInstanceOf(ResumeStopped)
      expect(sent.includes("resume_session"), name).toBe(false)
    }
  }
  const raced = await guardedResume("selected", { capabilities: caps }, async (command) =>
    command.type === "get_state"
      ? { sessionId: "selected", paused: true, pause: { pauseSeq: 2, records: [hold] } }
      : { resumed: false, reason: "stopped", turnStarted: false, pauseSeq: 3 },
  )
  expect(raced).toMatchObject({
    kind: "error",
    error: { details: { reason: "stopped" }, next_action: expect.stringContaining("person") },
  })
})

test("one host missing the listing deadline cannot turn its claimed session inactive; once its socket is gone, it lists inactive (dead), never unknown", async () => {
  const dir = mkdtempSync(join(tmpdir(), "row-"))
  const fast = join(dir, "rpc.sock")
  const slow = join(dir, "i-0123456789abcdef.sock")
  const file = join(dir, "slow.jsonl")
  const transport = fakeHostTransport(fast)
  let wakes = 0
  const resumes: { expectedSeq: number; unlessStopped: boolean }[] = []
  let stopped = false
  const slowTransport = fakeHostTransport(slow)
  const store = createGatewayStore({ agentDir: dir })
  const serverFor = (endpoint: typeof transport, id: string) =>
    createServer((socket) =>
      endpoint.authenticate(socket, () => {
        socket.setEncoding("utf8")
        let pending = ""
        socket.on("data", (chunk) => {
          pending += chunk
          for (let end: number; (end = pending.indexOf("\n")) >= 0;) {
            const frame = JSON.parse(pending.slice(0, end))
            if (frame.type === "wake") wakes++
            if (frame.type === "resume_session")
              resumes.push({ expectedSeq: frame.expectedSeq, unlessStopped: frame.unlessStopped })
            pending = pending.slice(end + 1)
            const data =
              frame.type === "list_sessions"
                ? { sessions: [{ sessionId: "rpc-1", durableSessionId: id, cwd: process.cwd(), activity: "running" }] }
                : frame.type === "get_state"
                  ? {
                      sessionId: id,
                      paused: true,
                      pause: {
                        pauseSeq: 2,
                        records: [{ kind: "session_hold", key: stopped ? "session_hold:2" : "interrupted-run" }],
                      },
                    }
                  : frame.type === "resume_session"
                    ? { resumed: true, turnStarted: true }
                    : { capabilities: ["session_row_hold", "resume_session", "attach_session"] }
            socket.write(
              `${JSON.stringify({ id: frame.id, type: "response", command: frame.type, success: true, data })}\n`,
            )
          }
        })
      }),
    )
  const server = serverFor(transport, "fast")
  const recovering = serverFor(slowTransport, "slow")
  try {
    writeFileSync(
      file,
      JSON.stringify({ type: "session", id: "slow", cwd: process.cwd(), timestamp: new Date(0).toISOString() }) + "\n",
    )
    const listening = once(server, "listening")
    server.listen(transport.listenAddress)
    await listening
    const ready = once(recovering, "listening")
    recovering.listen(slowTransport.listenAddress)
    await ready
    let now = 1000
    let expired = 0
    let fault = true
    let slowSocket = true
    const host = createLiveThreadSurface(undefined, {
      env: { HOME: dir, SENPI_RPC_SOCKET: fast },
      exists: (path) => path === fast || (path === slow && slowSocket),
      registry: async () => [],
      statusAll: async () => [
        { socket: fast, reachable: true, session_paths: [] },
        { socket: slow, reachable: true, session_paths: [file] },
      ],
      now: () => now,
      connect: (path) => {
        if (path === transport.listenAddress || !fault) return createConnection(path)
        now += 10_001
        expired++
        throw new Error("thread RPC request timed out")
      },
    })
    const tools = createThreadTools({
      host,
      loadResume: async () => (await import("./control/resume")).resumeAddress,
      store,
      stateDirectory: dir,
      callerSessionId: () => "caller",
      callerWorkspaceRoot: () => process.cwd(),
    })
    const list = tools.find((tool) => tool.name === "thread_list")
    if (!list) throw new Error("thread_list missing")
    const result = (await list.execute("list", { all_scope: true }, undefined, undefined, undefined as never)).details
      .result
    expect(expired).toBe(1)
    expect(result.kind).toBe("ok")
    expect(result).toHaveProperty("host_counts", { answered: 1, unanswered: 1 })
    if (!("threads" in result)) throw new Error("no rows")
    const rows: readonly { thread: string; state?: string }[] = result.threads
    expect(rows.find((row) => row.thread === "fast")?.state).toBe("running")
    const row = rows.find((row) => row.thread === "slow")
    // #15376 L1: the host that did not answer is named by an opaque id (16 hex of sha256), never by its socket path.
    expect(row).toMatchObject({
      liveness: { kind: "unknown", host: expect.stringMatching(/^[0-9a-f]{16}$/), reason: "host_not_answering" },
    })
    if (row?.state === "inactive") {
      expect(row).toMatchObject({ status: "resumable", state: "inactive", error_note: "live_unresponsive" })
    }
    expect(row).toMatchObject({ state: "unknown" })
    // A send to the thread a non-answering host claims is refused before anything is stored or woken (contract row 29).
    const send = tools.find((tool) => tool.name === "thread_send")
    if (!send) throw new Error("thread_send missing")
    const args = { thread: "slow", message: "once", idempotency_key: "same-key-after-timeout", all_scope: true }
    const before = await store.backlogs(["slow"])
    const refusal = (await send.execute("send", args, undefined, undefined, undefined as never)).details.result
    expect(refusal).toMatchObject({
      kind: "error",
      error: { code: "host_unavailable", details: { retry: true, reason: "host_not_answering" } },
    })
    expect(await store.backlogs(["slow"])).toEqual(before)
    expect(wakes).toBe(0)
    fault = false
    const cleared = (await list.execute("after", { all_scope: true }, undefined, undefined, undefined as never)).details
      .result
    expect(cleared).toHaveProperty("host_counts", { answered: 2, unanswered: 0 })
    if (!("threads" in cleared)) throw new Error("no rows after recovery")
    expect(cleared.threads.find((item: { thread: string }) => item.thread === "slow")).toMatchObject({
      state: "running",
      liveness: { kind: "running", activity: "running" },
    })
    // The same idempotency key retried once the host answers is a first delivery, not a replay of a stored one.
    const retried = (await send.execute("retry", args, undefined, undefined, undefined as never)).details.result
    expect(retried).toMatchObject({ kind: "ok", deduplicated: false })
    expect(wakes).toBe(1)
    const create = tools.find((tool) => tool.name === "thread_create")
    if (!create) throw new Error("thread_create missing")
    // The SDK's dispose() disposes the store it is given, so it gets its own over the same agent dir, not the tools' store.
    const sdkStore = createGatewayStore({ agentDir: dir })
    const sdk = createThreadSdk({ agentDir: dir, cwd: process.cwd(), uid: 1, user: "test", host, store: sdkStore })
    const argsResume = { thread: "slow", resume: true as const }
    const calls = [
      async () =>
        (await create.execute(`resume-${stopped}`, argsResume, undefined, undefined, undefined as never)).details
          .result,
      () => sdk.create(argsResume),
      () => sdk.resume({ thread: "slow" }),
      async () => {
        const { runThreadCommand } = await import(
          new URL("../../../../omo-native/bin/lib/thread.js", import.meta.url).href
        )
        let out = ""
        await runThreadCommand(["resume", "slow", "--json"], {
          platform: "linux",
          cwd: process.cwd(),
          agentDir: dir,
          pluginRoot: dir,
          env: {},
          stdout: {
            write: (s: string) => {
              out += s
            },
          },
          stderr: { write: () => {} },
          importThreadClient: async () => ({}),
          importSdk: async () => ({
            createThreadSdk: () => ({ ...sdk, dispose: async () => {} }),
            processAccountId: () => 1,
          }),
        })
        return JSON.parse(out)
      },
    ]
    try {
      for (stopped of [false, true]) {
        const answers = []
        for (const call of calls) answers.push(await call())
        for (const answer of answers) expect(answer).toEqual(answers[0])
        expect(answers[0]).toMatchObject(
          stopped
            ? { kind: "error", error: { details: { reason: "stopped" } } }
            : { kind: "ok", resumed: true, turn_started: true },
        )
      }
      expect(resumes).toEqual(calls.map(() => ({ expectedSeq: 2, unlessStopped: true })))
    } finally {
      await sdk.dispose()
    }
    // The slow host exits: a host that is gone holds nothing (row 29), so the session it still claims lists inactive,
    // never unknown as a host that did not answer. First as Windows sees it, where a pipe is no file: the socket still
    // "exists" and only the refused dial says the host is gone.
    await new Promise<void>((resolve) => recovering.close(() => resolve()))
    const refused = (await list.execute("refused", { all_scope: true }, undefined, undefined, undefined as never))
      .details.result
    if (!("threads" in refused)) throw new Error("no rows after the slow host stopped answering its dials")
    expect(refused).toHaveProperty("host_counts", { answered: 1, unanswered: 0 })
    expect(refused).not.toHaveProperty("listing")
    expect(refused.threads.find((item: { thread: string }) => item.thread === "slow")).toMatchObject({
      state: "inactive",
      liveness: { kind: "not_running" },
      error_note: `host_unavailable:${slow}`,
    })
    // Then as POSIX sees it: its socket file goes with it.
    slowSocket = false
    const gone = (await list.execute("gone", { all_scope: true }, undefined, undefined, undefined as never)).details
      .result
    if (!("threads" in gone)) throw new Error("no rows after the slow host exited")
    // Holding nothing, the gone host is neither an answer nor a missing one, and the listing is complete (#14308).
    expect(gone).toHaveProperty("host_counts", { answered: 1, unanswered: 0 })
    expect(gone).not.toHaveProperty("listing")
    expect(gone.threads.find((item: { thread: string }) => item.thread === "slow")).toMatchObject({
      state: "inactive",
      liveness: { kind: "not_running" },
      error_note: `host_unavailable:${slow}`,
    })
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await new Promise<void>((resolve) => recovering.close(() => resolve()))
    await store.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})
