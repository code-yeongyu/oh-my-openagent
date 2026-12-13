import { expect } from "bun:test"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"

import { connectDeviceService, type DeviceService } from "../packages/device-service-core/src/index.ts"
import type { JsonObject } from "../packages/device-service-core/src/local-api/protocol.ts"
import { resolveSenpi } from "../packages/omo-native/bin/lib/package-paths.js"
import {
  connectCarrierHost,
  type CarrierHostConnection,
} from "../packages/omo-senpi/src/components/thread/wake/carrier-connection.ts"
import { DEVICE_A, DEVICE_B } from "./qa/sdk-proof/world/devices.ts"
import { startFakeRelay, type FakeRelay } from "./qa/sdk-proof/world/fake-relay.ts"

const WAIT_MS = 30_000
type Pair = (record: JsonObject & { type: string; id?: never; sessionId?: never }) => Promise<JsonObject>

// Only the response envelope's correlation id and delegated authority receipt belong to the
// transport. In particular, ids inside data, errorCode, error details and command must agree.
function outcome(record: JsonObject, session: string) {
  const { id: _id, authority: _authority, ...rest } = record
  if ("sessionId" in rest) {
    expect(rest.sessionId).toBe(session)
    return { ...rest, sessionId: "<fixture>" }
  }
  return rest
}

function openedSession(reply: Readonly<Record<string, unknown>> | undefined): string {
  const data = reply?.data
  if (
    reply?.success !== true ||
    !data ||
    typeof data !== "object" ||
    !("sessionId" in data) ||
    typeof data.sessionId !== "string"
  )
    throw new Error(`engine did not open the fixture session: ${JSON.stringify(reply)}`)
  return data.sessionId
}

// The engine runs with a private HOME, which would also give bun a private runtime transpiler cache: every start
// then re-transpiled the whole senpi bundle (about 0.3 s of each ~1 s start). The cache is keyed by source content,
// so the engine reuses the cache this test process would use (bun's own default order) and nothing else crosses over.
function transpilerCache(): string {
  const { BUN_RUNTIME_TRANSPILER_CACHE_PATH: path, XDG_CACHE_HOME: xdg } = process.env
  if (path !== undefined) return path
  return xdg ? join(xdg, "bun", "@t@") : join(homedir(), ".bun", "install", "cache", "@t@")
}

export type RpcPair = { readonly ready: Promise<Pair>; readonly close: () => Promise<void> }

/**
 * A fresh session on each leg, on one foreground engine. No credentials, network model or installed daemon.
 * The engine is spawned before this returns, and close() kills it first, so close() also ends a startup still in
 * flight (a timed-out beforeAll) and every exit path tears down the engine, relay, service and private home.
 */
export function startRpcPair(): RpcPair {
  const home = mkdtempSync(join(tmpdir(), "rp-"))
  const socket = join(home, "h.sock")
  const stateDir = join(home, "d")
  mkdirSync(stateDir, { mode: 0o700 })
  writeFileSync(join(home, "settings.json"), JSON.stringify({ threads: { chainCountLimit: 2 } }))
  const child = spawn(
    process.execPath,
    [resolveSenpi().cliPath, "--mode", "rpc", "--multi-session", "--no-extensions", "--listen", `unix://${socket}`],
    {
      cwd: home,
      detached: true,
      env: {
        HOME: home,
        PATH: process.env.PATH,
        TMPDIR: home,
        SENPI_CODING_AGENT_DIR: home,
        PI_CODING_AGENT_DIR: home,
        OMO_CODING_AGENT_DIR: home,
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: transpilerCache(),
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  )
  const exited = once(child, "close", { signal: AbortSignal.timeout(120_000) })
  const listening = Promise.withResolvers<void>()
  const streams = [child.stdout, child.stderr].map((input) => createInterface({ input }))
  for (const stream of streams)
    stream.on("line", (line: string) => {
      if (line.includes("listening on")) listening.resolve()
    })
  const deadline = setTimeout(() => listening.reject(new Error("parity engine did not listen")), WAIT_MS)
  let local: CarrierHostConnection | undefined
  let delegated: CarrierHostConnection | undefined
  let relay: FakeRelay | undefined
  let service: DeviceService | undefined
  const release = async () => {
    service?.close()
    try {
      await relay?.stop()
    } finally {
      local?.close()
      delegated?.close()
    }
  }
  const start = async (): Promise<Pair> => {
    await Promise.race([
      listening.promise,
      exited.then(([code, signal]) => {
        throw new Error(`parity engine exited: ${code ?? signal}`)
      }),
    ])
    const dial = () => connectCarrierHost({ socket, keyRoot: () => home })
    const direct = await dial()
    local = direct
    const peer = await dial()
    delegated = peer
    expect(
      await peer.request({
        type: "declare_delegation",
        principal: { deviceId: DEVICE_A.id, sameAccount: true },
        granted: ["observe", "drive", "thread", "device_admin"],
        roles: [],
      }),
    ).toMatchObject({ success: true })
    relay = await startFakeRelay({
      here: DEVICE_A,
      peer: DEVICE_B,
      stateDir,
      engine: {
        endpoint: "rpcParityHostEndpoint0",
        request: async (frame) => (await peer.request(frame)) as JsonObject,
        onFrame: (listener) => peer.onEvent((frame) => listener(frame as JsonObject)),
        sessions: async () => {
          throw new Error("parity uses the key returned by open, not a listing")
        },
        close: async () => peer.close(),
      },
    })
    const client = await connectDeviceService({ stateDir, version: "1.0.0" })
    service = client
    // Each leg opens its own session; the engine warms up on the first open, so both open at once.
    const open = { type: "open_session", cwd: home }
    const [opened, there] = await Promise.all([
      direct.request(open),
      client.endpointCommand(DEVICE_B.id, open, { locate: true, waitMs: WAIT_MS }),
    ])
    const sessionId = openedSession(opened)
    const peerSession = openedSession(there.response)
    const key = there.located?.key
    if (!key) throw new Error("relay did not locate its fixture session")
    return async (record) => {
      const here = await direct.request({ ...record, sessionId })
      const there = await client.sessionCommand(DEVICE_B.id, key, record, { waitMs: WAIT_MS })
      expect(there.outcome.state).toBe("engine_applied")
      if (!there.response) throw new Error(`relay returned no engine reply to ${record.type}`)
      expect(here).toMatchObject({ type: "response", command: record.type })
      const result = outcome(here as JsonObject, sessionId)
      expect(outcome(there.response, peerSession)).toEqual(result)
      return result
    }
  }
  const ready = start().finally(() => clearTimeout(deadline))
  const close = async () => {
    clearTimeout(deadline)
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null)
      process.kill(-child.pid, "SIGKILL")
    try {
      await ready.catch(() => undefined)
      await release()
    } finally {
      for (const stream of streams) stream.close()
      try {
        await exited
      } finally {
        rmSync(home, { recursive: true, force: true })
      }
    }
  }
  return { ready, close }
}
