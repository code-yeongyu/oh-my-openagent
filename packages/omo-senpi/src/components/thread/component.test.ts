import { describe, expect, jest, test } from "bun:test"
import { Database } from "bun:sqlite"
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import { createThreadComponent } from "./component"
import { createGatewayEngine, resolveFromEntries, type GatewayAddressEntry } from "./gateway/engine"
import { gatewayDatabasePath, gatewayInboxDirectory, gatewayRootDirectory } from "./gateway/paths"
import { createGatewayStore, type GatewayStore } from "./gateway/store"
import { resumeProcess, suspendProcess } from "./gateway/testing/job-control"
import { createRemoteThreadFixture } from "./thread-remote-fixture"
import type { ThreadHost } from "./tools"
import { awaitWithinTestBudget, remainingTestTime, useTestTimeout } from "../../../../../test-support/test-deadline"
import { startFakeOwner } from "../../../../device-service-core/test/local-api/conformance/fake-owner.ts"
import { defaultWorld, PEER } from "../../../../device-service-core/test/local-api/conformance/world.ts"

function host(): ThreadHost {
  return {
    socket: "/tmp/thread-test.sock",
    listSessions: async () => [],
    openSession: async () => ({ sessionId: "s", cwd: process.cwd() }),
    getMessages: async () => [],
    getState: async () => ({}),
    prompt: async () => ({}),
    interrupt: async () => ({}),
    setSessionName: async () => {},
    setModel: async (_sessionId, provider, modelId) => ({ provider, id: modelId }),
    getAvailableModels: async () => [],
    setThinkingLevel: async () => {},
    getAvailableThinkingLevels: async () => [],
  }
}
function context(warnings: string[]) {
  return {
    logger: {
      info() {},
      error() {},
      warn(message: string) {
        warnings.push(message)
      },
    },
    config: { getFlag: () => undefined },
  }
}
function api() {
  const tools: Record<string, unknown>[] = []
  return {
    tools,
    pi: {
      cwd: process.cwd(),
      rpc: { emit() {}, handle() {} },
      registerTool(tool: Record<string, unknown>) {
        tools.push(tool)
      },
      on() {},
      registerCommand() {},
      registerFlag() {},
      getFlag() {
        return undefined
      },
      sendMessage() {},
      sendUserMessage() {},
    },
  }
}

type Handler = (payload: unknown, ctx?: unknown) => unknown
type CapturedTool = {
  readonly name: string
  readonly execute: (id: string, args: unknown, signal: unknown, onUpdate: unknown, ctx: unknown) => Promise<unknown>
}
function eventApi(session?: Record<string, unknown>) {
  const handlers = new Map<string, Handler[]>()
  const tools: CapturedTool[] = []
  const pi = {
    cwd: process.cwd(),
    registerTool(tool: CapturedTool) {
      tools.push(tool)
    },
    on(event: string, handler: Handler) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler])
    },
    registerCommand() {},
    registerFlag() {},
    getFlag() {
      return undefined
    },
    sendMessage() {},
    sendUserMessage() {},
    ...(session === undefined ? {} : { session }),
  }
  const dispatch = async (event: string, ctx?: unknown, payload: Record<string, unknown> = {}) => {
    for (const handler of handlers.get(event) ?? []) await handler({ type: event, ...payload }, ctx)
  }
  const tool = (name: string) => {
    const found = tools.find((entry) => entry.name === name)
    if (found === undefined) throw new Error(`tool ${name} is not registered`)
    return found
  }
  return { pi, handlers, dispatch, tool }
}

function sessionCtx(durableId: string) {
  return { sessionManager: { getSessionId: () => durableId } }
}

async function within<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`waited ${ms} ms for ${what}`)), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function settleRun(f: ReturnType<typeof eventApi>, durableId: string): Promise<void> {
  await f.dispatch("agent_end", sessionCtx(durableId), { messages: [{ role: "assistant", stopReason: "stop" }] })
  await f.dispatch("agent_settled", sessionCtx(durableId))
}

