import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createSenpiRpcClient } from "../session-transport"
import { startFakeHost, type FakeHost } from "./fake-host"
import { connectFakeHost } from "./fake-host-transport"

// senpi 2026.12.15-5 refuses, on win32, a host whose first reply carries no identity proof (#16948); on every
// platform a host that answers the challenge must prove the launch key it published under the client's key root.

const hosts: FakeHost[] = []
const roots: string[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function fakeHost(): Promise<FakeHost> {
  const host = await startFakeHost()
  hosts.push(host)
  return host
}

function emptyKeyRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "fake-host-foreign-root-"))
  roots.push(root)
  mkdirSync(join(root, "rpc", "keys"), { recursive: true, mode: 0o700 })
  return root
}

function launchRecords(host: FakeHost): readonly string[] {
  const keys = join(host.keyRoot, "rpc", "keys")
  return existsSync(keys) ? readdirSync(keys) : []
}

describe("fake host identity proof", () => {
  test("#given a fake host #when the engine client connects under the host's key root #then the host's proof verifies and the client proves itself back", async () => {
    // given
    const host = await fakeHost()
    const client = await createSenpiRpcClient({
      socketPath: host.socketPath,
      keyRoot: host.keyRoot,
      onDisconnect: () => undefined,
    })

    // when
    await client.start()

    // then
    expect(host.authenticatedConnections).toBe(1)
    await client.stop()
  })

  test("#given a fake host #when the engine client looks for its launch key under another root #then it refuses the host as unproven", async () => {
    // given
    const host = await fakeHost()
    const client = await createSenpiRpcClient({
      socketPath: host.socketPath,
      keyRoot: emptyKeyRoot(),
      onDisconnect: () => undefined,
    })

    // when
    const refusal = await client.start().catch((error: unknown) => error)

    // then
    expect(refusal).toMatchObject({ code: "host_identity_unproven" })
    expect(host.authenticatedConnections).toBe(0)
    await client.stop()
  })

  test("#given a client answering the challenge with a wrong proof #when it authenticates #then the host refuses it with auth_failed and closes the connection", async () => {
    // given
    const host = await fakeHost()
    const socket = connectFakeHost(host.socketPath)
    socket.on("error", () => undefined)
    socket.setEncoding("utf8")
    const lines: Array<Record<string, unknown>> = []
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()))
    const challenged = Promise.withResolvers<void>()
    let buffer = ""
    socket.on("data", (chunk: string) => {
      buffer += chunk
      for (let newline = buffer.indexOf("\n"); newline !== -1; newline = buffer.indexOf("\n")) {
        lines.push(JSON.parse(buffer.slice(0, newline)))
        buffer = buffer.slice(newline + 1)
        if (lines.length === 1) challenged.resolve()
      }
    })
    socket.write(
      `${JSON.stringify({ type: "get_protocol_info", id: "probe", auth: { client_nonce: "a".repeat(64) } })}\n`,
    )
    await challenged.promise

    // when
    socket.write(`${JSON.stringify({ type: "authenticate", id: "proof", client_proof: "b".repeat(64) })}\n`)
    await closed

    // then
    expect(lines[0]).toMatchObject({ id: "probe", success: true, data: { auth: { server_nonce: expect.any(String) } } })
    expect(lines[1]).toEqual({
      id: "proof",
      type: "response",
      command: "authenticate",
      success: false,
      error: "auth_failed",
      errorCode: "auth_failed",
    })
    expect(host.authenticatedConnections).toBe(0)
  })

  test("#given a running fake host #when it stops #then it removes the launch key record it published", async () => {
    // given
    const host = await startFakeHost()
    expect(launchRecords(host)).toHaveLength(1)

    // when
    await host.stop()

    // then
    expect(launchRecords(host)).toEqual([])
  })
})
