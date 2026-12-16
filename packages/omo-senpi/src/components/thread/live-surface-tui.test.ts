import { afterEach, describe, expect, test } from "bun:test"
import { once } from "node:events"
import { appendFileSync, rmSync, truncateSync, writeFileSync } from "node:fs"
import { createConnection, createServer, type Server, type Socket } from "node:net"
import { join } from "node:path"
import { fakeHostTransport } from "../../../../senpi-task/src/runners/rpc-host/__fixtures__/fake-host-transport"

import type { ThreadToolName, ThreadToolResult } from "./contracts"
import { createLiveThreadSurface } from "./live-surface"
import { TUI_ENDPOINT_COMMANDS } from "./live-surface-dial"
import { parseHostStatusAll, type HostEndpointReport } from "./live-surface-host-status"
import { createGatewayStore } from "./gateway/store"
import { createThreadTools } from "./tools"
import { readTuiTurn, tuiTurnPublisher, TUI_TURN_TTL_MS } from "./tui-turn"
import { testBudgetSignal } from "../../../../../test-support/test-deadline"
import { shortTempDir } from "../../../test-support/short-tmp"

type Frame = Record<string, unknown>

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function tempDir(prefix: string): string {
  const directory = shortTempDir(prefix)
  cleanups.push(async () => rmSync(directory, { recursive: true, force: true }))
  return directory
}

async function listen(server: Server, socketPath: string, sockets: Set<Socket>, address = socketPath): Promise<void> {
  const listening = once(server, "listening", { signal: testBudgetSignal("the live-surface TUI server to listen") })
  server.listen(address)
  await listening
  cleanups.push(async () => {
    const closed = once(server, "close", { signal: AbortSignal.timeout(2000) })
    for (const socket of sockets) socket.destroy()
    server.close()
    await closed
  })
}

const SECRET = Buffer.alloc(32, 7)

/**
 * A terminal control endpoint as senpi's `session-control-server.ts` serves it: the first 32 bytes of
 * every connection must be the secret (else the connection is dropped), then JSONL requests answered
 * from `session-control-commands.ts`'s surface; every other command is `unsupported` as data.
 */
type TerminalControls = { model: { provider: string; id: string }; level: string; running: boolean }

async function tuiEndpoint(
  socketPath: string,
  session: { id: string; path: string; name: string | null; readError?: string },
  controls?: TerminalControls,
): Promise<{ readonly frames: Frame[]; readonly rejected: { count: number } }> {
  writeFileSync(`${socketPath}.secret`, SECRET)
  const frames: Frame[] = []
  const rejected = { count: 0 }
  const sockets = new Set<Socket>()
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.once("close", () => sockets.delete(socket))
    let authenticated = false
    let pending = Buffer.alloc(0)
    socket.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk])
      if (!authenticated) {
        if (pending.length < SECRET.length) return
        if (!pending.subarray(0, SECRET.length).equals(SECRET)) {
          rejected.count += 1
          socket.destroy()
          return
        }
        authenticated = true
        pending = pending.subarray(SECRET.length)
      }
      const text = pending.toString("utf8")
      const newline = text.indexOf("\n")
      if (newline < 0) return
      const frame = JSON.parse(text.slice(0, newline)) as Frame
      pending = Buffer.from(text.slice(newline + 1), "utf8")
      frames.push(frame)
      const reply = (body: Record<string, unknown>) =>
        socket.end(`${JSON.stringify({ id: frame.id, type: "response", command: frame.type, ...body })}\n`)
      switch (frame.type) {
        case "list_sessions":
          return reply({
            success: true,
            data: {
              sessions: [
                {
                  sessionId: session.id,
                  sessionPath: session.path,
                  session_file: session.path,
                  kind: "interactive",
                  surface: "tui",
                  cwd: process.cwd(),
                  name: session.name,
                  created_at: "2026-09-28T04:19:00.000Z",
                  updated_at: "2026-09-28T04:23:30.000Z",
                  attachments: 1,
                },
              ],
            },
          })
        case "get_messages":
          if (session.readError) return reply({ success: false, error: session.readError })
          return reply({ success: true, data: { messages: [{ role: "assistant", content: "from the terminal" }] } })
        case "get_state":
          // senpi rpc-session-state.ts: a terminal with session controls reports its model and thinking level.
          return reply({
            success: true,
            data: {
              isStreaming: false,
              turn_epoch: 3,
              ...(controls === undefined ? {} : { model: controls.model, thinkingLevel: controls.level }),
            },
          })
        case "set_session_name":
          return reply({ success: true })
        case "wake":
          return reply({
            success: true,
            data: { admitted: (frame.delivery_ids as string[]).map((id) => ({ delivery_id: id, kind: "started" })) },
          })
        default:
          return controls === undefined
            ? reply({ success: false, error: "unsupported" })
            : reply(sessionControl(frame, controls))
      }
    })
  })
  await listen(server, socketPath, sockets)
  return { frames, rejected }
}