describe("thread component control endpoint registration", () => {
  test("#given an engine without pi.session #when the component registers #then no control endpoint is registered and only the run, message, admission (sub-session notices), startup, shutdown and monitor-target (tool_call) hooks exist", () => {
    const f = eventApi()
    createThreadComponent({
      host: host(),
      stateDirectory: "/tmp/thread-test-state",
      agentDir: () => "/tmp/thread-test-agent",
    }).register(f.pi as never, context([]) as never)
    expect([...f.handlers.keys()].sort()).toEqual([
      "agent_end",
      "agent_settled",
      "agent_start",
      "external_message_admitted",
      "message_end",
      "message_start",
      "session_shutdown",
      "session_start",
      "tool_call",
    ])
  })

  test("#given a host that can defer startup work #when the component registers #then a prompt and a turn can wait for the extension session tools", () => {
    const f = eventApi()
    createThreadComponent({
      host: host(),
      stateDirectory: "/tmp/thread-test-state",
      agentDir: () => "/tmp/thread-test-agent",
    }).register(f.pi as never, { ...context([]), deferStartupWork() {} } as never)
    expect([...f.handlers.keys()]).toEqual(expect.arrayContaining(["input", "before_agent_start"]))
  })

  test("#given an engine with pi.session #when session_start fires #then the header is persisted before the endpoint registers on this session's inbox, and shutdown disposes it", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "thr-component-"))
    try {
      const calls: string[] = []
      const socket = join(agentDir, "t-0123456789abcdef.sock")
      writeFileSync(socket + ".secret", Buffer.alloc(32, 7))
      let onReady!: () => void
      const ready = new Promise<void>((resolve) => {
        onReady = resolve
      })
      let registered: { inboxDir: string } | undefined
      let disposed!: () => void
      const disposal = new Promise<void>((resolve) => {
        disposed = resolve
      })
      const session = {
        persistHeaderNow: async () => {
          calls.push("persistHeaderNow")
        },
        registerControlEndpoint: async (options: { inboxDir: string; drain: (event: unknown) => Promise<unknown> }) => {
          calls.push("registerControlEndpoint")
          registered = options
          // The initial drain waits for this incarnation to be recorded.
          void options.drain({ reason: "inbox" }).then(onReady)
          return {
            status: "registered",
            socket,
            dispose: async () => {
              calls.push("dispose")
              disposed()
            },
          }
        },
        admissionGate: () => ({ can_admit: true, editor_revision: 0, turn_epoch: 0 }),
        admitExternalMessage: () => ({ kind: "started", turn_epoch: 1 }),
        listAdmittedDeliveries: () => ({ pending: [], emitted: [] }),
      }
      const f = eventApi(session)
      createThreadComponent({
        host: host(),
        stateDirectory: join(agentDir, "state"),
        agentDir: () => agentDir,
      }).register(f.pi as never, context([]) as never)
      const ctx = {
        sessionManager: { getSessionId: () => "dur-1", getSessionFile: () => join(agentDir, "dur-1.jsonl") },
        isIdle: () => true,
      }
      await f.dispatch("session_start", ctx)
      await within(ready, remainingTestTime(), "the initial control drain")
      await f.dispatch("before_agent_start", ctx, { preview: true })
      expect(existsSync(socket + ".turn")).toBe(false)
      await f.dispatch("before_agent_start", ctx)
      expect(existsSync(socket + ".turn")).toBe(true)
      await f.dispatch("agent_start", ctx)
      await settleRun(f, "dur-1")
      expect(existsSync(socket + ".turn")).toBe(false)
      await f.dispatch("session_shutdown", ctx)
      await disposal
      expect(calls).toEqual(["persistHeaderNow", "registerControlEndpoint", "dispose"])
      expect(registered?.inboxDir).toBe(gatewayInboxDirectory(agentDir, "dur-1"))
    } finally {
      rmSync(agentDir, { recursive: true, force: true })
    }
  })
})

