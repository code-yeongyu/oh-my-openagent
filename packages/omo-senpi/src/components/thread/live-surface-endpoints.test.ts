import { afterEach, describe, expect, test } from "bun:test"
import { once } from "node:events"
import { mkdirSync, rmSync, truncateSync, writeFileSync } from "node:fs"
import { createConnection, createServer, type Server, type Socket } from "node:net"
import { join } from "node:path"
import { fakeHostTransport } from "../../../../senpi-task/src/runners/rpc-host/__fixtures__/fake-host-transport"
import type { ThreadToolName, ThreadToolResult } from "./contracts"
import { createLiveThreadSurface, HOST_ENDPOINTS_CACHE_TTL_MS, parseHostStatusAll, type HostEndpointReport } from "./live-surface"
import { createGatewayStore } from "./gateway/store"
import { retireThread } from "./retired"
import { createThreadTools } from "./tools"
import { testBudgetSignal } from "../../../../../test-support/test-deadline"
import { shortTempDir } from "../../../test-support/short-tmp"

type Frame = Record<string, unknown>
type Answer = (frame: Frame) => Record<string, unknown>

const cleanups: Array<() => Promise<void>> = []
// An rpc_host listens on the transport its logical path names (a hashed pipe on win32), so dials are recorded by logical path.
const logicalAddress = new Map<string, string>()
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

function tempDir(prefix: string): string {
  // Short /tmp paths: a unix socket path is capped near 104 bytes on darwin.
  const directory = shortTempDir(prefix)
  cleanups.push(async () => rmSync(directory, { recursive: true, force: true }))
  return directory
}

async function endpoint(socketPath: string, answer: Answer, protocol: Frame = {}): Promise<{ readonly frames: Frame[] }> {
  const frames: Frame[] = []
  const sockets = new Set<Socket>()
  const transport = fakeHostTransport(socketPath)
  logicalAddress.set(transport.listenAddress, socketPath)
  const server: Server = createServer((socket) => transport.authenticate(socket, () => {
    sockets.add(socket)
    socket.once("close", () => sockets.delete(socket))
    let buffer = ""
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8")
      const newline = buffer.indexOf("\n")
      if (newline < 0) return
      const frame = JSON.parse(buffer.slice(0, newline)) as Frame
      buffer = buffer.slice(newline + 1)
      if (frame.type === "get_protocol_info") { socket.write(`${JSON.stringify({ id: frame.id, type: "response", command: frame.type, success: true, data: protocol })}\n`); return }
      frames.push(frame)
      socket.write(`${JSON.stringify({ id: frame.id, type: "response", command: frame.type, success: true, ...answer(frame) })}\n`)
    })
  }))
  const listening = once(server, "listening", { signal: testBudgetSignal("the live-surface endpoint server to listen") })
  server.listen(transport.listenAddress)
  await listening
  cleanups.push(async () => {
    const closed = once(server, "close", { signal: AbortSignal.timeout(2000) })
    for (const socket of sockets) socket.destroy()
    server.close()
    await closed
  })
  return { frames }
}

/** A host whose one listed session is `rpc-1` - the routing id EVERY host hands its first session. */
function hostWith(durableId: string, name: string, sessionPath: string): Answer {
  return (frame) => {
    switch (frame.type) {
      case "list_sessions": return { data: { sessions: [{ sessionId: "rpc-1", durableSessionId: durableId, sessionPath, cwd: process.cwd(), name, status: "open" }] } }
      case "get_state": return { data: { isStreaming: false } }
      case "prompt": return { data: { turnId: `turn-${durableId}` } }
      case "get_messages": return { data: { messages: [{ role: "assistant", content: `from ${durableId}` }] } }
      case "open_session": return { data: { sessionId: "rpc-2", state: { cwd: process.cwd() } } }
      default: return { data: {} }
    }
  }
}

function writeSessionJsonl(path: string, durableId: string, text: string): void {
  writeFileSync(path, [
    { type: "session", id: durableId, cwd: process.cwd(), timestamp: "2026-09-27T00:00:00.000Z" },
    { type: "session_info", name: "desktop-thread", timestamp: "2026-09-27T00:00:01.000Z" },
    { type: "model_change", provider: "openai", modelId: "gpt-x", timestamp: "2026-09-27T00:00:01.500Z" },
    { type: "thinking_level_change", thinkingLevel: "high", timestamp: "2026-09-27T00:00:01.600Z" },
    { type: "message", timestamp: "2026-09-27T00:00:02.000Z", message: { role: "user", content: text } },
    { type: "message", timestamp: "2026-09-27T00:00:03.000Z", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: {} }] } },
    { type: "message", timestamp: "2026-09-27T00:00:04.000Z", message: { role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: "file body" }] } },
  ].map((entry) => `${JSON.stringify(entry)}\n`).join(""))
}