const TERMINAL_MODELS = [
  { provider: "faux", id: "faux-reasoner", name: "Faux Reasoner" },
  { provider: "faux", id: "faux-plain", name: "Faux Plain" },
]

/** senpi's terminal session controls (`session-control-session-commands.ts`), answered as that module answers them. */
function sessionControl(frame: Frame, controls: TerminalControls): Record<string, unknown> {
  switch (frame.type) {
    case "get_protocol_info":
      return {
        success: true,
        data: {
          mode: "tui",
          commands: [
            "get_protocol_info",
            "list_sessions",
            "get_state",
            "get_messages",
            "set_session_name",
            "subscribe",
            "wake",
            "extension_ui_response",
            "get_available_models",
            "get_available_thinking_levels",
            "set_model",
            "set_thinking_level",
            "interrupt",
          ],
        },
      }
    case "get_available_models":
      return { success: true, data: { models: TERMINAL_MODELS } }
    case "get_available_thinking_levels":
      return {
        success: true,
        data: { levels: controls.model.id === "faux-plain" ? ["off"] : ["off", "low", "medium", "high"] },
      }
    case "set_model": {
      const model = TERMINAL_MODELS.find(
        (candidate) => candidate.provider === frame.provider && candidate.id === frame.modelId,
      )
      if (model === undefined)
        return { success: false, error: `Model not found: ${String(frame.provider)}/${String(frame.modelId)}` }
      controls.model = { provider: model.provider, id: model.id }
      return { success: true, data: model }
    }
    case "set_thinking_level": {
      const levels = controls.model.id === "faux-plain" ? ["off"] : ["off", "low", "medium", "high"]
      if (!levels.includes(String(frame.level)))
        return { success: false, error: `Thinking level ${String(frame.level)} is not supported by the active model.` }
      controls.level = String(frame.level)
      return { success: true }
    }
    case "interrupt": {
      if (!controls.running) return { success: true, data: { interrupted: false } }
      controls.running = false
      return { success: true, data: { interrupted: true, turnId: "3" } }
    }
    default:
      return { success: false, error: "unsupported" }
  }
}

async function hostEndpoint(
  socketPath: string,
  replies: Readonly<Record<string, unknown>> = {},
): Promise<{ readonly frames: Frame[] }> {
  const frames: Frame[] = []
  const sockets = new Set<Socket>()
  // An rpc_host listens on the transport its logical path names: a hashed pipe behind a raw secret on win32.
  const transport = fakeHostTransport(socketPath)
  const server = createServer((socket) =>
    transport.authenticate(socket, () => {
      sockets.add(socket)
      socket.once("close", () => sockets.delete(socket))
      let buffer = ""
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8")
        const newline = buffer.indexOf("\n")
        if (newline < 0) return
        const frame = JSON.parse(buffer.slice(0, newline)) as Frame
        buffer = buffer.slice(newline + 1)
        frames.push(frame)
        const type = String(frame.type)
        const data = Object.hasOwn(replies, type)
          ? replies[type]
          : type === "list_sessions"
            ? {
                sessions: [
                  {
                    sessionId: "rpc-1",
                    durableSessionId: "dur-host",
                    cwd: process.cwd(),
                    name: "host-thread",
                    status: "open",
                    kind: "interactive",
                  },
                ],
              }
            : frame.type === "wake"
              ? { admitted: [] }
              : {}
        socket.write(
          `${JSON.stringify({ id: frame.id, type: "response", command: frame.type, success: true, data })}\n`,
        )
      })
    }),
  )
  await listen(server, socketPath, sockets, transport.listenAddress)
  return { frames }
}

