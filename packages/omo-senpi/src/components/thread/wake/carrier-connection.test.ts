import { afterEach, describe, expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer, type Server, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createCarrier } from "./carrier"
import { connectCarrierHost } from "./carrier-connection"

const dirs: string[] = []
const servers: Server[] = []
const sockets = new Set<Socket>()

afterEach(async () => {
  for (const socket of sockets) socket.destroy()
  sockets.clear()
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "omo-carrier-conn-"))
  dirs.push(dir)
  return dir
}

async function startUnixServer(onConnection: (socket: Socket) => void): Promise<{ socketPath: string; dir: string }> {
  const dir = tempDir()
  const socketPath = join(dir, "host.sock")
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.once("close", () => sockets.delete(socket))
    onConnection(socket)
  })
  servers.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(socketPath, () => {
      server.off("error", reject)
      resolve()
    })
  })
  return { socketPath, dir }
}

/** Handles the initial unchallenged get_protocol_info handshake that authenticateRpcHost sends. */
function handleHandshake(socket: Socket, onAfterHandshake: (line: string, frame: Record<string, unknown>) => void) {
  let buf = ""
  let authed = false
  socket.on("data", (chunk) => {
    buf += chunk.toString("utf8")
    for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
      const line = buf.slice(0, nl)
      buf = buf.slice(nl + 1)
      if (!line.trim()) continue
      const frame = JSON.parse(line) as Record<string, unknown>
      if (!authed && frame.type === "get_protocol_info") {
        authed = true
        socket.write(`${JSON.stringify({ id: frame.id, type: "response", success: true, data: {} })}\n`)
        continue
      }
      onAfterHandshake(line, frame)
    }
  })
}

describe("connectCarrierHost fault and resource cleanup", () => {
  test("#given an engine host that sends malformed JSON #when a request is in flight #then the request rejects cleanly, closed resolves, and the peer socket closes without crashing", async () => {
    let peerClosed!: () => void
    const peerClosedPromise = new Promise<void>((resolve) => {
      peerClosed = resolve
    })
    const { socketPath, dir } = await startUnixServer((socket) => {
      socket.once("close", peerClosed)
      handleHandshake(socket, () => {
        socket.write("{not-valid-json\n")
      })
    })

    const conn = await connectCarrierHost({ socket: socketPath, keyRoot: () => dir, requestTimeoutMs: 5_000 })
    await expect(conn.request({ type: "get_state", sessionId: "s1" })).rejects.toThrow(/malformed JSON/i)
    await conn.closed
    await peerClosedPromise
  })

  test("#given an engine host that refuses authentication #when connectCarrierHost rejects #then the underlying socket is destroyed instead of leaked", async () => {
    let peerClosed!: () => void
    const peerClosedPromise = new Promise<void>((resolve) => {
      peerClosed = resolve
    })
    const { socketPath, dir } = await startUnixServer((socket) => {
      socket.once("close", peerClosed)
      let buf = ""
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8")
        const nl = buf.indexOf("\n")
        if (nl < 0) return
        const frame = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>
        // Force authenticateRpcHost to fail by returning a challenge that has no matching host key.
        socket.write(
          `${JSON.stringify({
            id: frame.id,
            type: "response",
            success: true,
            data: { auth: { challenge: "bad-challenge", host_key: "bad-key" } },
          })}\n`,
        )
      })
    })

    await expect(
      connectCarrierHost({ socket: socketPath, keyRoot: () => dir, requestTimeoutMs: 5_000 }),
    ).rejects.toThrow()
    await peerClosedPromise
  })

  test("#given an event listener that throws #when a broadcast and a response arrive in the same chunk #then the pending RPC response still resolves", async () => {
    const { socketPath, dir } = await startUnixServer((socket) => {
      handleHandshake(socket, (_line, frame) => {
        const eventLine = JSON.stringify({ type: "session_lifecycle", sessionId: "s1", event: "settled" })
        const replyLine = JSON.stringify({ id: frame.id, type: "response", success: true, data: { ok: true } })
        socket.write(`${eventLine}\n${replyLine}\n`)
      })
    })

    const conn = await connectCarrierHost({ socket: socketPath, keyRoot: () => dir, requestTimeoutMs: 5_000 })
    try {
      const seen: unknown[] = []
      conn.onEvent(() => {
        throw new Error("listener boom")
      })
      conn.onEvent((frame) => {
        seen.push(frame.type)
      })
      const reply = await conn.request({ type: "get_state", sessionId: "s1" })
      expect(reply.success).toBe(true)
      expect(seen).toEqual(["session_lifecycle"])
    } finally {
      conn.close()
    }
  })

  test("#given an engine host sending an oversized unterminated frame #when maxLineBytes is exceeded #then the connection fails fast and destroys the socket", async () => {
    let peerClosed!: () => void
    const peerClosedPromise = new Promise<void>((resolve) => {
      peerClosed = resolve
    })
    const { socketPath, dir } = await startUnixServer((socket) => {
      socket.once("close", peerClosed)
      handleHandshake(socket, () => {
        socket.write("x".repeat(2_048))
      })
    })

    const conn = await connectCarrierHost({
      socket: socketPath,
      keyRoot: () => dir,
      requestTimeoutMs: 5_000,
      maxLineBytes: 512,
    })
    await expect(conn.request({ type: "get_state", sessionId: "s1" })).rejects.toThrow(/exceeding 512 bytes/i)
    await conn.closed
    await peerClosedPromise
  })

  test("#given a hung socket that never emits connect #when connectTimeoutMs elapses #then connectCarrierHost rejects and destroys the socket", async () => {
    const dir = tempDir()
    const socketPath = join(dir, "hung.sock")
    let destroyed = false
    const fakeSocket = Object.assign(new EventEmitter(), {
      destroyed: false,
      destroy() {
        destroyed = true
        this.destroyed = true
        return this
      },
      unref() {
        return this
      },
      write() {
        return true
      },
    }) as unknown as Socket

    await expect(
      connectCarrierHost({
        socket: socketPath,
        keyRoot: () => dir,
        connect: () => fakeSocket,
        connectTimeoutMs: 20,
      }),
    ).rejects.toThrow(/did not accept/i)
    expect(destroyed).toBe(true)
  })
})

describe("createCarrier serial chain cleanup", () => {
  test("#given many distinct sessions woken sequentially #when their serial chains settle #then settled entries are evicted instead of retained forever", async () => {
    const dir = tempDir()
    const store = {
      now: () => 0,
      woken: { list: async () => [] },
      openClaims: async () => ({ open: false, expired_targets: [] }),
    } as unknown as Parameters<typeof createCarrier>[0]["store"]

    const carrier = createCarrier({
      store,
      sessionsDirectory: dir,
      ensureHost: async () => undefined,
      connect: async () => {
        throw new Error("unreachable")
      },
      schedule: () => () => undefined,
    })

    const padding = "x".repeat(512)
    Bun.gc(true)
    const before = process.memoryUsage().heapUsed
    for (let i = 0; i < 10_000; i += 1) {
      await carrier.wake(`missing-${i}-${padding}`)
    }
    Bun.gc(true)
    const retainedDeltaBytes = process.memoryUsage().heapUsed - before
    await carrier.stop()

    // With eviction, 10k settled wake() calls retain near-zero bytes (without eviction, 10k 512B keys + Promise chains retain >6 MB).
    expect(retainedDeltaBytes).toBeLessThan(2 * 1024 * 1024)
  })
})