type World = {
  readonly legacy: string
  readonly shard: string
  readonly dialed: string[]
  readonly statusCalls: { count: number }
  readonly run: (name: ThreadToolName, args: unknown) => Promise<ThreadToolResult>
}

function world(options: { readonly reports: () => readonly HostEndpointReport[] | undefined; readonly legacy: string; readonly shard: string; readonly now?: () => number; readonly callerWorkspaceRoot?: string; sessions?: string; warn?: (line: string) => void }): World {
  const dialed: string[] = []
  const statusCalls = { count: 0 }
  const surface = createLiveThreadSurface({} as never, {
    env: { SENPI_RPC_SOCKET: options.legacy },
    statusAll: async () => { statusCalls.count += 1; return options.reports() },
    registry: async () => [],
    connect: (path) => { dialed.push(logicalAddress.get(path) ?? path); return createConnection(path) },
    ...(options.now === undefined ? {} : { now: options.now }),
  })
  const stateDirectory = tempDir("thr-state-")
  // closed before its directory is removed: win32 cannot delete the open database
  const store = createGatewayStore({ agentDir: stateDirectory })
  cleanups.push(() => store.dispose())
  const { sessions } = options
  const tools = createThreadTools({
    host: surface, store, stateDirectory,
    ...(sessions && { sessionsDirectory: () => sessions }),
    onReadFailure: options.warn,
    callerSessionId: () => "caller",
    callerWorkspaceRoot: () => options.callerWorkspaceRoot ?? process.cwd(),
  })
  let calls = 0
  return {
    legacy: options.legacy,
    shard: options.shard,
    dialed,
    statusCalls,
    run: async (name, args) => {
      const tool = tools.find((candidate) => candidate.name === name)
      if (tool === undefined) throw new Error(`${name} is not registered`)
      calls += 1
      return (await tool.execute(`call-${calls}`, args, undefined, undefined, undefined as never)).details.result as ThreadToolResult
    },
  }
}

const report = (socket: string, reachable: boolean, sessionPaths: readonly string[] = []): HostEndpointReport => ({ socket, reachable, session_paths: sessionPaths })