describe("K8: a run woken from another device continues that chain's hop on its next send", () => {
  const remoteFixture = createRemoteThreadFixture()

  // Decision 0027 section 6 (#13042): the consumed delivery's hop carries into a turn the engine starts on its own; a person's message starts a new chain.
  test("#given the run consumed a delivery the engine stamped as arriving from another device at chain_count 2 #when it sends to b, again in a turn the engine starts after the settle, and again after a person's message #then the records are hop 3, hop 3, hop 1", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "thr-component-chain-"))
    const store = createGatewayStore({ agentDir })
    const account = remoteFixture.account()
    try {
      const f = eventApi()
      createThreadComponent({
        host: host(),
        stateDirectory: join(agentDir, "state"),
        agentDir: () => agentDir,
        store,
        remote: account.remote,
      }).register(f.pi as never, context([]) as never)
      const ctx = sessionCtx("dur-1")
      await f.dispatch("agent_start", ctx)
      await f.dispatch("message_start", ctx, {
        message: {
          role: "custom",
          customType: "session_control_delivery",
          details: {
            delivery_id: "d-from-b",
            source: "session_control",
            deliverAs: "followUp",
            remote_origin: { deviceId: "b" },
            chain_count: 2,
          },
        },
      })
      const first = (await f
        .tool("thread_send")
        .execute("call-1", { thread: "dur-on-b", message: "continue" }, undefined, undefined, ctx)) as {
        details: { result: unknown }
      }
      expect(first.details.result).toMatchObject({ kind: "ok", device: "b" })
      await settleRun(f, "dur-1")
      await f.dispatch("agent_start", ctx)
      await f.dispatch("message_start", ctx, {
        message: { role: "custom", customType: "senpi.todo-owed", content: "open todos remain" },
      })
      const next = (await f
        .tool("thread_send")
        .execute("call-2", { thread: "dur-on-b", message: "still on it" }, undefined, undefined, ctx)) as {
        details: { result: unknown }
      }
      expect(next.details.result).toMatchObject({ kind: "ok", device: "b" })
      await settleRun(f, "dur-1")
      await f.dispatch("agent_start", ctx)
      await f.dispatch("message_start", ctx, { message: { role: "user", content: "a person typed" } })
      const fresh = (await f
        .tool("thread_send")
        .execute("call-3", { thread: "dur-on-b", message: "fresh" }, undefined, undefined, ctx)) as {
        details: { result: unknown }
      }
      expect(fresh.details.result).toMatchObject({ kind: "ok", device: "b" })
      expect(account.hops).toEqual([3, 3, 1])
      // Each default-mode send reads b's state once before its record (gateway/decision.ts); the records carry the hops.
      expect(account.sent.map((entry) => [entry.rpc?.["type"], entry.rpc?.["chainCount"]])).toEqual([
        ["get_state", undefined],
        ["admit_external_message", 3],
        ["get_state", undefined],
        ["admit_external_message", 3],
        ["get_state", undefined],
        ["admit_external_message", 1],
      ])
    } finally {
      await store.dispose()
      await remoteFixture.cleanup()
      rmSync(agentDir, { recursive: true, force: true })
    }
  })
})

