import { expect } from "bun:test"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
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

/** A fresh session on each leg, on one foreground engine. No credentials, network model or installed daemon. */
export async function withRpcPair(check: (pair: Pair) => Promise<void>): Promise<void> {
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
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  )
  const exited = once(child, "close", { signal: AbortSignal.timeout(120_000) })
  const ready = Promise.withResolvers<void>()
  const streams = [child.stdout, child.stderr].map((input) => createInterface({ input }))
  for (const stream of streams)
    stream.on("line", (line: string) => {
      if (line.includes("listening on")) ready.resolve()
    })
  const deadline = setTimeout(() => ready.reject(new Error("parity engine did not listen")), WAIT_MS)
  let local: CarrierHostConnection | undefined
  let delegated: CarrierHostConnection | undefined
  let relay: FakeRelay | undefined
  let service: DeviceService | undefined
  try {
    await Promise.race([
      ready.promise,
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
    const open = { type: "open_session", cwd: home }
    const sessionId = openedSession(await direct.request(open))
    const there = await client.endpointCommand(DEVICE_B.id, open, { locate: true, waitMs: WAIT_MS })
    const peerSession = openedSession(there.response)
    const key = there.located?.key
    if (!key) throw new Error("relay did not locate its fixture session")
    await check(async (record) => {
      const here = await direct.request({ ...record, sessionId })
      const there = await client.sessionCommand(DEVICE_B.id, key, record, { waitMs: WAIT_MS })
      expect(there.outcome.state).toBe("engine_applied")
      if (!there.response) throw new Error(`relay returned no engine reply to ${record.type}`)
      expect(here).toMatchObject({ type: "response", command: record.type })
      const result = outcome(here as JsonObject, sessionId)
      expect(outcome(there.response, peerSession)).toEqual(result)
      return result
    })
  } finally {
    clearTimeout(deadline)
    service?.close()
    try {
      await relay?.stop()
    } finally {
      local?.close()
      delegated?.close()
      for (const stream of streams) stream.close()
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null)
        process.kill(-child.pid, "SIGKILL")
      try {
        await exited
      } finally {
        rmSync(home, { recursive: true, force: true })
      }
    }
  }
}
