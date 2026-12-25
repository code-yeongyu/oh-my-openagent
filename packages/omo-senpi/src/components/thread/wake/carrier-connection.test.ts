import { afterEach, describe, expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import { EventEmitter } from "node:events"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type Server, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { resolveRpcSocketTransport } from "@oh-my-opencode/senpi-task/rpc-socket-client"

import { createCarrier } from "./carrier"
import { type CarrierHostConnection, connectCarrierHost } from "./carrier-connection"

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

async function prepareEndpoint(socketPath: string): Promise<{ address: string; secretBytes: number }> {
  if (process.platform === "win32") writeFileSync(`${socketPath}.secret`, randomBytes(32))
  const transport = await resolveRpcSocketTransport(socketPath)
  if (transport === undefined) throw new Error(`failed to resolve test transport for ${socketPath}`)
  return { address: transport.address, secretBytes: transport.secret?.length ?? 0 }
}

async function startTestServer(
  onConnection: (socket: Socket, secretBytes: number) => void,
): Promise<{ socketPath: string; dir: string }> {
  const dir = tempDir()
  const socketPath = join(dir, "host.sock")
  const { address, secretBytes } = await prepareEndpoint(socketPath)
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.once("close", () => sockets.delete(socket))
    onConnection(socket, secretBytes)
  })
  servers.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(address, () => {
      server.off("error", reject)
      resolve()
    })
  })
  return { socketPath, dir }
}

/** Strips the leading win32 secret prefix (if any) and handles the initial get_protocol_info handshake. */
function handleFrames(
  socket: Socket,
  secretBytes: number,
  onFrame: (frame: Record<string, unknown>, authed: boolean) => boolean | void,
) {
  let raw = Buffer.alloc(0)
  let secretStripped = secretBytes === 0
  let buf = ""
  let authed = false
  socket.on("data", (chunk: Buffer) => {
    if (!secretStripped) {
      raw = Buffer.concat([raw, chunk])
      if (raw.length < secretBytes) return
      chunk = raw.subarray(secretBytes)
      raw = Buffer.alloc(0)
      secretStripped = true
    }
    buf += chunk.toString("utf8")
    for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
      const line = buf.slice(0, nl)
      buf = buf.slice(nl + 1)
      if (!line.trim()) continue
      const frame = JSON.parse(line) as Record<string, unknown>
      const handled = onFrame(frame, authed)
      if (handled === true) {
        authed = true
        continue
      }
      if (!authed && frame.type === "get_protocol_info") {
        authed = true
        socket.write(`${JSON.stringify({ id: frame.id, type: "response", success: true, data: {} })}\n`)
      }
    }
  })
}

// Bun's rejects.toThrow pumps a nested event loop. Let Windows named-pipe I/O settle on the normal loop first.
async function expectStateFailure(conn: CarrierHostConnection, message: RegExp): Promise<void> {
  const error = await conn.request({ type: "get_state", sessionId: "s1" }).then(
    () => undefined,
    (cause: unknown) => cause,
  )
  expect(error).toBeInstanceOf(Error)
  expect(error).toMatchObject({ message: expect.stringMatching(message) })
}

describe("connectCarrierHost fault and resource cleanup", () => {
  test("#given an engine host that sends malformed JSON #when a request is in flight #then the request rejects cleanly, closed resolves, and the peer socket closes without crashing", async () => {
    let peerClosed!: () => void
    const peerClosedPromise = new Promise<void>((resolve) => {
      peerClosed = resolve
    })
    const { socketPath, dir } = await startTestServer((socket, secretBytes) => {
      socket.once("close", peerClosed)
      handleFrames(socket, secretBytes, (_frame, authed) => {
        if (!authed) return
        socket.write("{not-valid-json\n")
      })
    })

    const conn = await connectCarrierHost({ socket: socketPath, keyRoot: () => dir, requestTimeoutMs: 5_000 })
    await expectStateFailure(conn, /malformed JSON/i)
    await conn.closed
    await peerClosedPromise
  })

  test("#given an engine host that refuses authentication #when connectCarrierHost rejects #then the underlying socket is destroyed instead of leaked", async () => {
    let peerClosed!: () => void
    const peerClosedPromise = new Promise<void>((resolve) => {
      peerClosed = resolve
    })
    const { socketPath, dir } = await startTestServer((socket, secretBytes) => {
      socket.once("close", peerClosed)
      handleFrames(socket, secretBytes, (frame) => {
        // Force authenticateRpcHost to fail by returning a challenge that has no matching host key.
        socket.write(
          `${JSON.stringify({
            id: frame.id,
            type: "response",
            success: true,
            data: { auth: { challenge: "bad-challenge", host_key: "bad-key" } },
          })}\n`,
        )
        return true
      })
    })

    await expect(
      connectCarrierHost({ socket: socketPath, keyRoot: () => dir, requestTimeoutMs: 5_000 }),
    ).rejects.toThrow()
    await peerClosedPromise
  })

  test("#given an event listener that throws #when a broadcast and a response arrive in the same chunk #then the pending RPC response still resolves", async () => {
    const { socketPath, dir } = await startTestServer((socket, secretBytes) => {
      handleFrames(socket, secretBytes, (frame, authed) => {
        if (!authed) return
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
    const { socketPath, dir } = await startTestServer((socket, secretBytes) => {
      socket.once("close", peerClosed)
      handleFrames(socket, secretBytes, (_frame, authed) => {
        if (!authed) return
        socket.write("x".repeat(2_048))
      })
    })

    const conn = await connectCarrierHost({
      socket: socketPath,
      keyRoot: () => dir,
      requestTimeoutMs: 5_000,
      maxLineBytes: 512,
    })
    await expectStateFailure(conn, /exceeding 512 bytes/i)
    await conn.closed
    await peerClosedPromise
  })

  const padded = JSON.stringify({ pad: "x".repeat(502) })
  test.each([
    ["a frame at the limit plus its carriage return", `${padded}\r\n`, /sent a frame exceeding 512 bytes/],
    ["a blank line over the limit", `${" ".repeat(513)}\n`, /sent a frame exceeding 512 bytes/],
    ["a frame that is not an object", "[]\n", /sent a non-object frame/],
  ])(
    "#given an engine host that sends %s #when a request is in flight #then it rejects and the socket closes",
    async (_name, bytes, message) => {
      const peerClosed = Promise.withResolvers<void>()
      const { socketPath, dir } = await startTestServer((socket, secretBytes) => {
        socket.once("close", () => peerClosed.resolve())
        handleFrames(socket, secretBytes, (_frame, authed) => {
          if (authed) socket.write(bytes)
        })
      })

      const conn = await connectCarrierHost({ socket: socketPath, keyRoot: () => dir, maxLineBytes: 512 })
      await expectStateFailure(conn, message)
      await peerClosed.promise
    },
  )

  test("#given a hung socket that never emits connect #when connectTimeoutMs elapses #then connectCarrierHost rejects and destroys the socket", async () => {
    const dir = tempDir()
    const socketPath = join(dir, "hung.sock")
    await prepareEndpoint(socketPath)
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