describe("thread component steer into a session waiting on a question", () => {
  test("#given a running session blocked on an ask_user question that waits for its answer #when a steer for its turn arrives #then it is refused not_steerable and never reaches the runtime; a question that does not wait blocks nothing, and once the blocking question ends the next steer is steered; a compaction that was stopped holds nothing back either", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "thr-component-question-"))
    const store = createGatewayStore({ agentDir })
    const socket = "/tmp/t-0123456789abcdef.sock"
    let drain: ((event: unknown) => Promise<unknown>) | undefined
    let endpointRegistered!: () => void
    const endpointReady = new Promise<void>((resolve) => {
      endpointRegistered = resolve
    })
    const admitted: string[] = []
    const session = {
      persistHeaderNow: async () => undefined,
      registerControlEndpoint: async (options: { drain: (event: unknown) => Promise<unknown> }) => {
        drain = options.drain
        endpointRegistered()
        return { status: "registered", socket, dispose: async () => undefined }
      },
      admissionGate: () => ({ can_admit: true, editor_revision: 0, turn_epoch: 3 }),
      admitExternalMessage: (input: { readonly delivery_id: string }) => {
        admitted.push(input.delivery_id)
        return { kind: "steered", turn_epoch: 3 }
      },
      listAdmittedDeliveries: () => ({ pending: [...admitted], emitted: [] }),
    }
    const f = eventApi(session)
    // A session in a run: senpi reports it busy for the whole run, a blocking question included.
    const ctx = {
      sessionManager: { getSessionId: () => "dur-1", getSessionFile: () => join(agentDir, "dur-1.jsonl") },
      isIdle: () => false,
    }
    try {
      createThreadComponent({
        host: host(),
        stateDirectory: join(agentDir, "state"),
        agentDir: () => agentDir,
        store,
      }).register(f.pi as never, context([]) as never)
      await f.dispatch("session_start", ctx)
      await within(endpointReady, remainingTestTime(), "the control endpoint to register")
      const target: GatewayAddressEntry = {
        thread_id: "dur-1",
        name: "lane",
        status: "live",
        cwd: agentDir,
        created_at: new Date(0).toISOString(),
        updated_at: new Date(0).toISOString(),
        endpoint: { kind: "tui", socket, routing_id: null, durable_session_id: "dur-1" },
        liveness: "routable",
      }
      const engine = createGatewayEngine({
        store,
        endpoints: {
          wake: async (_endpoint, ids) => {
            if (drain === undefined) throw new Error("the component registered no drain")
            return (await drain({
              type: "session_control_wake",
              reason: "command",
              reasons: ["command"],
              delivery_ids: ids,
            })) as never
          },
        },
        resolve: resolveFromEntries(
          () => [target],
          () => agentDir,
        ),
      })
      const steer = async (text: string) => {
        const sent = await engine.deliver({
          sender: { kind: "session", durable_id: "dur-peer" },
          target: "dur-1",
          text,
          mode: "steer",
          expected_turn_id: 3,
        })
        const id = sent.kind === "ok" ? sent.delivery_id : sent.error.details?.delivery_id
        if (typeof id !== "string") throw new Error(`the steer was not written: ${JSON.stringify(sent)}`)
        const row = (await store.deliveryView(id))?.row
        return {
          sender: sent.kind === "ok" ? sent.delivery.kind : sent.error.code,
          state: row?.state,
          reason: row?.reason ?? null,
          reached: admitted.includes(id),
        }
      }
      // senpi's ask_user tool (`ask_user_question`, or `request_user_input` for the codex family): a
      // question that waits for its answer holds the tool call open until the user answers.
      const ask = (toolCallId: string, toolName: string, args: Record<string, unknown>) =>
        f.dispatch("tool_execution_start", ctx, { toolCallId, toolName, args })
      const settle = (toolCallId: string, toolName: string) =>
        f.dispatch("tool_execution_end", ctx, { toolCallId, toolName, result: { content: [] }, isError: false })
      await f.dispatch("agent_start", ctx)

      await ask("ask-1", "ask_user_question", { questions: [], waitForAnswer: true })
      expect(await steer("while the question waits")).toEqual({
        sender: "not_steerable",
        state: "refused",
        reason: "not_steerable",
        reached: false,
      })
      await settle("ask-1", "ask_user_question")

      await ask("ask-2", "request_user_input", { questions: [], wait_for_answer: true })
      expect(await steer("while the codex-family question waits")).toEqual({
        sender: "not_steerable",
        state: "refused",
        reason: "not_steerable",
        reached: false,
      })
      await settle("ask-2", "request_user_input")

      await ask("ask-3", "ask_user_question", { questions: [], waitForAnswer: false })
      expect(await steer("beside a question that does not wait")).toEqual({
        sender: "steer",
        state: "admitted",
        reason: null,
        reached: true,
      })
      await settle("ask-3", "ask_user_question")

      expect(await steer("after the questions ended")).toEqual({
        sender: "steer",
        state: "admitted",
        reason: null,
        reached: true,
      })

      // A compaction that was stopped or failed ends with session_compact_failed alone.
      await f.dispatch("session_before_compact", ctx)
      const during = await steer("while the session compacts")
      expect(during.reached).toBe(false)
      await f.dispatch("session_compact_failed", ctx, { aborted: true })
      expect(await steer("after the compaction was stopped")).toEqual({
        sender: "steer",
        state: "admitted",
        reason: null,
        reached: true,
      })
    } finally {
      await f.dispatch("session_shutdown", ctx)
      await store.dispose()
      rmSync(agentDir, { recursive: true, force: true })
    }
  })
})