function surfaceFor(
  legacy: string,
  reports: readonly HostEndpointReport[],
  options: { readonly secret?: Buffer } = {},
) {
  const dialed: string[] = []
  const warnings: string[] = []
  const surface = createLiveThreadSurface({} as never, {
    env: { SENPI_RPC_SOCKET: legacy },
    onTuiFailure: (line) => warnings.push(line),
    statusAll: async () => reports,
    registry: async () => [],
    ...(options.secret === undefined ? {} : { readSecret: () => options.secret as Buffer }),
    connect: (path) => {
      dialed.push(path)
      return createConnection(path)
    },
  })
  const stateDirectory = tempDir("thr-tui-state-")
  // closed before its directory is removed: win32 cannot delete the open database
  const store = createGatewayStore({ agentDir: stateDirectory })
  cleanups.push(() => store.dispose())
  const tools = createThreadTools({
    host: surface,
    store,
    stateDirectory,
    callerSessionId: () => "caller",
    callerWorkspaceRoot: () => process.cwd(),
  })
  let calls = 0
  const run = async (name: ThreadToolName, args: unknown): Promise<ThreadToolResult> => {
    const tool = tools.find((candidate) => candidate.name === name)
    if (tool === undefined) throw new Error(`${name} is not registered`)
    calls += 1
    return (await tool.execute(`call-${calls}`, args, undefined, undefined, undefined as never)).details
      .result as ThreadToolResult
  }
  return { surface, run, dialed, warnings }
}

type ListedThread = {
  controls?: readonly string[]
  thread: string
  name: string
  surface?: string
  alive?: boolean
  created_at: string
  endpoint?: { kind: string; socket: string; routing_id: string | null }
  error_note?: string
  status: string
}
function threadsOf(result: ThreadToolResult): readonly ListedThread[] {
  if (result.kind !== "ok" || !("threads" in result))
    throw new Error(`expected a thread list, got ${JSON.stringify(result)}`)
  return result.threads as unknown as readonly ListedThread[]
}

