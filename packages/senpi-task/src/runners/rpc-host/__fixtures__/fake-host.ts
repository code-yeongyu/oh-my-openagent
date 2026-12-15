import { mkdtempSync, rmSync } from "node:fs"
import { createServer, type Server, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { SenpiHostProtocolInfo } from "../../../lazy/senpi-barrel"
import { FakeSessionTable, type FakeDrainedSession, type FakeHostSession } from "./fake-host-sessions"
import { fakeProtocolInfo, probeFakeHost, type FakeHostIdentityOptions } from "./fake-host-probe"
import { fakeHostTransport, type FakeHostTransport } from "./fake-host-transport"
import { FakeInputAdmissions } from "./fake-input-admissions"
import {
  handleWireLine,
  writeFrame,
  type FakeHostCommand,
  type FakeHostOpenFailure,
  type FakeHostWarmAnswer,
} from "./fake-host-wire"

/**
 * In-process unix-socket JSONL daemon: enough of the senpi multi-session wire for a child session
 * client, a lifecycle probe and a two-parent integration suite. The wire lives in `fake-host-wire`
 * and the session rules in `fake-host-sessions`; THIS module owns the listener, the identity a
 * generation answers with, and the four things a machine-wide daemon does to its children - it
 * parks a session, holds a path while it drains, hands its socket to a newer generation, and dies.
 */

export type { FakeHostCommand, FakeHostOpenFailure, FakeHostWarmAnswer } from "./fake-host-wire"
export type { FakeHostSession } from "./fake-host-sessions"

export interface FakeHostOptions extends FakeHostIdentityOptions {
  readonly openFailure?: FakeHostOpenFailure
  /** Refuse open_session for a path whose directory does not exist, as the real host does. */
  readonly enforceSessionDir?: boolean
  /** Write a real JSONL transcript per session path, as a daemon owning that file would. */
  readonly transcripts?: boolean
  /** What a draining generation tells a client to wait before retrying a held path. */
  readonly drainRetryAfterMs?: number
  /** The `warm` answer; a current engine's `warmed` by default. */
  readonly warm?: FakeHostWarmAnswer
  /** Listen at this path (a shard socket a suite resolved) instead of a private temp one. */
  readonly socketPath?: string
  /**
   * Give every session a real long-running process (a child's polling loop) that lives until the
   * session ends on the host - closed, dropped unretained, or the host itself dying.
   */
  readonly sessionProcesses?: boolean
  /** How a connection authenticates; the engine's own transport contract by default. */
  readonly transport?: (socketPath: string) => FakeHostTransport
}

export interface FakeHost {
  readonly admissions: FakeInputAdmissions
  readonly socketPath: string
  readonly commands: readonly FakeHostCommand[]
  readonly connections: number
  /** The identity this generation answers `get_protocol_info` with; it rotates on `handoff`. */
  readonly instanceId: string
  sessions(): readonly FakeHostSession[]
  /** How many connections ever held this session path at once - one JSONL writer reads as 1. */
  peakAttachments(sessionPath: string): number
  probeProtocolInfo(): Promise<SenpiHostProtocolInfo | undefined>
  failOpen(failure: FakeHostOpenFailure | undefined): void
  /** Record the named command but never answer it - the caller's request stays in flight. */
  withholdReply(type: string): void
  /** Answer the named command again from now on; a reply already withheld stays unanswered. */
  allowReply(type: string): void
  /** Queue the named command's replies until the returned release is called; release sends them all, in order. */
  holdReply(type: string): () => void
  /** Refuse the named command with this error from now on; `undefined` answers it normally again. */
  failReply(type: string, error: string | undefined): void
  requestUi(routingId: string, request: Readonly<Record<string, unknown>>): void
  emitRecord(routingId: string, record: Readonly<Record<string, unknown>>): void
  /** What the session's `get_state` reports as the engine's SessionLifecycle; `undefined` reports none. */
  setLifecycle(routingId: string, lifecycle: unknown): void
  /** The host loop stalled: a connection-level notice every attached client sees. */
  stall(driftMs: number): void
  /** Finish the turn in flight with an assistant answer, exactly as a real session would. */
  completeTurn(routingId: string, text: string): void
  /**
   * The host-side abort of a turn in flight (a user escape, a forced stop, a replaced session): the transcript
   * gains the aborted assistant row and the session goes idle, exactly as the real host leaves it. `abortCause`
   * names a cause the host reported (senpi's `abortCause`).
   */
  abortTurn(routingId: string, text?: string, abortCause?: Readonly<Record<string, unknown>>): void
  evict(sessionPath: string): void
  closeSession(routingId: string, reason: string): void
  holdPath(sessionPath: string, ownerInstanceId: string): void
  releasePath(sessionPath: string): void
  /** A newer generation takes the socket: sessions park, their paths drain, the instance rotates. */
  handoff(nextInstanceId?: string): void
  /** Destroy every client connection while every session stays open on the host (a stall cut). */
  cutConnections(): void
  crash(): void
  restart(): Promise<void>
  /** Subscribe before triggering; resolves on the `count`th future command of this type. */
  waitForCommand(type: string, count?: number): Promise<FakeHostCommand>
  /** Resolve when exactly `count` connections are open - a detach observed, never polled for. */
  waitForConnections(count: number): Promise<void>
  stop(): Promise<void>
}

export async function startFakeHost(options: FakeHostOptions = {}): Promise<FakeHost> {
  const dir = mkdtempSync(join(tmpdir(), "dh-fake-"))
  // The logical socket path on every platform; on win32 the transport derives the named pipe and
  // the secret from it, exactly as the engine's client does, so the same session logic runs there.
  const socketPath = options.socketPath ?? join(dir, "rpc.sock")
  // Derived inside `listen` so a restart never re-binds the address its predecessor may still hold.
  // On win32 the pipe instance can outlive `server.close()` while a client handle lingers, so one
  // fixed derivation makes restart race itself with EADDRINUSE. Re-deriving also rotates
  // `<path>.secret`, which is how the real host behaves and how clients already resolve the address.
  const drainRetryAfterMs = options.drainRetryAfterMs ?? 2_000
  const table = new FakeSessionTable({
    transcripts: options.transcripts === true,
    sessionProcesses: options.sessionProcesses === true,
  })
  const admissions = new FakeInputAdmissions()
  const commands: FakeHostCommand[] = []
  const waiters: Array<{
    readonly type: string
    remaining: number
    readonly resolve: (command: FakeHostCommand) => void
  }> = []
  const sockets = new Set<Socket>()
  const connectionWaiters: Array<{ readonly count: number; readonly resolve: () => void }> = []
  const withheld = new Set<string>()
  const held = new Map<string, Array<() => void>>()
  const failed = new Map<string, string>()
  let identity = fakeProtocolInfo(options)
  let generation = typeof identity.generation === "number" ? identity.generation : 1
  let openFailure = options.openFailure

  const record = (command: FakeHostCommand): void => {
    commands.push(command)
    for (let index = waiters.length - 1; index >= 0; index--) {
      const waiter = waiters[index]
      if (waiter === undefined || waiter.type !== command.type) continue
      if (--waiter.remaining > 0) continue
      waiters.splice(index, 1)
      waiter.resolve(command)
    }
  }

  const ports = {
    table,
    admissions,
    warm: options.warm ?? { state: "warmed" as const },
    identity: () => identity,
    openFailure: () => openFailure,
    enforceSessionDir: options.enforceSessionDir === true,
    withheld,
    held,
    failed,
    record,
  }

  const settleConnectionWaiters = (): void => {
    for (let index = connectionWaiters.length - 1; index >= 0; index--) {
      const waiter = connectionWaiters[index]
      if (waiter === undefined || waiter.count !== sockets.size) continue
      connectionWaiters.splice(index, 1)
      waiter.resolve()
    }
  }

  const listen = async () => {
    const transport = (options.transport ?? ((path) => fakeHostTransport(path, process.platform, true)))(socketPath)
    // Every connection this listener accepted, authenticated or not: on win32 a connection still waiting for its
    // secret is not in `sockets` yet, and closing must end it too or server.close() waits on whatever its client
    // does next (#14906). A Windows connection belongs to this listener before its handshake completes (#9955).
    const accepted = new Set<Socket>()
    const drop = () => {
      for (const socket of [...accepted]) socket.destroy()
    }
    let closing = false
    const server: Server = createServer((socket) => {
      accepted.add(socket)
      socket.on("error", () => undefined)
      socket.on("close", () => {
        accepted.delete(socket)
        sockets.delete(socket)
        table.detach(socket)
        settleConnectionWaiters()
      })
      if (closing) {
        socket.destroy()
        return
      }
      transport.authenticate(socket, () => {
        if (closing || socket.destroyed) {
          socket.destroy()
          return
        }
        sockets.add(socket)
        settleConnectionWaiters()
        let buffer = ""
        socket.setEncoding("utf8")
        socket.on("data", (chunk: string) => {
          buffer += chunk
          for (;;) {
            const newline = buffer.indexOf("\n")
            if (newline === -1) break
            const line = buffer.slice(0, newline).trim()
            buffer = buffer.slice(newline + 1)
            if (line) handleWireLine(ports, socket, line)
          }
        })
      })
    })
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(transport.listenAddress, () => {
        server.off("error", reject)
        resolve()
      })
    })
    let closed: Promise<void> | undefined
    return {
      publish: transport.publish,
      drop,
      close: () =>
        (closed ??= new Promise<void>((resolve) => {
          closing = true
          server.close(() => resolve())
          drop()
        })),
    }
  }
  let listener = await listen()
  listener.publish?.()

  // The routing tag goes FIRST so a payload may carry a foreign `sessionId` on purpose - that is
  // how a suite proves a client drops records addressed to another session.
  const sendTo = (routingId: string, payload: Readonly<Record<string, unknown>>): void => {
    for (const socket of table.attachmentsOf(routingId)) writeFrame(socket, { sessionId: routingId, ...payload })
  }

  /** Tell a session that already left the live table: its former attachments are the audience. */
  const notifyDrained = (session: FakeDrainedSession, payload: Readonly<Record<string, unknown>>): void => {
    for (const socket of session.attachments) writeFrame(socket, { sessionId: session.routingId, ...payload })
  }

  /** A drain closes its connections gracefully, so the records it just wrote still arrive. */
  const endConnections = (): void => {
    for (const socket of [...sockets]) socket.end()
  }

  return {
    socketPath,
    admissions,
    commands,
    get connections() {
      return sockets.size
    },
    get instanceId() {
      return String(identity.instanceId)
    },
    sessions: () => table.view(),
    peakAttachments: (sessionPath) => table.peakAttachments(sessionPath),
    probeProtocolInfo: () => probeFakeHost(socketPath),
    failOpen: (failure) => {
      openFailure = failure
    },
    withholdReply: (type) => {
      withheld.add(type)
    },
    holdReply: (type) => {
      held.set(type, [])
      return () => {
        const queued = held.get(type) ?? []
        held.delete(type)
        for (const reply of queued) reply()
      }
    },
    allowReply: (type) => {
      withheld.delete(type)
    },
    failReply: (type, error) => {
      if (error === undefined) failed.delete(type)
      else failed.set(type, error)
    },
    requestUi: (routingId, request) => sendTo(routingId, { type: "extension_ui_request", ...request }),
    emitRecord: (routingId, payload) => {
      if (
        payload["type"] === "agent_start" &&
        (payload["sessionId"] === undefined || payload["sessionId"] === routingId)
      )
        table.setStreaming(routingId, true)
      sendTo(routingId, payload)
    },
    setLifecycle: (routingId, lifecycle) => table.setLifecycle(routingId, lifecycle),
    stall: (driftMs) => {
      for (const socket of [...sockets]) writeFrame(socket, { type: "host_stalled", driftMs })
    },
    completeTurn: (routingId, text) => {
      const message = { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" }
      table.appendTranscript(routingId, message)
      table.setStreaming(routingId, false)
      sendTo(routingId, { type: "message_end", message })
      sendTo(routingId, { type: "agent_end", willRetry: false, messages: [message] })
      sendTo(routingId, { type: "agent_idle" })
    },
    abortTurn: (routingId, text = "", abortCause) => {
      const message = { role: "assistant", content: [{ type: "text", text }], stopReason: "aborted" }
      table.appendTranscript(routingId, message)
      table.setStreaming(routingId, false)
      sendTo(routingId, { type: "message_end", message })
      sendTo(routingId, {
        type: "agent_end",
        willRetry: false,
        messages: [message],
        aborted: true,
        abortSource: "user",
        ...(abortCause === undefined ? {} : { abortCause }),
      })
      sendTo(routingId, { type: "agent_idle" })
    },
    evict: (sessionPath) => {
      const parked = table.park(sessionPath)
      if (parked !== undefined) notifyDrained(parked, { type: "session_parked", sessionPath })
    },
    closeSession: (routingId, reason) => {
      const closed = table.close(routingId)
      if (closed !== undefined) notifyDrained(closed, { type: "session_closed", reason })
    },
    holdPath: (sessionPath, ownerInstanceId) => table.hold(sessionPath, ownerInstanceId, drainRetryAfterMs),
    releasePath: (sessionPath) => table.release(sessionPath),
    handoff: (nextInstanceId) => {
      const previous = String(identity.instanceId)
      generation += 1
      identity = fakeProtocolInfo({
        ...options,
        instanceId: nextInstanceId ?? `${previous}-gen${generation}`,
        generation,
      })
      for (const session of table.handoff(previous, drainRetryAfterMs)) {
        notifyDrained(session, { type: "session_closed", reason: "handoff_parked" })
      }
      endConnections()
    },
    cutConnections: () => listener.drop(),
    crash: () => {
      table.clear()
      void listener.close()
    },
    restart: async () => {
      const previous = listener
      // POSIX reuses the same socket name. Windows prepares a distinct pipe, then publishes it
      // before dropping the previous listener's peers. Retained session rows belong to the host.
      if (process.platform !== "win32") await previous.close()
      listener = await listen()
      listener.publish?.()
      await previous.close()
    },
    waitForCommand: (type, count = 1) =>
      new Promise<FakeHostCommand>((resolve) => {
        waiters.push({ type, remaining: count, resolve })
      }),
    waitForConnections: (count) =>
      sockets.size === count
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            connectionWaiters.push({ count, resolve })
          }),
    stop: async () => {
      table.clear()
      await listener.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