describe("thread component legacy mailbox import", () => {
  test("#given the pre-gateway mailbox of this workspace holds undelivered items #when the production component starts a session #then they are queued in the gateway store and the item naming no session is reported", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "thr-component-legacy-"))
    try {
      const stateDirectory = join(agentDir, "state")
      mkdirSync(join(stateDirectory, "mailbox"), { recursive: true })
      const item = (seq: number, target: string) => ({
        target,
        message: `m${seq}`,
        message_seq: seq,
        delivery: "auto",
        operation_id: `op-${seq}`,
        accepted_at: "2026-09-28T00:00:00.000Z",
      })
      writeFileSync(
        join(stateDirectory, "mailbox", "mailbox.jsonl"),
        `${[
          { version: 1, kind: "snapshot", next_seq: 1, items: [] },
          { version: 1, kind: "enqueue", item: item(1, "dur-target") },
          { version: 1, kind: "enqueue", item: item(2, "no such id/") },
        ]
          .map((event) => JSON.stringify(event))
          .join("\n")}\n`,
      )
      const warnings: string[] = []
      let reported!: () => void
      const skippedReport = new Promise<void>((resolve) => {
        reported = resolve
      })
      const logger = {
        logger: {
          info() {},
          error() {},
          warn(message: string) {
            warnings.push(message)
            if (message.includes("#2")) reported()
          },
        },
        config: { getFlag: () => undefined },
      }
      const f = eventApi()
      createThreadComponent({ host: host(), stateDirectory, agentDir: () => agentDir }).register(
        f.pi as never,
        logger as never,
      )
      await f.dispatch("session_start", sessionCtx("dur-sender"))
      await within(skippedReport, remainingTestTime(), "the skipped legacy item to be reported")
      await f.dispatch("session_shutdown")
      const store = createGatewayStore({ agentDir })
      try {
        expect((await store.list({ target_durable_id: "dur-target" })).map((row) => [row.body, row.state])).toEqual([
          ["m1", "queued"],
        ])
      } finally {
        await store.dispose()
      }
      expect(warnings.filter((message) => message.includes("legacy"))).toHaveLength(1)
    } finally {
      rmSync(agentDir, { recursive: true, force: true })
    }
  })

  test("#given an unreadable legacy mailbox #when the store reopens after its idle worker retired #then the failure is reported once, not at every reopen", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "thr-component-legacy-invalid-"))
    try {
      const stateDirectory = join(agentDir, "state")
      // mailbox.jsonl as a directory: the legacy import cannot read it at any open.
      mkdirSync(join(stateDirectory, "mailbox", "mailbox.jsonl"), { recursive: true })
      const warnings: string[] = []
      let retired!: () => void
      const firstRetire = new Promise<void>((resolve) => {
        retired = resolve
      })
      const store = createGatewayStore({
        agentDir,
        legacyMailboxDirectories: [join(stateDirectory, "mailbox")],
        _test: { idleRetireMs: 1, onWorkerRetired: () => retired() },
      })
      let invalidSeen = 0
      let secondInvalid!: () => void
      const reopened = new Promise<void>((resolve) => {
        secondInvalid = resolve
      })
      store.onEvent((event) => {
        if (event.kind === "legacy_mailbox_invalid" && ++invalidSeen === 2) secondInvalid()
      })
      const f = eventApi()
      createThreadComponent({ host: host(), stateDirectory, agentDir: () => agentDir, store }).register(
        f.pi as never,
        context(warnings) as never,
      )
      await store.stats()
      await within(firstRetire, remainingTestTime(), "the idle store worker to retire")
      await store.stats()
      await within(reopened, remainingTestTime(), "the reopened store to retry the unreadable mailbox")
      expect(warnings.filter((message) => message.includes("legacy thread mailbox"))).toHaveLength(1)
      await store.dispose()
    } finally {
      rmSync(agentDir, { recursive: true, force: true })
    }
  })
})