describe("thread tools over a terminal (tui) endpoint", () => {
  test.skipIf(process.platform === "win32")("a blocked TUI turn stays live until its owner dies", async () => {
    const dir = tempDir("thr-blocked-")
    const legacy = join(dir, "rpc.sock")
    const tui = join(dir, "t-0123456789abcdef.sock")
    const path = join(dir, "busy.jsonl")
    writeFileSync(
      path,
      JSON.stringify({
        type: "session",
        version: 3,
        id: "busy",
        timestamp: "2026-12-12T04:00:00.000Z",
        cwd: process.cwd(),
      }) + "\n",
    )
    // A sparse file larger than the legacy RPC guard, with an unfinished write after the newest message.
    truncateSync(path, 72 * 1024 * 1024)
    for (const content of ["earlier", "persisted"]) {
      const message = { type: "message", message: { role: "user", content } }
      appendFileSync(path, "\n" + JSON.stringify(message))
    }
    appendFileSync(path, '\n{"type":')
    await hostEndpoint(legacy)
    // A different event loop owns the terminal. Once the turn starts even its socket callbacks cannot run.
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `
      import { createServer } from "node:net"
      import { writeFileSync } from "node:fs"
      import { once } from "node:events"
      import { createControlEndpointRegistrant } from "./gateway/registration"
      const socket = ${JSON.stringify(tui)}
      const server = createServer()
      server.listen(socket)
      await once(server, "listening")
      writeFileSync(socket + ".secret", Buffer.alloc(32, 7))
      const owner = createControlEndpointRegistrant({
        agentDir: () => ${JSON.stringify(dir)},
        control: {
          persistHeaderNow: async () => {},
          registerControlEndpoint: async () => ({ status: "registered", socket, dispose: async () => {} }),
          admissionGate: () => ({ can_admit: true, editor_revision: 0, turn_epoch: 1 }),
          listAdmittedDeliveries: () => ({ pending: [], emitted: [] }),
        },
      })
      const started = await owner.start({ durableId: "busy", sessionPath: () => ${JSON.stringify(path)}, isIdle: () => false })
      if (started.status !== "registered") throw new Error(started.status)
      owner.noteTurnStarted()
      writeFileSync(1, "running")
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000)
    `,
      ],
      { cwd: import.meta.dir, stdout: "pipe", stderr: "inherit" },
    )
    const stop = async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
      await child.exited
    }
    cleanups.push(stop)
    const ready = await child.stdout.getReader().read()
    expect(new TextDecoder().decode(ready.value)).toBe("running")
    const w = surfaceFor(legacy, [{ socket: tui, reachable: true, endpoint_kind: "tui", session_paths: [path] }])
    const list = async () => threadsOf(await w.run("thread_list", { all_scope: true })).find((r) => r.thread === "busy")
    const proof = { state: "running", liveness: { kind: "running", activity: "running" } }
    const [row, read] = await Promise.all([list(), w.run("thread_read", { thread: "busy", limit: 1 })])
    expect(row).toMatchObject({ ...proof, status: "live", surface: "tui" })
    expect(read).toMatchObject({
      ...proof,
      kind: "ok",
      source: "session_jsonl",
      source_incomplete: true,
      reason: "host_busy",
      items: [{ role: "user", content: '"persisted"' }],
    })
    // Once the engine has probed the socket, the same heartbeat answers without another dial.
    const probed = surfaceFor(legacy, [
      {
        socket: tui,
        reachable: false,
        alive: false,
        reason: "live_unresponsive",
        endpoint_kind: "tui",
        session_paths: [path],
      },
    ])
    expect(await probed.run("thread_read", { thread: "busy", from_start: true })).toMatchObject({
      kind: "error",
      error: { code: "message_too_large", details: { reason: "transcript_too_large" } },
    })
    const target = await probed.surface.listTarget("busy", { kind: "tui", socket: tui })
    expect(target.sessions[0]).toMatchObject({ sessionId: "busy", row_evidence: proof.liveness })
    await stop()
    // SIGKILL leaves the socket, session file and even a recent heartbeat behind.
    expect(await readTuiTurn(tui)).toBeUndefined()
    expect(await list()).toMatchObject({ status: "resumable", state: "inactive", error_note: "dead" })
  })

  test.skipIf(process.platform === "win32")(
    "only a fresh turn of this terminal overrides a negative probe",
    async () => {
      const dir = tempDir("thr-turn-")
      const tui = join(dir, "t-0123456789abcdef.sock")
      const path = join(dir, "turn.jsonl")
      const legacy = join(dir, "rpc.sock")
      await hostEndpoint(legacy)
      await tuiEndpoint(tui, { id: "current", path, name: null })
      const publisher = tuiTurnPublisher(tui, { durableId: "current", sessionPath: () => path }, () => {})
      cleanups.push(async () => publisher.stop())
      const w = surfaceFor(legacy, [
        {
          socket: tui,
          endpoint_kind: "tui",
          reachable: false,
          alive: false,
          reason: "live_unresponsive",
          session_paths: [path],
        },
      ])
      publisher.publish() // before_agent_start, before the first provider call can block
      const view = await w.surface.listView()
      expect(view.sessions.find((session) => session.socket === tui)).toMatchObject({
        sessionId: "current",
        activity: "running",
      })
      expect(w.dialed).not.toContain(tui)
      expect(await readTuiTurn(tui, () => Date.now() + TUI_TURN_TTL_MS)).toBeUndefined()
      expect(await readTuiTurn(tui, () => 0)).toBeUndefined()
      expect(await readTuiTurn(tui, Date.now, () => Buffer.alloc(32, 8))).toBeUndefined()
      publisher.stop()
      expect(await readTuiTurn(tui)).toBeUndefined()
      expect((await w.surface.listView()).hosts.find((host) => host.socket === tui)).toMatchObject({
        alive: false,
        reason: "live_unresponsive",
      })
      expect(w.warnings).toHaveLength(1)
      expect(w.warnings[0]).toContain("host_not_answering")
      expect(w.warnings[0]).not.toContain(tui)
      publisher.start()
      expect((await readTuiTurn(tui))?.sessionId).toBe("current")
      writeFileSync(tui + ".secret", Buffer.alloc(32, 8))
      publisher.publish()
      expect(await readTuiTurn(tui)).toBeUndefined()
    },
  )

  test("#given a live terminal endpoint and a host #when thread_list runs #then the terminal row carries surface tui, its real name and ISO timestamps, and was reached with its secret", async () => {
    // given
    const dir = tempDir("thr-tui-")
    const legacy = join(dir, "rpc.sock")
    const tui = join(dir, "t-0123456789abcdef.sock")
    const host = await hostEndpoint(legacy)
    const terminal = await tuiEndpoint(tui, { id: "dur-tui", path: join(dir, "tui.jsonl"), name: "my-tui" })
    const w = surfaceFor(legacy, [
      { socket: legacy, reachable: true, session_paths: [], endpoint_kind: "rpc_host", alive: true, reason: null },
      { socket: tui, reachable: true, session_paths: [], endpoint_kind: "tui", alive: true, reason: null },
    ])

    // when
    const threads = threadsOf(await w.run("thread_list", { all_scope: true }))

    // then
    expect(threads.find((thread) => thread.thread === "dur-tui")).toMatchObject({
      name: "my-tui",
      surface: "tui",
      state: "idle",
      status: "live",
      created_at: "2026-09-28T04:19:00.000Z",
    })
    expect(threads.find((thread) => thread.thread === "dur-host")).toMatchObject({
      surface: "daemon",
    })
    expect(terminal.rejected.count).toBe(0)
    expect(terminal.frames.map((frame) => frame.type).sort()).toEqual(["get_protocol_info", "list_sessions"])
    expect(terminal.frames.some((frame) => "observe" in frame)).toBe(false)
    expect(host.frames.every((frame) => frame.type !== "list_sessions" || frame.observe === true)).toBe(true)
  })

  test("#given a terminal target #when thread_send runs #then it is queued for the terminal's own inbox and woken; thread_interrupt, thread_set_model and thread_set_reasoning answer unsupported as data; the terminal never receives prompt, steer, follow_up, open_session or any host-only command", async () => {
    // given
    const dir = tempDir("thr-tui-")
    const legacy = join(dir, "rpc.sock")
    const tui = join(dir, "t-0123456789abcdef.sock")
    await hostEndpoint(legacy)
    const terminal = await tuiEndpoint(tui, { id: "dur-tui", path: join(dir, "tui.jsonl"), name: "my-tui" })
    const w = surfaceFor(legacy, [
      { socket: tui, reachable: true, session_paths: [], endpoint_kind: "tui", alive: true, reason: null },
    ])

    // when
    const sentMessage = await w.run("thread_send", { thread: "dur-tui", message: "hello", all_scope: true })
    const results = [
      await w.run("thread_interrupt", { thread: "dur-tui", all_scope: true }),
      await w.run("thread_set_model", { thread: "dur-tui", model: "anything", all_scope: true }),
      await w.run("thread_set_reasoning", { thread: "dur-tui", level: "high", all_scope: true }),
    ]
    const renamed = await w.run("thread_rename", { thread: "dur-tui", name: "renamed-tui", all_scope: true })
    const read = await w.run("thread_read", { thread: "dur-tui", all_scope: true })

    // then
    expect(sentMessage).toMatchObject({
      kind: "ok",
      thread: "dur-tui",
      delivery: { kind: "follow_up" },
    })
    for (const result of results) expect(result).toMatchObject({ kind: "error", error: { code: "unsupported" } })
    expect(renamed).toMatchObject({ kind: "ok", name: "renamed-tui" })
    expect(read).toMatchObject({ kind: "ok", source: "live_host" })
    const sent = new Set(terminal.frames.map((frame) => String(frame.type)))
    for (const type of sent) expect(TUI_ENDPOINT_COMMANDS.has(type)).toBe(true)
    expect(sent.has("wake")).toBe(true)
    for (const forbidden of [
      "prompt",
      "steer",
      "follow_up",
      "open_session",
      "interrupt",
      "set_model",
      "get_available_models",
      "set_thinking_level",
      "release_session",
    ])
      expect(sent.has(forbidden)).toBe(false)
  })

  test("#given a terminal whose engine has session controls #when the thread tools act on it #then the model switches, an unsupported level and an unknown model are refused with their reasons, an interrupt answers whether it stopped a turn, and thread_list says which controls each endpoint takes", async () => {
    // given
    const dir = tempDir("thr-tui-")
    const legacy = join(dir, "rpc.sock")
    const current = join(dir, "t-0123456789abcdef.sock")
    const older = join(dir, "t-fedcba9876543210.sock")
    await hostEndpoint(legacy)
    const state: TerminalControls = { model: { provider: "faux", id: "faux-reasoner" }, level: "medium", running: true }
    const terminal = await tuiEndpoint(current, { id: "dur-new", path: join(dir, "new.jsonl"), name: "new-tui" }, state)
    await tuiEndpoint(older, { id: "dur-old", path: join(dir, "old.jsonl"), name: "old-tui" })
    const w = surfaceFor(legacy, [
      { socket: legacy, reachable: true, session_paths: [], endpoint_kind: "rpc_host", alive: true, reason: null },
      { socket: current, reachable: true, session_paths: [], endpoint_kind: "tui", alive: true, reason: null },
      { socket: older, reachable: true, session_paths: [], endpoint_kind: "tui", alive: true, reason: null },
    ])

    // when
    const listed = threadsOf(await w.run("thread_list", { all_scope: true }))
    const reasoning = await w.run("thread_set_reasoning", {
      thread: "dur-new",
      level: "high",
      scope: "turn",
      all_scope: true,
    })
    const interrupted = await w.run("thread_interrupt", { thread: "dur-new", all_scope: true })
    const idle = await w.run("thread_interrupt", { thread: "dur-new", all_scope: true })
    const unknown = await w.run("thread_set_model", { thread: "dur-new", model: "no-such-model", all_scope: true })
    const switched = await w.run("thread_set_model", { thread: "dur-new", model: "faux-plain", all_scope: true })
    const refused = await w.run("thread_set_reasoning", { thread: "dur-new", level: "high", all_scope: true })
    const olderRefused = await w.run("thread_set_model", { thread: "dur-old", model: "faux-plain", all_scope: true })

    // then
    expect(listed.find((thread) => thread.thread === "dur-new")?.controls).toEqual([
      "send",
      "read",
      "rename",
      "set_model",
      "set_reasoning",
      "interrupt",
    ])
    expect(listed.find((thread) => thread.thread === "dur-old")?.controls).toEqual(["send", "read", "rename"])
    expect(listed.find((thread) => thread.thread === "dur-host")?.controls).toEqual([
      "send",
      "read",
      "rename",
      "set_model",
      "set_reasoning",
      "interrupt",
      "close",
    ])
    expect(reasoning).toMatchObject({ kind: "ok", level: "high", scope: "turn" })
    expect(interrupted).toMatchObject({ kind: "ok", thread: "dur-new", interrupted: true, turn_id: "3" })
    expect(idle).toMatchObject({ kind: "ok", interrupted: false })
    expect(unknown).toMatchObject({ kind: "error", error: { code: "model_not_found" } })
    expect(switched).toMatchObject({ kind: "ok", model: { provider: "faux", id: "faux-plain" } })
    expect(state.model).toEqual({ provider: "faux", id: "faux-plain" })
    expect(refused).toMatchObject({
      kind: "error",
      error: { code: "thinking_level_unsupported", details: { supported: ["off"] } },
    })
    expect(state.level).toBe("high")
    expect(olderRefused).toMatchObject({ kind: "error", error: { code: "unsupported" } })
    expect(terminal.frames.filter((frame) => frame.type === "get_protocol_info")).toHaveLength(1)
  })

  test("a TUI that answers discovery but refuses a read falls back only for busy or timeout", async () => {
    const dir = tempDir("thr-busy-")
    const legacy = join(dir, "rpc.sock")
    const tui = join(dir, "t-0123456789abcdef.sock")
    const path = join(dir, "turn.jsonl")
    const session = { id: "dur-tui", path, name: "terminal", readError: "host_busy" }
    const lines = ["earlier", "persisted"].map((content) =>
      JSON.stringify({ type: "message", message: { role: "user", content } }),
    )
    writeFileSync(path, lines.join("\n") + "\n")
    await hostEndpoint(legacy)
    await tuiEndpoint(tui, session)
    const w = surfaceFor(legacy, [{ socket: tui, reachable: true, endpoint_kind: "tui", session_paths: [path] }])
    const read = (cursor?: string) =>
      w.run("thread_read", { thread: session.id, max_bytes: 1, ...(cursor && { cursor }) })
    const first = await read()
    expect(first).toMatchObject({
      kind: "ok",
      source: "session_jsonl",
      reason: "host_busy",
      items: [{ content: '"persisted"' }],
      truncated: true,
    })
    if (first.kind !== "ok" || !("next_cursor" in first) || !first.next_cursor) throw new Error("missing file cursor")
    session.readError = ""
    expect(await read(first.next_cursor)).toMatchObject({
      reason: "file_cursor",
      source: "session_jsonl",
      items: [{ content: '"earlier"' }],
      truncated: false,
    })
    session.readError = "host_not_answering"
    expect(await read()).toMatchObject({ source: "session_jsonl", reason: "host_not_answering" })
    session.readError = "session_retired"
    expect(await read()).toMatchObject({ kind: "error", error: { code: "target_retired" } })
    session.readError = ""
    expect(await read()).toMatchObject({ source: "live_host", items: [{ content: '"from the terminal"' }] })
  })

  test("#given the engine reports a stopped terminal live_unresponsive #when thread_list runs #then the terminal is not dialed and its thread shows unknown, naming the terminal as the host that did not answer, with error_note live_unresponsive from disk", async () => {
    // given
    const dir = tempDir("thr-tui-")
    const legacy = join(dir, "rpc.sock")
    const tui = join(dir, "t-0123456789abcdef.sock")
    const sessionPath = join(dir, "tui.jsonl")
    writeFileSync(
      sessionPath,
      `${[
        { type: "session", version: 3, id: "dur-tui", timestamp: "2026-09-28T04:19:00.000Z", cwd: process.cwd() },
        { type: "session_info", id: "n", parentId: null, timestamp: "2026-09-28T04:20:00.000Z", name: "my-tui" },
        {
          type: "message",
          id: "m",
          parentId: "n",
          timestamp: "2026-09-28T04:21:00.000Z",
          message: { role: "user", content: "hello" },
        },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n")}\n`,
    )
    await hostEndpoint(legacy)
    const terminal = await tuiEndpoint(tui, { id: "dur-tui", path: sessionPath, name: "my-tui" })
    const w = surfaceFor(legacy, [
      {
        socket: tui,
        reachable: false,
        session_paths: [sessionPath],
        endpoint_kind: "tui",
        alive: false,
        reason: "live_unresponsive",
      },
    ])

    // when
    const threads = threadsOf(await w.run("thread_list", { all_scope: true }))

    // then
    expect(threads.find((thread) => thread.thread === "dur-tui")).toMatchObject({
      status: "resumable",
      state: "unknown",
      liveness: { kind: "unknown", reason: "host_not_answering" },
      error_note: "live_unresponsive",
      name: "my-tui",
      created_at: "2026-09-28T04:19:00.000Z",
      surface: "tui",
    })
    expect(await w.run("thread_read", { thread: "dur-tui" })).toMatchObject({
      kind: "ok",
      source: "session_jsonl",
      source_incomplete: true,
      reason: "host_not_answering",
      items: [{ role: "user", content: '"hello"' }],
    })
    expect(terminal.frames).toEqual([])
    expect(w.dialed).not.toContain(tui)
  })

  test("#given a registry row for a terminal whose socket and secret are gone #when thread_list runs #then its thread reports error_note dead, not a raw device_unavailable path", async () => {
    // given: the engine still lists the endpoint (its directory outlived the process) but the terminal exited
    const dir = tempDir("thr-tui-")
    const legacy = join(dir, "rpc.sock")
    const tui = join(dir, "t-0123456789abcdef.sock")
    const sessionPath = join(dir, "tui.jsonl")
    writeFileSync(
      sessionPath,
      `${JSON.stringify({ type: "session", version: 3, id: "dur-gone", timestamp: "2026-09-28T04:19:00.000Z", cwd: process.cwd() })}\n`,
    )
    await hostEndpoint(legacy)
    const w = surfaceFor(legacy, [
      { socket: tui, reachable: false, session_paths: [sessionPath], endpoint_kind: "tui" },
    ])

    // when
    const threads = threadsOf(await w.run("thread_list", { all_scope: true }))

    // then
    const gone = threads.find((thread) => thread.thread === "dur-gone")
    expect(gone).toMatchObject({ status: "resumable", state: "inactive", error_note: "dead", surface: "tui" })
    expect(JSON.stringify(gone)).not.toContain("device_unavailable")
    expect(w.dialed).not.toContain(tui)
  })

  test("#given a wrong secret #when a terminal is listed #then the connection is refused by the endpoint and the thread tools report it unreachable instead of hanging", async () => {
    const dir = tempDir("thr-tui-")
    const legacy = join(dir, "rpc.sock")
    const tui = join(dir, "t-0123456789abcdef.sock")
    await hostEndpoint(legacy)
    const terminal = await tuiEndpoint(tui, { id: "dur-tui", path: join(dir, "tui.jsonl"), name: "my-tui" })
    const w = surfaceFor(
      legacy,
      [{ socket: tui, reachable: true, session_paths: [], endpoint_kind: "tui", alive: true, reason: null }],
      { secret: Buffer.alloc(32, 9) },
    )
    const threads = threadsOf(await w.run("thread_list", { all_scope: true }))
    // every connection the listing opened (sessions and the protocol probe) was refused
    expect(terminal.rejected.count).toBeGreaterThan(0)
    expect(terminal.rejected.count).toBe(w.dialed.filter((path) => path === tui).length)
    expect(threads.some((thread) => thread.thread === "dur-tui")).toBe(false)
  })

  test("#given the gateway sender port #when a terminal and a host are woken #then wake carries the delivery ids (and the routing id only on a host), a terminal refuses release_session, and liveness follows the engine verdict", async () => {
    // given
    const dir = tempDir("thr-tui-")
    const legacy = join(dir, "rpc.sock")
    const tui = join(dir, "t-0123456789abcdef.sock")
    const host = await hostEndpoint(legacy)
    const terminal = await tuiEndpoint(tui, { id: "dur-tui", path: join(dir, "tui.jsonl"), name: null })
    const w = surfaceFor(legacy, [
      { socket: legacy, reachable: true, session_paths: [], endpoint_kind: "rpc_host", alive: true, reason: null },
      { socket: tui, reachable: true, session_paths: [], endpoint_kind: "tui", alive: true, reason: null },
    ])

    // when
    const tuiWake = await w.surface.gateway.wake(
      { kind: "tui", socket: tui, routing_id: "dur-tui", durable_session_id: "dur-tui" },
      ["d1"],
    )
    const hostWake = await w.surface.gateway.wake(
      { kind: "rpc_host", socket: legacy, routing_id: "rpc-1", durable_session_id: "dur-host" },
      ["d2"],
    )
    const release = await (
      w.surface.gateway.releaseSession?.(
        { kind: "tui", socket: tui, routing_id: "dur-tui", durable_session_id: "dur-tui" },
        { reason: "takeover" },
      ) ?? Promise.resolve(undefined)
    ).then(
      () => "released",
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    )

    // then
    expect(tuiWake).toEqual({ admitted: [{ delivery_id: "d1", kind: "started" }] })
    expect(hostWake).toEqual({ admitted: [] })
    expect(terminal.frames.find((frame) => frame.type === "wake")).toMatchObject({ delivery_ids: ["d1"] })
    expect("sessionId" in (terminal.frames.find((frame) => frame.type === "wake") ?? {})).toBe(false)
    expect(host.frames.find((frame) => frame.type === "wake")).toMatchObject({
      sessionId: "rpc-1",
      delivery_ids: ["d2"],
    })
    expect(release).toBe("unsupported:release_session")
    expect(host.frames.some((frame) => frame.type === "prompt")).toBe(false)
  })

  test("#given a host whose release reply says released but names no session path #when the session is released #then it is a failed release, not a success to relaunch from", async () => {
    const dir = tempDir("thr-tui-")
    const legacy = join(dir, "rpc.sock")
    const endpoint = { kind: "rpc_host", socket: legacy, routing_id: "rpc-1", durable_session_id: "dur-host" } as const
    await hostEndpoint(legacy, {
      release_session: { released: true, attachments: 0, dropped: { deliveries: [], user_messages: [] } },
    })
    const w = surfaceFor(legacy, [
      { socket: legacy, reachable: true, session_paths: [], endpoint_kind: "rpc_host", alive: true, reason: null },
    ])
    expect(await w.surface.gateway.releaseSession?.(endpoint, { reason: "takeover" })).toEqual({
      success: false,
      error: "release_failed",
    })
  })

  test("#given an engine that cannot enumerate #when the registry on disk names a terminal #then the terminal is listed from the registry", async () => {
    const dir = tempDir("thr-tui-")
    const legacy = join(dir, "rpc.sock")
    const tui = join(dir, "t-0123456789abcdef.sock")
    await hostEndpoint(legacy)
    await tuiEndpoint(tui, { id: "dur-tui", path: join(dir, "tui.jsonl"), name: "from-registry" })
    const surface = createLiveThreadSurface({} as never, {
      env: { SENPI_RPC_SOCKET: legacy },
      statusAll: async () => undefined,
      registry: async () => [
        {
          socket: tui,
          dir: join(dir, "0123456789abcdef"),
          identity: "endpoint",
          endpoint_kind: "tui",
          registry_version: 1,
        },
      ],
    })
    const view = await surface.listView?.()
    expect(view?.sessions.find((session) => session.durableSessionId === "dur-tui")).toMatchObject({
      endpoint_kind: "tui",
      name: "from-registry",
      socket: tui,
    })
  })
})

