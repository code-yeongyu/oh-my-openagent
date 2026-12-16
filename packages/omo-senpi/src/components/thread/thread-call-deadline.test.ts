import { afterEach, expect, jest, test } from "bun:test"
import { EventEmitter } from "node:events"
import type { Socket } from "node:net"
import { TOOL_CALL_BUDGET_MS } from "../call-budget/call-deadline"
import { createLiveThreadSurface } from "./live-surface"
import { createRemoteThreadFixture } from "./thread-remote-fixture"

// #15636 / #9451: one tool call has one deadline and one abort signal, and both reach every socket leg it opens on this
// device. The host here accepts each connection and never answers (a SIGSTOPped shared host). Time is virtual: each
// dialed connection is driven forward on Bun's fake clock until it closes; nothing waits on the wall clock.

const { surface, cleanup } = createRemoteThreadFixture()
afterEach(async () => {
  jest.useRealTimers()
  await cleanup()
})

const STEP_MS = 250
const GIVE_UP_MS = TOOL_CALL_BUDGET_MS * 4

type SilentSocket = EventEmitter & { destroyed: boolean; readonly frames: string[] }

/** The caller's own terminal: it answers at once, so the listing succeeds and the create goes on to the silent host. */
const TERMINAL = "/synthetic/t-0123456789abcdef.sock"

function answeringTerminal(): Socket {
  const socket = Object.assign(new EventEmitter(), {
    destroy() {},
    write(line: string | Uint8Array) {
      if (typeof line !== "string") return true
      const { type, id } = JSON.parse(line) as { type: string; id: string }
      const data = type === "list_sessions" ? { sessions: [] } : {}
      queueMicrotask(() =>
        socket.emit("data", Buffer.from(JSON.stringify({ id, type: "response", success: true, data }) + "\n")),
      )
      return true
    },
  })
  queueMicrotask(() => socket.emit("connect"))
  return socket as unknown as Socket
}

function silentHost() {
  const dialed: SilentSocket[] = []
  let notify: () => void = () => {}
  const connect = (path: string) => {
    if (path === TERMINAL) return answeringTerminal()
    const socket = Object.assign(new EventEmitter(), {
      destroyed: false,
      frames: [] as string[],
      destroy() {
        socket.destroyed = true
      },
      write(line: string | Uint8Array) {
        if (typeof line === "string") socket.frames.push((JSON.parse(line) as { type: string }).type)
        return true
      },
    })
    queueMicrotask(() => socket.emit("connect"))
    dialed.push(socket)
    notify()
    return socket as unknown as Socket
  }
  const nextDial = (seen: number) =>
    new Promise<void>((resolve) => {
      notify = resolve
      if (dialed.length > seen) resolve()
    })
  return { connect, dialed, nextDial }
}

/**
 * Runs `call` on the fake clock: each connection it dials is driven forward in STEP_MS steps until it is closed, and
 * the virtual time that took is summed. Answers the call's result and the virtual time it held its caller.
 */
async function onVirtualClock<T>(
  silent: ReturnType<typeof silentHost>,
  call: () => Promise<T>,
  onDial?: (socket: SilentSocket, elapsedMs: number) => void,
): Promise<{ readonly result: T; readonly elapsedMs: number }> {
  let elapsedMs = 0
  let settled: { readonly result: T } | undefined
  const running = call().then((result) => {
    settled = { result }
  })
  for (let driven = 0; settled === undefined; driven += 1) {
    await Promise.race([running, silent.nextDial(driven)])
    if (settled !== undefined) break
    const socket = silent.dialed[driven]
    if (socket === undefined) throw new Error("no connection was dialed")
    onDial?.(socket, elapsedMs)
    while (!socket.destroyed && elapsedMs < GIVE_UP_MS) {
      jest.advanceTimersByTime(STEP_MS)
      elapsedMs += STEP_MS
      await Promise.resolve()
    }
    if (!socket.destroyed) throw new Error(`a connection was still open after ${elapsedMs} ms of virtual time`)
  }
  return { result: settled.result, elapsedMs }
}

function liveHostSurface(silent: ReturnType<typeof silentHost>) {
  const live = createLiveThreadSurface(undefined, {
    socket: "/synthetic/rpc.sock",
    // The fake dials unix-style paths; on win32 the surface would resolve a named pipe from `<socket>.secret` instead.
    platform: "linux",
    exists: () => true,
    registry: async () => [
      {
        socket: TERMINAL,
        dir: "/synthetic/terminal",
        identity: {} as never,
        endpoint_kind: "tui",
        registry_version: 2,
      },
    ],
    readSecret: () => Buffer.alloc(32),
    connect: silent.connect,
  })
  const fixture = surface(undefined)
  Object.assign(fixture.host, live)
  return fixture
}

test("#given this device's thread host accepts connections and never answers #when thread_create runs #then it answers device_unavailable within the call's budget and opens nothing (#15636)", async () => {
  jest.useFakeTimers()
  const silent = silentHost()
  const { run } = liveHostSurface(silent)
  const { result, elapsedMs } = await onVirtualClock(silent, () => run("thread_create", { name: "x" }))
  expect({ result, withinBudget: elapsedMs <= TOOL_CALL_BUDGET_MS }).toMatchObject({
    result: { kind: "error", error: { code: "device_unavailable" } },
    withinBudget: true,
  })
  expect(silent.dialed.flatMap((socket) => socket.frames)).not.toContain("open_session")
})

test("#given a thread_create waiting on a host that never answers #when its caller aborts #then the open connection closes at once and the call answers cancelled (#9451)", async () => {
  jest.useFakeTimers()
  const silent = silentHost()
  const { run } = liveHostSurface(silent)
  const controller = new AbortController()
  const closedAtAbort: boolean[] = []
  const { result } = await onVirtualClock(
    silent,
    () => run("thread_create", { name: "x" }, controller.signal),
    (socket) => {
      controller.abort()
      closedAtAbort.push(socket.destroyed)
    },
  )
  expect({ result, closedAtAbort }).toMatchObject({
    result: { kind: "error", error: { code: "cancelled" } },
    closedAtAbort: [true],
  })
})