describe("thread component startup and shutdown touch no store they do not need", () => {
  test("#given a session with no gateway store on disk #when session_start runs and the session shuts down #then no gateway directory and no database are created", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "thr-component-startup-"))
    try {
      const warnings: string[] = []
      const f = eventApi()
      createThreadComponent({
        host: host(),
        stateDirectory: join(agentDir, "state"),
        agentDir: () => agentDir,
      }).register(f.pi as never, context(warnings) as never)
      await f.dispatch("session_start", sessionCtx("dur-plain"))
      // Shutdown disposes the store, which waits for any worker the start-up read would have opened.
      await f.dispatch("session_shutdown")
      expect({
        gatewayDir: existsSync(gatewayRootDirectory(agentDir)),
        db: existsSync(gatewayDatabasePath(agentDir)),
        warnings,
      }).toEqual({ gatewayDir: false, db: false, warnings: [] })
    } finally {
      rmSync(agentDir, { recursive: true, force: true })
    }
  })

  test.each([
    { mode: "print", hosted: false, reachable: false },
    { mode: "json", hosted: false, reachable: false },
    { mode: "rpc", hosted: false, reachable: false },
    { mode: "rpc", hosted: true, reachable: true },
    { mode: "tui", hosted: false, reachable: true },
  ])(
    "#given %o #when an unused session closes during startup #then only reachable sessions persist a header and register",
    async ({ mode, hosted, reachable }) => {
      const agentDir = mkdtempSync(join(tmpdir(), "thr-component-mode-"))
      try {
        const path = join(agentDir, "unused.jsonl")
        const socket = join(agentDir, "host.sock")
        const calls: string[] = []
        const pi = Object.assign(new FakeExtensionAPI(), {
          sessionContext: hosted ? { host_socket: socket } : {},
          session: {
            persistHeaderNow: async () => {
              writeFileSync(path, '{"type":"session","id":"unused"}\n', { flag: "wx" })
            },
            registerControlEndpoint: async () => {
              calls.push(existsSync(path) ? "registered" : "missing header")
              return {
                status: "registered",
                socket,
                dispose: async () => {
                  calls.push("disposed")
                },
              }
            },
            admissionGate: () => ({ can_admit: true, editor_revision: 0, turn_epoch: 0 }),
            admitExternalMessage: () => ({ kind: "started", turn_epoch: 1 }),
            listAdmittedDeliveries: () => ({ pending: [], emitted: [] }),
          },
        })
        const warnings: string[] = []
        await createThreadComponent({
          host: host(),
          stateDirectory: join(agentDir, "state"),
          agentDir: () => agentDir,
        }).register(pi, context(warnings))
        const ctx = { mode, sessionManager: { getSessionId: () => "unused", getSessionFile: () => path } }
        await pi.dispatch("session_start", {}, ctx)
        await pi.dispatch("session_shutdown", {}, ctx)
        expect(existsSync(path)).toBe(reachable)
        expect(calls).toEqual(reachable ? ["registered", "disposed"] : [])
        expect(warnings).toEqual([])
      } finally {
        rmSync(agentDir, { recursive: true, force: true })
      }
    },
  )

  test("#given a terminal senpi cannot register (Windows answers unsupported_platform) #when session_start runs and the session shuts down #then no gateway database, no inbox and no incarnation row exist, and nothing is logged", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "thr-component-unsupported-"))
    try {
      const warnings: string[] = []
      const calls: string[] = []
      let answered!: () => void
      const registrarAnswered = new Promise<void>((resolve) => {
        answered = resolve
      })
      const session = {
        persistHeaderNow: async () => {
          calls.push("persistHeaderNow")
        },
        registerControlEndpoint: async () => {
          calls.push("registerControlEndpoint")
          answered()
          return { status: "unsupported", reason: "unsupported_platform" }
        },
        admissionGate: () => ({ can_admit: true, editor_revision: 0, turn_epoch: 0 }),
        admitExternalMessage: () => ({ kind: "started", turn_epoch: 1 }),
        listAdmittedDeliveries: () => ({ pending: [], emitted: [] }),
      }
      const f = eventApi(session)
      createThreadComponent({
        host: host(),
        stateDirectory: join(agentDir, "state"),
        agentDir: () => agentDir,
      }).register(f.pi as never, context(warnings) as never)
      const ctx = {
        sessionManager: { getSessionId: () => "dur-win", getSessionFile: () => join(agentDir, "dur-win.jsonl") },
        isIdle: () => true,
      }
      await f.dispatch("session_start", ctx)
      await within(registrarAnswered, remainingTestTime(), "senpi's registrar to be asked")
      // Shutdown waits for the registration still in flight, then disposes the store.
      await f.dispatch("session_shutdown", ctx)
      const database = gatewayDatabasePath(agentDir)
      const incarnation = existsSync(database)
        ? (() => {
            const db = new Database(database)
            try {
              return db.query("SELECT incarnation FROM session_meta WHERE durable_id = 'dur-win'").get()
            } finally {
              db.close()
            }
          })()
        : null
      expect({
        calls,
        database: existsSync(database),
        inbox: existsSync(join(gatewayRootDirectory(agentDir), "inbox")),
        incarnation,
        warnings,
      }).toEqual({
        calls: ["persistHeaderNow", "registerControlEndpoint"],
        database: false,
        inbox: false,
        incarnation: null,
        warnings: [],
      })
    } finally {
      rmSync(agentDir, { recursive: true, force: true })
    }
  })
})