describe("host status --all rows with endpoint kinds", () => {
  test("#given a tui row with owner and a host row with a liveness verdict #when parsed #then kind, alive, reason and the owner's session path are kept", () => {
    const line = JSON.stringify({
      endpoints: [
        {
          socket: "/a/rpc/tui/t-0123456789abcdef.sock",
          reachable: true,
          endpoint_kind: "tui",
          alive: true,
          reason: null,
          owner: { pid: 42, cwd: "/w", session: { id: "dur-tui", path: "/s/tui.jsonl", name: "my-tui" } },
          session_rows: [],
          claims: [],
        },
        {
          socket: "/a/rpc/shards/p-0123456789abcdef.sock",
          reachable: false,
          endpoint_kind: "rpc_host",
          alive: false,
          reason: "live_unresponsive",
          owner: null,
          session_rows: [],
          claims: [],
        },
        { socket: "/a/rpc/rpc.sock", reachable: true, session_rows: [], claims: [] },
      ],
    })
    expect(parseHostStatusAll(line)).toEqual([
      {
        socket: "/a/rpc/tui/t-0123456789abcdef.sock",
        reachable: true,
        session_paths: ["/s/tui.jsonl"],
        endpoint_kind: "tui",
        alive: true,
        reason: null,
      },
      {
        socket: "/a/rpc/shards/p-0123456789abcdef.sock",
        reachable: false,
        session_paths: [],
        endpoint_kind: "rpc_host",
        alive: false,
        reason: "live_unresponsive",
      },
      { socket: "/a/rpc/rpc.sock", reachable: true, session_paths: [] },
    ])
  })
})