describe("thread tools across host endpoints", () => {
  test("#given host status --all answering the legacy endpoint and an i-* shard with one session each #when thread_list runs #then both threads are listed, each with its own endpoint's surface", async () => {
    // given
    const dir = tempDir("thr-ep-")
    const legacy = join(dir, "rpc.sock")
    const shard = join(dir, "i-0123456789abcdef.sock")
    // Each endpoint names the engine it runs; an older host names only its package version (#14278).
    await endpoint(legacy, hostWith("dur-terminal", "terminal", join(dir, "terminal.jsonl")), { serverVersion: "5.1.79", engineVersion: "2026.11.19-3" })
    await endpoint(shard, hostWith("dur-desktop", "desktop", join(dir, "desktop.jsonl")), { serverVersion: "5.1.70" })
    const w = world({ legacy, shard, reports: () => [report(legacy, true), report(shard, true)] })

    // when
    const listed = await w.run("thread_list", { all_scope: true })

    // then
    expect(listed.kind).toBe("ok")
    const threads = (listed as Extract<ThreadToolResult, { kind: "ok"; threads: unknown }>).threads as ReadonlyArray<{ thread: string; surface?: string; status: string }>
    expect(threads.map((thread) => [thread.thread, thread.surface, thread.status]).sort()).toEqual([["dur-desktop", "desktop", "live"], ["dur-terminal", "daemon", "live"]])
    // Every row names the engine version of the host that holds it.
    const engines = Object.fromEntries((threads as ReadonlyArray<{ thread: string; engine_version?: string }>).map((thread) => [thread.thread, thread.engine_version]))
    expect(engines).toEqual({ "dur-terminal": "2026.11.19-3", "dur-desktop": "5.1.70" })
  })

  test("#given an engineVersion key that is null, not a string, or past 128 characters #when thread_list runs #then the row has no engine_version and never falls back to serverVersion, while 128 characters is kept", async () => {
    // omo-relay-spec #314: a present engineVersion key is the only source; serverVersion is read only when the key is absent.
    const atCap = "e".repeat(128)
    const cases: ReadonlyArray<readonly [Frame, Frame, string | undefined, string | undefined]> = [
      [{ serverVersion: "5.1.79", engineVersion: null }, { serverVersion: "5.1.70", engineVersion: 20261119 }, undefined, undefined],
      [{ serverVersion: "5.1.79", engineVersion: atCap }, { serverVersion: "5.1.70", engineVersion: `${atCap}x` }, atCap, undefined],
    ]
    for (const [legacyProtocol, shardProtocol, legacyEngine, shardEngine] of cases) {
      // given
      const dir = tempDir("thr-ev-")
      const legacy = join(dir, "rpc.sock")
      const shard = join(dir, "i-0123456789abcdef.sock")
      await endpoint(legacy, hostWith("dur-terminal", "terminal", join(dir, "terminal.jsonl")), legacyProtocol)
      await endpoint(shard, hostWith("dur-desktop", "desktop", join(dir, "desktop.jsonl")), shardProtocol)
      const w = world({ legacy, shard, reports: () => [report(legacy, true), report(shard, true)] })

      // when
      const listed = await w.run("thread_list", { all_scope: true })

      // then
      expect(listed.kind).toBe("ok")
      const threads = (listed as Extract<ThreadToolResult, { kind: "ok"; threads: unknown }>).threads as ReadonlyArray<{ thread: string; engine_version?: string }>
      const engines = Object.fromEntries(threads.map((thread) => [thread.thread, thread.engine_version]))
      expect(engines).toEqual({ "dur-terminal": legacyEngine, "dur-desktop": shardEngine })
    }
  })

  test("#given both endpoints hold a session routed as rpc-1 #when thread_send and thread_read target the i-* thread #then every per-session request dials the i-* socket and none reaches the legacy one", async () => {
    // given
    const dir = tempDir("thr-ep-")
    const legacy = join(dir, "rpc.sock")
    const shard = join(dir, "i-0123456789abcdef.sock")
    const legacyHost = await endpoint(legacy, hostWith("dur-terminal", "terminal", join(dir, "terminal.jsonl")))
    const shardHost = await endpoint(shard, hostWith("dur-desktop", "desktop", join(dir, "desktop.jsonl")))
    const w = world({ legacy, shard, reports: () => [report(legacy, true), report(shard, true)] })

    // when
    const sent = await w.run("thread_send", { thread: "dur-desktop", message: "hello desktop" })
    const read = await w.run("thread_read", { thread: "dur-desktop" })

    // then
    // The fake host answers the wake with nothing admitted and runs no drain, so nothing will start the message (#12486).
    expect(sent).toMatchObject({ kind: "ok", thread: "dur-desktop", delivery: { kind: "queued_offline" } })
    expect(read).toMatchObject({ kind: "ok", source: "live_host", items: [{ role: "assistant", content: JSON.stringify("from dur-desktop") }] })
    const perSession = new Set(["wake", "get_messages"])
    const shardPerSession = shardHost.frames.filter((frame) => perSession.has(String(frame.type)))
    expect(new Set(shardPerSession.map((frame) => frame.type))).toEqual(perSession)
    expect(shardPerSession.every((frame) => frame.sessionId === "rpc-1")).toBe(true)
    expect(legacyHost.frames.filter((frame) => perSession.has(String(frame.type)))).toEqual([])
    expect(w.dialed.filter((path) => path === shard).length).toBeGreaterThanOrEqual(3)
  })

  test("#given two live endpoints #when thread_create runs #then open_session is sent to the legacy socket and the created thread is its session, without the endpoint facts", async () => {
    // given
    const dir = tempDir("thr-ep-")
    const legacy = join(dir, "rpc.sock")
    const shard = join(dir, "i-0123456789abcdef.sock")
    const legacyHost = await endpoint(legacy, hostWith("dur-terminal", "terminal", join(dir, "terminal.jsonl")))
    const shardHost = await endpoint(shard, hostWith("dur-desktop", "desktop", join(dir, "desktop.jsonl")))
    const w = world({ legacy, shard, reports: () => [report(legacy, true), report(shard, true)] })

    // when
    const created = await w.run("thread_create", { name: "live-surface-endpoints-180" })

    // then
    expect(created).toMatchObject({ kind: "ok", thread: "rpc-2" })
    expect((created as { thread?: object }).thread).not.toHaveProperty("socket")
    expect(legacyHost.frames.some((frame) => frame.type === "open_session")).toBe(true)
    expect(shardHost.frames.some((frame) => frame.type === "open_session")).toBe(false)
  })

  test("#given a desktop thread with no project, working in its own scratch folder, and an engine started in the user's home #when it runs thread_create with no cwd and no alias #then the child opens in the caller's folder, not the engine's", async () => {
    // given: the desktop backs a thread with no project with a folder of its own under its scratch root, and its
    // engine runs from the user's home. The engine opens a session with no cwd in its own folder
    // (`command.cwd ?? host.defaults.cwd`), which is where the packaged-app QA child landed.
    const dir = tempDir("thr-ep-")
    const legacy = join(dir, "rpc.sock")
    const shard = join(dir, "i-0123456789abcdef.sock")
    const engineHome = join(dir, "home")
    const scratchFolder = join(engineHome, ".omo", "desktop", "scratch", "2026-11-11-qa-thread-chip-check-use-01a1ca0d")
    mkdirSync(scratchFolder, { recursive: true })
    const terminal = hostWith("dur-terminal", "terminal", join(dir, "terminal.jsonl"))
    const legacyHost = await endpoint(legacy, (frame) => frame.type === "open_session"
      ? { data: { sessionId: "rpc-2", state: { cwd: typeof frame.cwd === "string" ? frame.cwd : engineHome } } }
      : terminal(frame))
    await endpoint(shard, hostWith("dur-desktop", "desktop", join(dir, "desktop.jsonl")))
    const w = world({ legacy, shard, reports: () => [report(legacy, true), report(shard, true)], callerWorkspaceRoot: scratchFolder })

    // when
    const created = await w.run("thread_create", { name: "QA chip check" })

    // then
    expect(legacyHost.frames.filter((frame) => frame.type === "open_session").map((frame) => frame.cwd)).toEqual([scratchFolder])
    expect(created).toMatchObject({ kind: "ok", cwd: scratchFolder })
  })

  test("#given the i-* endpoint stopped answering after it claimed a session file #when the tools run #then its thread comes from disk with error_note, reads from JSONL, and the legacy thread still takes sends", async () => {
    // given: the shard's socket path names nothing, its claimed session file survives
    const dir = tempDir("thr-ep-")
    const legacy = join(dir, "rpc.sock")
    const shard = join(dir, "i-0123456789abcdef.sock")
    const desktopJsonl = join(dir, "desktop.jsonl")
    writeSessionJsonl(desktopJsonl, "dur-desktop", "hello from disk")
    const legacyHost = await endpoint(legacy, hostWith("dur-terminal", "terminal", join(dir, "terminal.jsonl")))
    const w = world({ legacy, shard, reports: () => [report(legacy, true), report(shard, false, [desktopJsonl])] })

    // when
    const listed = await w.run("thread_list", { all_scope: true })
    const read = await w.run("thread_read", { thread: "dur-desktop" })
    const sent = await w.run("thread_send", { thread: "dur-terminal", message: "still here" })

    // then
    const threads = (listed as Extract<ThreadToolResult, { kind: "ok"; threads: unknown }>).threads as ReadonlyArray<{ thread: string; status: string; surface?: string; error_note?: string }>
    const desktop = threads.find((thread) => thread.thread === "dur-desktop")
    expect(desktop).toMatchObject({ status: "resumable", surface: "desktop", error_note: "dead" })
    expect(threads.find((thread) => thread.thread === "dur-terminal")).toMatchObject({ status: "live", surface: "daemon" })
    expect(read).toMatchObject({ kind: "ok", source: "session_jsonl", source_incomplete: true, error_note: "dead" })
    expect((read as { items: ReadonlyArray<{ seq: number; role: string; content: string }> }).items).toEqual([
      { seq: 1, role: "user", content: JSON.stringify("hello from disk") },
      { seq: 2, role: "assistant", content: JSON.stringify([{ type: "toolCall", id: "c1", name: "read", arguments: {} }]) },
      { seq: 3, role: "tool", content: JSON.stringify([{ type: "text", text: "file body" }]) },
    ])
    expect(sent).toMatchObject({ kind: "ok", thread: "dur-terminal" })
    expect(legacyHost.frames.some((frame) => frame.type === "wake")).toBe(true)
    expect(w.dialed).not.toContain(shard)
  })

  test("#given a dead endpoint's session file longer than one byte window #when thread_read follows next_cursor #then the JSONL fallback pages from the newest message back to the start", async () => {
    // given
    const dir = tempDir("thr-ep-")
    const legacy = join(dir, "rpc.sock")
    const shard = join(dir, "i-0123456789abcdef.sock")
    const desktopJsonl = join(dir, "desktop.jsonl")
    const texts = Array.from({ length: 12 }, (_, index) => `m${index}:${"x".repeat(200)}`)
    writeFileSync(desktopJsonl, [
      { type: "session", id: "dur-desktop", cwd: process.cwd(), timestamp: "2026-09-27T00:00:00.000Z" },
      ...texts.map((text, index) => ({ type: "message", timestamp: `2026-09-27T00:01:${String(index).padStart(2, "0")}.000Z`, message: { role: "user", content: text } })),
    ].map((entry) => `${JSON.stringify(entry)}\n`).join(""))
    await endpoint(legacy, hostWith("dur-terminal", "terminal", join(dir, "terminal.jsonl")))
    const w = world({ legacy, shard, reports: () => [report(legacy, true), report(shard, false, [desktopJsonl])] })

    // when
    const pages: string[][] = []
    let reads = 0
    let cursor: string | undefined
    do {
      const page = await w.run("thread_read", { thread: "dur-desktop", max_bytes: 1000, ...(cursor === undefined ? {} : { cursor }) })
      expect(page).toMatchObject({ kind: "ok", source: "session_jsonl" })
      reads += 1
      pages.push((page as { items: ReadonlyArray<{ content: string }> }).items.map((item) => item.content))
      cursor = (page as { next_cursor?: string }).next_cursor
    } while (cursor !== undefined && reads < 20)

    // then
    expect(reads).toBeGreaterThan(1)
    expect(pages[0]?.at(-1)).toBe(JSON.stringify(texts.at(-1)))
    expect(pages.reverse().flat()).toEqual(texts.map((text) => JSON.stringify(text)))
  })

  test("#given the legacy endpoint stopped answering after it claimed a session file #when thread_list and thread_read run #then its thread is listed from disk as resumable on the legacy socket and reads from JSONL, while the live i-* thread stays live", async () => {
    // given: the legacy socket path names nothing; host status --all still reports its claim
    const dir = tempDir("thr-ep-")
    const legacy = join(dir, "rpc.sock")
    const shard = join(dir, "i-0123456789abcdef.sock")
    const terminalJsonl = join(dir, "terminal.jsonl")
    writeSessionJsonl(terminalJsonl, "dur-terminal", "hello from the legacy host")
    await endpoint(shard, hostWith("dur-desktop", "desktop", join(dir, "desktop.jsonl")))
    const w = world({ legacy, shard, reports: () => [report(legacy, false, [terminalJsonl]), report(shard, true)] })

    // when
    const listed = await w.run("thread_list", { all_scope: true })
    const read = await w.run("thread_read", { thread: "dur-terminal" })

    // then
    const threads = (listed as Extract<ThreadToolResult, { kind: "ok"; threads: unknown }>).threads as ReadonlyArray<{ thread: string; status: string; surface?: string; error_note?: string }>
    expect(threads.find((thread) => thread.thread === "dur-terminal")).toMatchObject({ status: "resumable", surface: "daemon", error_note: "dead" })
    expect(threads.find((thread) => thread.thread === "dur-desktop")).toMatchObject({ status: "live", surface: "desktop" })
    expect(read).toMatchObject({ kind: "ok", source: "session_jsonl", items: [{ seq: 1, role: "user", content: JSON.stringify("hello from the legacy host") }, expect.anything(), expect.anything()] })
  })

  test("#given thread tools listing and acting on both endpoints #when the frames are inspected #then every list_sessions is an observing read and no request that acts on a session is", async () => {
    // given
    const dir = tempDir("thr-ep-")
    const legacy = join(dir, "rpc.sock")
    const shard = join(dir, "i-0123456789abcdef.sock")
    const legacyHost = await endpoint(legacy, hostWith("dur-terminal", "terminal", join(dir, "terminal.jsonl")))
    const shardHost = await endpoint(shard, hostWith("dur-desktop", "desktop", join(dir, "desktop.jsonl")))
    const w = world({ legacy, shard, reports: () => [report(legacy, true), report(shard, true)] })

    // when
    await w.run("thread_list", { all_scope: true })
    await w.run("thread_send", { thread: "dur-desktop", message: "hello" })
    await w.run("thread_create", { name: "fresh" })

    // then
    const frames = [...legacyHost.frames, ...shardHost.frames]
    const listings = frames.filter((frame) => frame.type === "list_sessions")
    const acting = frames.filter((frame) => frame.type !== "list_sessions")
    expect(listings.length).toBeGreaterThanOrEqual(4)
    expect(listings.every((frame) => frame.observe === true)).toBe(true)
    expect(acting.map((frame) => frame.type)).toEqual(expect.arrayContaining(["wake", "open_session", "set_session_name"]))
    expect(acting.some((frame) => "observe" in frame)).toBe(false)
  })

  test("#given a p-* shard that lists its task child only to a list_sessions asking include_workers #when the tools address the child by id and by name #then it is listed as a live child thread, read from its host and sent to, never not_found (#16026)", async () => {
    // given
    const dir = tempDir("thr-ep-")
    const legacy = join(dir, "rpc.sock")
    const shard = join(dir, "p-0123456789abcdef.sock")
    await endpoint(legacy, hostWith("dur-terminal", "terminal", join(dir, "terminal.jsonl")))
    // The engine hides worker rows (every task child) unless a listing asks for them.
    const child = { sessionId: "rpc-2", durableSessionId: "dur-child", sessionPath: join(dir, "child.jsonl"), cwd: process.cwd(), name: "task-child", kind: "worker", status: "open" }
    const parent = hostWith("dur-parent", "parent", join(dir, "parent.jsonl"))
    const shardHost = await endpoint(shard, (frame) => {
      if (frame.type !== "list_sessions") return frame.type === "get_messages" && frame.sessionId === "rpc-2" ? { data: { messages: [{ role: "assistant", content: "from dur-child" }] } } : parent(frame)
      const listed = parent(frame) as { data: { sessions: unknown[] } }
      return { data: { sessions: frame.include_workers === true ? [...listed.data.sessions, child] : listed.data.sessions } }
    })
    const w = world({ legacy, shard, reports: () => [report(legacy, true), report(shard, true)] })

    // when
    const listed = await w.run("thread_list", { all_scope: true })
    const read = await w.run("thread_read", { thread: "dur-child" })
    const byId = await w.run("thread_send", { thread: "dur-child", message: "to the child by id" })
    const byName = await w.run("thread_send", { thread: "task-child", message: "to the child by name" })

    // then
    const threads = (listed as Extract<ThreadToolResult, { kind: "ok"; threads: unknown }>).threads as ReadonlyArray<{ thread: string; surface?: string; status: string }>
    expect(threads.find((thread) => thread.thread === "dur-child")).toMatchObject({ surface: "child", status: "live" })
    expect(read).toMatchObject({ kind: "ok", source: "live_host", items: [{ role: "assistant", content: JSON.stringify("from dur-child") }] })
    expect(byId).toMatchObject({ kind: "ok", thread: "dur-child" })
    expect(byName).toMatchObject({ kind: "ok", thread: "dur-child" })
    expect(shardHost.frames.filter((frame) => frame.type === "wake").every((frame) => frame.sessionId === "rpc-2")).toBe(true)
  })

  test("#given an engine that cannot enumerate and no legacy socket #when any tool runs #then it answers host_unavailable as data, except a send, for which nothing live is the offline case and an unknown target is not_found", async () => {
    // given
    const dir = tempDir("thr-ep-")
    const legacy = join(dir, "rpc.sock")
    const w = world({ legacy, shard: join(dir, "unused.sock"), reports: () => undefined })

    // when
    const results = [
      await w.run("thread_list", {}),
      await w.run("thread_create", { name: "live-surface-endpoints-330" }),
      await w.run("thread_read", { thread: "anything" }),
    ]
    const sent = await w.run("thread_send", { thread: "anything", message: "x" })

    // then
    for (const result of results) expect(result).toMatchObject({ kind: "error", error: { code: "host_unavailable" } })
    expect(sent).toMatchObject({ kind: "error", error: { code: "not_found" } })
    expect(w.dialed).toEqual([])
  })

  test("#given an engine that cannot enumerate but a live legacy socket #when thread_list runs #then the legacy endpoint alone answers, as before enumeration existed", async () => {
    // given
    const dir = tempDir("thr-ep-")
    const legacy = join(dir, "rpc.sock")
    await endpoint(legacy, hostWith("dur-terminal", "terminal", join(dir, "terminal.jsonl")))
    const w = world({ legacy, shard: join(dir, "unused.sock"), reports: () => undefined })

    // when
    const listed = await w.run("thread_list", { all_scope: true })

    // then
    expect(listed).toMatchObject({ kind: "ok", threads: [{ thread: "dur-terminal", surface: "daemon" }] })
  })

  test("#given repeated calls #when they land inside and then past the cache window #then host status --all runs once per window", async () => {
    // given
    const dir = tempDir("thr-ep-")
    const legacy = join(dir, "rpc.sock")
    await endpoint(legacy, hostWith("dur-terminal", "terminal", join(dir, "terminal.jsonl")))
    let clock = 1_000
    const w = world({ legacy, shard: join(dir, "unused.sock"), reports: () => [report(legacy, true)], now: () => clock })

    // when
    await w.run("thread_list", {})
    clock += HOST_ENDPOINTS_CACHE_TTL_MS - 1
    await w.run("thread_list", {})
    const withinWindow = w.statusCalls.count
    clock += 1
    await w.run("thread_list", {})

    // then
    expect(withinWindow).toBe(1)
    expect(w.statusCalls.count).toBe(2)
  })
})