describe("thread component settle never touches the gateway store", () => {
  test("#given a session #when turns end and it settles #then the settle makes no store call and no gateway database is created", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "thr-component-unbound-"))
    try {
      const own = eventApi()
      createThreadComponent({
        host: host(),
        stateDirectory: join(agentDir, "state"),
        agentDir: () => agentDir,
      }).register(own.pi as never, context([]) as never)
      const calls: string[] = []
      const spy = new Proxy(
        {},
        {
          get: (_target, name) =>
            name === "then"
              ? undefined
              : (..._args: unknown[]) => {
                  calls.push(String(name))
                  return Promise.resolve(undefined)
                },
        },
      ) as GatewayStore
      const spied = eventApi()
      createThreadComponent({
        host: host(),
        stateDirectory: join(agentDir, "state"),
        agentDir: () => agentDir,
        store: spy,
      }).register(spied.pi as never, context([]) as never)
      const registrationCalls = [...calls]
      for (const f of [own, spied]) {
        for (const end of [
          { messages: [{ role: "assistant", stopReason: "stop" }] },
          { aborted: true, messages: [] },
        ]) {
          await f.dispatch("agent_start", sessionCtx("dur-plain"))
          await f.dispatch("agent_end", sessionCtx("dur-plain"), end)
          await f.dispatch("agent_settled", sessionCtx("dur-plain"))
        }
      }
      expect({
        settleCalls: calls.slice(registrationCalls.length),
        db: existsSync(gatewayDatabasePath(agentDir)),
        gatewayDir: existsSync(gatewayRootDirectory(agentDir)),
      }).toEqual({ settleCalls: [], db: false, gatewayDir: false })
      await own.dispatch("session_shutdown")
      expect(existsSync(gatewayDatabasePath(agentDir))).toBe(false)
    } finally {
      rmSync(agentDir, { recursive: true, force: true })
    }
  })
})

const THREAD_TOOLS = [
  "thread_create",
  "thread_list",
  "thread_read",
  "thread_send",
  "thread_interrupt",
  "thread_restart",
  "thread_retract",
  "thread_close",
  "thread_handoff",
  "thread_rename",
  "thread_set_model",
  "thread_set_reasoning",
  "thread_archive",
  "harnesses",
  "devices",
]

