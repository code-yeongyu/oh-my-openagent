import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import type { Socket } from "node:net"

import type { FakeHostLaunchKey } from "./fake-host-key-root"

/**
 * The host half of the engine's RPC key authentication (senpi `authenticate()` / the host's auth gate), mirrored for
 * the fake host on every platform. A connection's first `get_protocol_info` may carry `auth.client_nonce`; its success
 * reply then gains `data.auth = { launch_id, server_nonce, server_proof }`, and the client answers with
 * `{ type: "authenticate", client_proof }`, which this layer verifies and consumes - it never reaches the wire
 * handlers. A malformed nonce, a wrong proof or a line that is not a JSON object is refused with `auth_failed` and the
 * connection is closed. A first frame without a nonce is served unproven, as the engine's grace path does for the
 * fixture's own probes.
 */

const AUTH_HEX = /^[a-f0-9]{64}$/
const SOCKET_AUTH_CAPABILITY = "socket_auth"

interface Challenge {
  readonly id: unknown
  readonly client: string
  readonly server: string
}

interface ConnectionAuth {
  readonly launch: FakeHostLaunchKey
  readonly onProven: () => void
  first: boolean
  protocolPending: boolean
  challenge?: Challenge
}

const connections = new WeakMap<Socket, ConnectionAuth>()

export function admitConnectionAuth(socket: Socket, launch: FakeHostLaunchKey, onProven: () => void): void {
  connections.set(socket, { launch, onProven, first: true, protocolPending: false })
}

/** Handles one inbound line at the auth gate; `true` means the gate consumed it and the wire must not see it. */
export function consumeAuthLine(socket: Socket, line: string): boolean {
  const state = connections.get(socket)
  if (state === undefined) return false
  const request = parseRequest(line)
  if (request === undefined) return refuse(socket, undefined, "auth_failed")
  const first = state.first
  state.first = false
  if (first && request.type === "get_protocol_info") {
    state.protocolPending = true
    const nonce = record(request.auth)?.client_nonce
    if (nonce === undefined) return false
    if (typeof nonce !== "string" || !AUTH_HEX.test(nonce)) return refuse(socket, request, "auth_failed")
    state.challenge = { id: request.id, client: nonce, server: randomBytes(32).toString("hex") }
    return false
  }
  if (request.type !== "authenticate") return false
  const { challenge, launch } = state
  const expected = challenge && authProof(launch.key, "client", launch.launchId, challenge.server, challenge.client)
  if (expected === undefined || !proofMatches(expected, request.client_proof)) {
    return refuse(socket, request, "auth_failed")
  }
  socket.write(`${JSON.stringify({ id: request.id, type: "response", command: "authenticate", success: true })}\n`)
  state.onProven()
  return true
}

export function answerChallenge(socket: Socket, payload: unknown): unknown {
  const state = connections.get(socket)
  const reply = record(payload)
  if (!state?.protocolPending || reply?.type !== "response" || reply.command !== "get_protocol_info") return payload
  if (reply.success !== true) return payload
  state.protocolPending = false
  const data = record(reply.data) ?? {}
  const capabilities = Array.isArray(data.capabilities) ? data.capabilities : []
  const { challenge, launch } = state
  return {
    ...reply,
    data: {
      ...data,
      capabilities: [...new Set([...capabilities, SOCKET_AUTH_CAPABILITY])],
      ...(challenge && reply.id === challenge.id
        ? {
            auth: {
              launch_id: launch.launchId,
              server_nonce: challenge.server,
              server_proof: authProof(launch.key, "server", launch.launchId, challenge.client, challenge.server),
            },
          }
        : {}),
    },
  }
}

function parseRequest(line: string): Readonly<Record<string, unknown>> | undefined {
  try {
    return record(JSON.parse(line))
  } catch {
    return undefined
  }
}

function refuse(socket: Socket, request: Readonly<Record<string, unknown>> | undefined, code: string): true {
  const refusal = {
    id: request?.id,
    type: "response",
    command: request?.type ?? "parse",
    success: false,
    error: code,
    errorCode: code,
  }
  socket.end(`${JSON.stringify(refusal)}\n`, () => socket.destroy())
  return true
}

function authProof(key: Buffer, label: "server" | "client", ...parts: readonly string[]): string {
  return createHmac("sha256", key)
    .update([`senpi-rpc-${label}`, ...parts].join("\n"), "utf8")
    .digest("hex")
}

function proofMatches(expected: string, received: unknown): boolean {
  return (
    typeof received === "string" &&
    AUTH_HEX.test(received) &&
    timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(received, "hex"))
  )
}

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? { ...value } : undefined
}
