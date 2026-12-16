import { afterEach, describe, expect, test } from "bun:test"
import { createHmac } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type Server } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { RpcHostRefusalError } from "./host-refusal"
import { authenticateRpcHost, RpcIdentityError } from "./socket-auth"
import { withRpcSocket } from "./socket-client"

// #16235: a host that refuses the challenge (senpi's supervisor answers `host_overloaded` when its engine misses the
// challenge budget) makes no identity claim. A key record naming the endpoint, here a draining predecessor's, must not
// turn the refusal into host_identity_unproven, and an overloaded handshake is dialed once more within the budget.
const PREDECESSOR = "11111111-2222-4333-8444-555555555555"
const CURRENT = "99999999-2222-4333-8444-555555555555"
const CURRENT_KEY = "ef".repeat(32)
const SERVER_NONCE = "cd".repeat(32)

type Reply = Record<string, unknown>
const overloaded = (retryAfterMs: number): Reply => ({
  success: false,
  error: "host_overloaded",
  errorCode: "host_overloaded",
  errorData: { retry_after_ms: retryAfterMs },
})
const unavailable: Reply = { success: false, error: "host_unavailable", errorCode: "host_unavailable" }
const proof = (...parts: string[]) =>
  createHmac("sha256", Buffer.from(CURRENT_KEY, "hex")).update(parts.join("\n"), "utf8").digest("hex")
const served = (request: Reply): Reply => {
  if (request.type === "authenticate") return { success: true }
  const clientNonce = (request.auth as { client_nonce: string }).client_nonce
  const serverProof = proof("senpi-rpc-server", CURRENT, clientNonce, SERVER_NONCE)
  return {
    success: true,
    data: { auth: { launch_id: CURRENT, server_nonce: SERVER_NONCE, server_proof: serverProof } },
  }
}
type Script = Reply | ((request: Reply) => Reply)

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

function sceneWithPredecessorRecord() {
  const root = mkdtempSync(join(tmpdir(), "refusal-"))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const keys = join(root, "rpc", "keys")
  mkdirSync(keys, { recursive: true, mode: 0o700 })
  const socket = join(root, "h.sock")
  const record = (launch: string, key: string) => ({
    version: 1,
    launch_id: launch,
    key,
    pid: process.pid,
    process_start: null,
    endpoint: socket,
    created_at: "2026-12-05T00:00:00.000Z",
  })
  writeFileSync(join(keys, PREDECESSOR), JSON.stringify(record(PREDECESSOR, "ab".repeat(32))), { mode: 0o600 })
  writeFileSync(join(keys, CURRENT), JSON.stringify(record(CURRENT, CURRENT_KEY)), { mode: 0o600 })
  return { root, socket }
}

async function scriptedHost(socket: string, scripts: readonly Script[]) {
  let connections = 0
  const server: Server = createServer((client) => {
    const script = scripts[Math.min(connections, scripts.length - 1)] as Script
    connections += 1
    let buffer = ""
    client.on("data", (chunk) => {
      buffer += chunk.toString()
      for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
        const request = JSON.parse(buffer.slice(0, newline)) as Reply
        buffer = buffer.slice(newline + 1)
        const reply = typeof script === "function" ? script(request) : script
        const line = `${JSON.stringify({ ...reply, id: request.id, type: "response", command: request.type })}\n`
        if (reply.success === false) client.end(line)
        else client.write(line)
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(socket, resolve))
  cleanups.push(() => server.close())
  return { connections: () => connections }
}

const dial = (socket: string, root: string, timeoutMs = 2_000) =>
  withRpcSocket(socket, { timeoutMs }, (request) => authenticateRpcHost(request, socket, root))

describe.skipIf(process.platform === "win32")("authenticateRpcHost on a refused challenge (#16235)", () => {
  test("#given a predecessor record #when the internal hop is busy #then the refusal keeps its retry delay", async () => {
    const { root, socket } = sceneWithPredecessorRecord()
    const reply = {
      success: false,
      errorCode: "host_busy",
      errorData: { reason: "internal_connection_busy", retry_after_ms: 250 },
    }
    await expect(authenticateRpcHost(async () => reply, socket, root)).rejects.toMatchObject({
      code: "host_busy",
      retryAfterMs: 250,
    })
  })

  test("#given an overloaded refusal and a record naming the endpoint #then it is a refusal, not an identity failure", async () => {
    const { root, socket } = sceneWithPredecessorRecord()
    const request = async () => overloaded(1500)
    const outcome = await authenticateRpcHost(request, socket, root).catch((error: unknown) => error)
    expect(outcome).toBeInstanceOf(RpcHostRefusalError)
    expect(outcome).not.toBeInstanceOf(RpcIdentityError)
    expect((outcome as RpcHostRefusalError).code).toBe("host_overloaded")
    expect((outcome as RpcHostRefusalError).retryAfterMs).toBe(1500)
  })

  test("#given an auth_required refusal #then the reply goes back to the caller that maps it", async () => {
    const { root, socket } = sceneWithPredecessorRecord()
    const refusal = { success: false, error: "auth_required", errorCode: "auth_required" }
    expect(await authenticateRpcHost(async () => refusal, socket, root)).toEqual(refusal)
  })

  test("#given an overloaded handshake #then it is dialed once more and served", async () => {
    const { root, socket } = sceneWithPredecessorRecord()
    const host = await scriptedHost(socket, [overloaded(0), served])
    const answer = await dial(socket, root)
    expect((answer.data as { auth: { launch_id: string } }).auth.launch_id).toBe(CURRENT)
    expect(host.connections()).toBe(2)
  })

  test("#given an overloaded handshake twice #then it is redialed only once", async () => {
    const { root, socket } = sceneWithPredecessorRecord()
    const host = await scriptedHost(socket, [overloaded(0)])
    const outcome = await dial(socket, root).catch((error: unknown) => error)
    expect((outcome as RpcHostRefusalError).code).toBe("host_overloaded")
    expect(host.connections()).toBe(2)
  })

  test("#given a retry_after_ms beyond the call's budget #then it is not redialed", async () => {
    const { root, socket } = sceneWithPredecessorRecord()
    const host = await scriptedHost(socket, [overloaded(60_000), served])
    const outcome = await dial(socket, root).catch((error: unknown) => error)
    expect((outcome as RpcHostRefusalError).retryAfterMs).toBe(60_000)
    expect(host.connections()).toBe(1)
  })

  test("#given a host_unavailable refusal #then it surfaces with its own code and is not redialed", async () => {
    const { root, socket } = sceneWithPredecessorRecord()
    const host = await scriptedHost(socket, [unavailable, served])
    const outcome = await dial(socket, root).catch((error: unknown) => error)
    expect(outcome).toBeInstanceOf(RpcHostRefusalError)
    expect((outcome as RpcHostRefusalError).code).toBe("host_unavailable")
    expect(host.connections()).toBe(1)
  })
})