describe("thread component production registration", () => {
  test("registers every thread tool when a test host is supplied", () => {
    const f = api()
    createThreadComponent({ host: host(), stateDirectory: "/tmp/thread-test-state" }).register(
      f.pi as never,
      context([]) as never,
    )
    expect(f.tools.map((tool) => tool.name)).toEqual(THREAD_TOOLS)
  })

  // Placement contract (engine `ToolDefinition.runs`): thread tools run on the loop side of a split session.
  test("declares every thread tool for the loop side of a split session", () => {
    const f = api()
    createThreadComponent({ host: host(), stateDirectory: "/tmp/thread-test-state" }).register(
      f.pi as never,
      context([]) as never,
    )
    expect(f.tools.filter((tool) => tool.runs !== "brain").map((tool) => tool.name)).toEqual([])
  })

  // #14054: `omo -p` never exited after any thread tool call, because the default remote surface's device-service
  // connection (opened by the call, owned by the component) stayed open and referenced after session_shutdown.
  test("#given thread_list reached this device's device service through the default remote surface #when the session shuts down #then the process exits by itself", async () => {
    useTestTimeout(30_000)
    const root = mkdtempSync(join(tmpdir(), "thr-component-exit-"))
    const stateDir = join(root, "device-service")
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    // An empty account listing keeps the alias registry (the account sign-in) out of the run: no row asks it.
    const owner = await startFakeOwner({
      stateDir,
      world: { ...defaultWorld(), listing: { revisions: [{ rows: [], incomplete: [] }], devices: {} } },
    })
    const script = join(root, "engine.ts")
    writeFileSync(
      script,
      `import { createThreadComponent } from ${JSON.stringify(join(import.meta.dir, "component.ts"))}
const agentDir = process.env.THREAD_EXIT_AGENT_DIR
const handlers = new Map()
const tools = []
const pi = { cwd: agentDir, registerTool: (tool) => tools.push(tool), on: (event, handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]), registerCommand() {}, registerFlag() {}, getFlag() {}, sendMessage() {}, sendUserMessage() {} }
const host = { socket: agentDir + "/none.sock", listSessions: async () => [] }
createThreadComponent({ host, diskSessions: () => [], stateDirectory: agentDir + "/state", agentDir: () => agentDir, sessionsDirectory: () => agentDir + "/sessions", callerWorkspaceRoot: () => agentDir, callerSessionId: () => "dur-exit" }).register(pi, { logger: { info() {}, warn() {}, error() {} }, config: { getFlag: () => undefined } })
const listed = await tools.find((tool) => tool.name === "thread_list").execute("c1", { all_scope: true }, undefined, undefined, { sessionManager: { getSessionId: () => "dur-exit" } })
console.log("LISTED " + JSON.stringify((listed.details.result.devices ?? []).map((device) => device.device)))
for (const handler of handlers.get("session_shutdown") ?? []) await handler({ type: "session_shutdown" })
console.log("SHUT DOWN")
`,
    )
    const child = spawn(process.execPath, [script], {
      env: { ...process.env, OMO_DEVICE_SERVICE_STATE_DIR: stateDir, THREAD_EXIT_AGENT_DIR: root },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    })
    let output = ""
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()))
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()))
    const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)))
    try {
      const code = await awaitWithinTestBudget(exited, "the engine process to exit after session_shutdown").catch(
        (error: unknown) => {
          throw new Error(`${error instanceof Error ? error.message : String(error)}; output so far:\n${output}`)
        },
      )
      // The roster names the account's other device: the call did go through the device-service connection.
      expect(output).toMatch(new RegExp(`LISTED \\[.*"${PEER}"`))
      expect(output).toContain("SHUT DOWN")
      expect(code, output).toBe(0)
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL")
        await exited
      }
      await owner.stop()
      rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)

  test("registers every thread tool when a test host is supplied and no host flag exists", () => {
    const f = api()
    createThreadComponent({ host: host(), stateDirectory: "/tmp/thread-test-state" }).register(
      f.pi as never,
      context([]) as never,
    )
    expect(f.tools).toHaveLength(THREAD_TOOLS.length)
  })
})
