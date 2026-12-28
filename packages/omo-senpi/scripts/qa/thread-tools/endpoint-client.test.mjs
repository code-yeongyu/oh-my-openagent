import { afterEach, beforeEach, expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

// #15667: the released engine bundles its socket transport and ships no per-file module under dist/modes/rpc, so the
// harness's endpoint client must open a connection without importing anything from the installed engine. The kit dir
// here is empty: a client that still reaches into the kit for the transport fails to import it.
let work
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "thread-qa-endpoint-client-"))
})
afterEach(() => {
  rmSync(work, { recursive: true, force: true })
})

test("#15667 an endpoint client sends the socket's secret first, with nothing loaded from the installed engine", async () => {
  process.env.THREAD_QA_SENPI_VERSION = "0.0.0-unused"
  process.env.THREAD_QA_KIT_DIR = join(work, "empty-kit")
  const { EndpointClient } = await import("./lib/gateway.mjs")
  const socketPath = join(work, "t.sock")
  const secret = randomBytes(32)
  writeFileSync(`${socketPath}.secret`, secret)

  let received = Buffer.alloc(0)
  let delivered
  const handshake = new Promise((resolve) => {
    delivered = resolve
  })
  const server = createServer((socket) => {
    socket.on("data", (chunk) => {
      received = Buffer.concat([received, chunk])
      if (received.length >= secret.length) delivered(received.subarray(0, secret.length))
    })
  })
  await new Promise((resolve) => server.listen(socketPath, resolve))
  try {
    const client = await EndpointClient.connect(socketPath, "test")
    try {
      let timer
      const first = await Promise.race([
        handshake,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("waited 5s for the client's handshake bytes, none arrived")), 5_000)
        }),
      ]).finally(() => clearTimeout(timer))
      expect(Buffer.compare(first, secret)).toBe(0)
    } finally {
      client.close()
    }
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})