describe("host status --all parsing", () => {
  test("#given the engine's --all line #when parsed #then every addressable endpoint keeps its socket, reachability, and the session files its rows and claims name", () => {
    const line = JSON.stringify({
      endpoints: [
        { socket: "/a/rpc/rpc.sock", reachable: true, shard: null, session_rows: [{ id: "rpc-1", kind: "interactive", session_path: "/s/one.jsonl", attachments: 1, context: null }], claims: [] },
        { socket: "/a/rpc/shards/i-0123456789abcdef.sock", reachable: false, shard: { kind: "i", key: "0123456789abcdef" }, session_rows: [], claims: [{ session_path: "/s/two.jsonl", owner_pid: 1, instance_id: "x", generation: null, attached: null, live: false }] },
        { socket: null, reachable: false, shard: null, session_rows: [], claims: [] },
      ],
    })
    expect(parseHostStatusAll(`${line}\n`)).toEqual([
      { socket: "/a/rpc/rpc.sock", reachable: true, session_paths: ["/s/one.jsonl"] },
      { socket: "/a/rpc/shards/i-0123456789abcdef.sock", reachable: false, session_paths: ["/s/two.jsonl"] },
      { socket: null, reachable: false, session_paths: [] },
    ])
  })

  test("#given a pre-release engine's usage error #when parsed #then enumeration is unavailable", () => {
    expect(parseHostStatusAll("")).toBeUndefined()
    expect(parseHostStatusAll(undefined)).toBeUndefined()
    expect(parseHostStatusAll(`${JSON.stringify({ action: "error", reason: "host_error" })}\n`)).toBeUndefined()
  })
})

