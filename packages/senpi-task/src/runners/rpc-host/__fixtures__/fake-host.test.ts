import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { connect, createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { startFakeHost } from "./fake-host"
import { connectFakeHost, fakeHostTransport } from "./fake-host-transport"

describe("fake host win32 transport handshake", () => {
  test("#given a client that opens with its RPC auth line and no secret prefix (senpi 2026.12.15-5) #when the host authenticates #then the connection is admitted with every byte intact", async () => {
    // given: the engine host admits such a connection and hands it to RPC key authentication; the fake must match
    const dir = mkdtempSync(join(tmpdir(), "fake-host-transport-"))
    const transport = fakeHostTransport(join(dir, "rpc.sock"), "win32")
    const firstLine = `${JSON.stringify({ type: "get_protocol_info", id: "rpc-auth-protocol", observe: true })}\n`
    const admitted = Promise.withResolvers<string>()
    const server = createServer((socket) => {
      socket.once("close", () =>
        admitted.reject(new Error("the host closed a connection that carried no secret prefix")),
      )
      transport.authenticate(socket, () => socket.once("data", (chunk) => admitted.resolve(chunk.toString("utf8"))))
    })
    const socketPath = join(dir, "probe.sock")
    await new Promise<void>((resolve) => server.listen(socketPath, resolve))
    const client = connect(socketPath)
    client.on("error", () => undefined)
    const timeout = setTimeout(
      () => admitted.reject(new Error("waited 5s for the host to admit the connection")),
      5_000,
    )
    try {
      // when
      client.once("connect", () => client.write(firstLine))

      // then
      expect(await admitted.promise).toBe(firstLine)
    } finally {
      clearTimeout(timeout)
      client.destroy()
      server.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("fake host stop", () => {
  test("#given a connection still in its transport handshake #when the host stops #then stop ends it instead of waiting on its client (#14906)", async () => {
    // given: on win32 a connection is admitted only once its secret arrives; this transport never finishes that step,
    // the state a slow named-pipe dial is in when a suite's teardown stops the host
    const handshaking = Promise.withResolvers<void>()
    const host = await startFakeHost({
      transport: (socketPath) => ({ ...fakeHostTransport(socketPath), authenticate: () => handshaking.resolve() }),
    })
    const client = connectFakeHost(host.socketPath)
    client.on("error", () => undefined)
    const clientClosed = new Promise<void>((resolve) => client.once("close", () => resolve()))
    try {
      await handshaking.promise

      // when
      await host.stop()

      // then
      await clientClosed
      expect(client.destroyed).toBe(true)
    } finally {
      client.destroy()
    }
  })
})