describe("local thread reads (#16630)", () => {
  async function peer(answer: Answer, fields: Frame = {}, size = 0) {
    const dir = tempDir("thr-read-")
    const legacy = join(dir, "rpc.sock")
    const sessions = join(dir, "sessions")
    mkdirSync(sessions)
    const path = join(sessions, "peer.jsonl")
    writeSessionJsonl(path, "dur-peer", "small")
    if (size) truncateSync(path, size)
    const base = hostWith("dur-peer", "peer", path)
    const { frames } = await endpoint(
      legacy,
      (frame) => {
        if (frame.type === "list_sessions")
          return {
            data: {
              sessions: [
                {
                  sessionId: "rpc-1",
                  durableSessionId: "dur-peer",
                  sessionPath: path,
                  cwd: process.cwd(),
                  status: "open",
                  activity: "idle",
                  ...fields,
                },
              ],
            },
          }
        if (frame.type === "get_state") return base(frame)
        return answer(frame)
      },
      { capabilities: ["session_row_hold", "attach_session"] },
    )
    const logs: string[] = []
    const { run } = world({ legacy, shard: legacy, reports: () => [], sessions, warn: (line) => logs.push(line) })
    return {
      sessions,
      logs,
      frames,
      run,
      read: (args: Frame = {}) => run("thread_read", { thread: "dur-peer", limit: 1, ...args }),
    }
  }

  test("a large live read asks its holder for one projected page without attaching", async () => {
    const { read, frames } = await peer(
      (frame) =>
        frame.type === "read_extension_state"
          ? {
              data: {
                kind: "ok",
                messages: [{ role: "user", content: "latest" }],
                truncated: false,
                next_cursor: null,
              },
            }
          : { success: false, error: "response_too_large" },
      {},
      72 * 1024 * 1024,
    )
    expect(await read()).toMatchObject({ kind: "ok", source: "live_host", items: [{ content: '"latest"' }] })
    expect(frames.map((frame) => frame.type)).toEqual(["list_sessions", "read_extension_state", "get_state"])
    expect(frames[1]).toMatchObject({ observe: true, sessionId: "rpc-1", data: { window: 1 } })
  })

  test("an active holder wins over a dormant copy of the same thread", async () => {
    const dir = tempDir("thr-active-")
    const legacy = join(dir, "rpc.sock")
    const shard = join(dir, "i-0123456789abcdef.sock")
    const path = join(dir, "session.jsonl")
    const stale = await endpoint(legacy, () => ({
      data: {
        sessions: [
          {
            sessionId: "rpc-1",
            durableSessionId: "dur-peer",
            sessionPath: path,
            cwd: process.cwd(),
            status: "open",
            dormant: true,
          },
        ],
      },
    }))
    await endpoint(shard, hostWith("dur-peer", "peer", path))
    const { run } = world({ legacy, shard, reports: () => [report(legacy, true), report(shard, true)] })
    expect(await run("thread_list", { all_scope: true })).toMatchObject({
      threads: [{ thread: "dur-peer", status: "live" }],
    })
    expect(await run("thread_read", { thread: "dur-peer", limit: 1 })).toMatchObject({
      kind: "ok",
      source: "live_host",
    })
    expect(stale.frames.every((frame) => frame.type === "list_sessions")).toBe(true)
  })

  test("an old host with a huge transcript never falls back to an unbounded read", async () => {
    const { read, frames } = await peer(
      () => ({ success: false, errorCode: "unknown_observable_request" }),
      {},
      72 * 1024 * 1024,
    )
    expect(await read()).toMatchObject({
      kind: "error",
      error: { code: "message_too_large", details: { reason: "transcript_too_large" } },
    })
    expect(await read({ limit: undefined, from_start: true })).toMatchObject({
      kind: "error",
      error: { code: "message_too_large" },
    })
    expect(frames.some((frame) => frame.type === "get_messages")).toBe(false)
  })

  test.each([
    ["unknown_session", "host_unavailable", "unknown_session"],
    ["session_busy_lifecycle", "overloaded", "session_busy_lifecycle"],
    ["host_overloaded", "overloaded", "host_overloaded"],
    ["response_too_large", "message_too_large", "transcript_too_large"],
    ["request_timeout", "host_unavailable", "request_timeout"],
    ["internal_error", "host_unavailable", "host_read_failed"],
  ])("a host refusal %s is classified and logged without echoing its payload", async (errorCode, code, reason) => {
    const { read, logs } = await peer(() => ({ success: false, errorCode, error: "private diagnostic" }))
    const result = await read()
    expect(result).toMatchObject({ kind: "error", error: { code, details: { reason } } })
    expect(JSON.stringify(result)).not.toContain("private diagnostic")
    expect(logs.join(" ")).toContain("dur-peer")
    expect(logs.join(" ")).toContain(reason)
  })

  test("forward reads of a parked large thread never load the whole file", async () => {
    const { read } = await peer(() => ({}), { dormant: true }, 72 * 1024 * 1024)
    expect(await read({ from_start: true, limit: undefined })).toMatchObject({
      error: { code: "message_too_large", details: { reason: "transcript_too_large" } },
    })
  })

  test("a dormant row is resumable and reads its file without loading the session", async () => {
    const { run, read, frames } = await peer(() => ({ success: false, error: "unknown_session" }), { dormant: true })
    expect(await run("thread_list", { all_scope: true })).toMatchObject({
      threads: [{ thread: "dur-peer", status: "resumable", state: "inactive", liveness: { kind: "not_running" } }],
    })
    expect(await read()).toMatchObject({ kind: "ok", source: "session_jsonl", state: "inactive" })
    expect(frames.every((frame) => frame.type === "list_sessions")).toBe(true)
  })

  test("an unreadable host reply is a classified failure with no host payload in the log", async () => {
    const { read, logs } = await peer(() => ({ data: { private: "not a transcript" } }))
    expect(await read()).toMatchObject({ error: { code: "host_unavailable", details: { reason: "host_read_failed" } } })
    expect(logs).toEqual(['thread_read "dur-peer" host_read_failed'])
  })

  test("a retirement mark wins over a stale open row on list and read", async () => {
    const { run, sessions, read, frames } = await peer(() => ({ success: false, error: "unknown_session" }))
    retireThread(sessions, "dur-peer", { retired_at: Date.now() })
    expect(await read()).toMatchObject({
      kind: "error",
      error: { code: "target_retired", details: { reason: "target_retired" } },
    })
    expect(await run("thread_list", { all_scope: true })).toMatchObject({ threads: [] })
    expect(frames.every((frame) => frame.type === "list_sessions")).toBe(true)
  })
})
