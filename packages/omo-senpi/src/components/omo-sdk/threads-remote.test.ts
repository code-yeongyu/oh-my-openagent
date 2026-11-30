import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Credentials } from "@oh-my-opencode/omo-opencode/service-auth"
import { deviceServiceStateDir } from "@oh-my-opencode/device-service-core/state-dir"
import { defaultWorld, PEER, type World } from "../../../../device-service-core/test/local-api/conformance/world.ts"
import { closeClients, startOwner } from "../remote/testing/fake-service"
import type { ThreadHost } from "../thread/tools/ports"
import { createOmoSdk, type OmoSdk } from "."

// #15689: the SDK root reaches another device through a remote-thread surface of its own, built from its account access
// and the device-service state dir its home and environment name (the rule deviceService.status follows), with no
// internal import and no remote port from the caller. The device service is the conformance owner under a temp home.

const sdks: OmoSdk[] = []
const dirs: string[] = []
afterEach(async () => {
  for (const sdk of sdks.splice(0)) await sdk.dispose()
  await closeClients()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const SIGNED_IN: Credentials = {
  accessToken: "access-token-fixture",
  accessTokenExpiresAt: "2026-11-19T15:00:00.000Z",
  refreshToken: "refresh-token-fixture",
  device: { id: "dev-self", name: "This Mac" },
  signingPrivateKey: "signing-key-fixture",
  sealingPrivateKey: "sealing-key-fixture",
}

const tempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

// This device's engine host lists no session; a create on another device calls none of its session members.
const idleHost = (socket: string): ThreadHost => ({ socket, listSessions: async () => [] }) as unknown as ThreadHost

// The root under a temp home with no device-service variable: the service it reaches is the one under that home.
const sdkUnder = (home: string | undefined, agentHome: string = home ?? tempDir("omo-sdk-agent-")): OmoSdk => {
  const sdk = createOmoSdk({
    ...(home === undefined ? {} : { home }),
    env: {},
    cwd: agentHome,
    agentDir: join(agentHome, ".omo", "agent"),
    ports: {
      desktopLaunch: () => false,
      credentialStore: { read: async () => SIGNED_IN },
      host: idleHost(join(agentHome, "rpc.sock")),
    },
  })
  sdks.push(sdk)
  return sdk
}

// Studio's host names its own engine endpoint and opens a session there, which its listing names (key and durable id)
// once it caught up.
const ENDPOINT = "FAKE_endpoint_key_tst1"
const OPENED_KEY = "FAKE_session_key_test1"
const OPENED_ID = "dur-new-on-studio"
const studioWorld = (): World => {
  const base = defaultWorld()
  const live = base.sessions[0]
  const listed = base.listing.revisions.at(-1)?.rows.find((row) => row.device === PEER)
  if (live === undefined || listed === undefined) throw new Error("the default world holds Studio's live session")
  const replying = { ...live, delegated: { data: { isStreaming: false, pendingDialogs: [] }, frames: [] } }
  const opened = { ...listed, session_id: OPENED_KEY, title: "Opened session", durable_id: OPENED_ID }
  return {
    ...base,
    endpoints: { [PEER]: [ENDPOINT] },
    primary: { [PEER]: ENDPOINT },
    endpointCommand: {
      data: { sessionId: "engine-routing-1", state: { sessionId: OPENED_ID, cwd: "/work" } },
      outcome: [{ state: "engine_applied", retryable: false }],
    },
    located: { [PEER]: { [OPENED_ID]: OPENED_KEY } },
    listing: {
      ...base.listing,
      revisions: base.listing.revisions.map((revision, index, all) =>
        index < all.length - 1 ? revision : { ...revision, rows: [...revision.rows, opened] },
      ),
    },
    sessions: [replying, { ...replying, session_id: OPENED_KEY }],
  }
}

const studioUnder = (home: string, world: World = studioWorld()) => {
  const stateDir = deviceServiceStateDir(process.platform, {}, home)
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  return startOwner(world, stateDir)
}

describe("omo SDK threads on another device through the root's own remote surface", () => {
  test("#given a signed-in root built with a home whose device service lists Studio #when threads.create names Studio #then the open reaches Studio's engine through that service", async () => {
    const home = tempDir("omo-sdk-remote-")
    const owner = await studioUnder(home)

    const created = await sdkUnder(home).threads.create({ device: "Studio", name: "lane on studio" })

    expect(created).toMatchObject({ kind: "ok", thread: OPENED_ID, device: PEER })
    expect(owner.state.commands.map((rpc) => rpc["type"])).toContain("open_session")
  })

  test("#given the device service under the root's home reports this device signed out #when threads.create names Studio #then it answers signed_out and nothing is opened there", async () => {
    const home = tempDir("omo-sdk-remote-")
    const world = studioWorld()
    const owner = await studioUnder(home, { ...world, status: { ...world.status, state: "signed_out" } })

    const created = await sdkUnder(home).threads.create({ device: "Studio", name: "lane on studio" })

    expect(created).toMatchObject({ kind: "error", error: { code: "signed_out" } })
    expect(owner.state.commands).toEqual([])
  })

  test("#given a root whose environment names no home and no device service #when threads.create names Studio #then it answers device_service_unavailable, never this process's own service", async () => {
    const created = await sdkUnder(undefined).threads.create({ device: "Studio", name: "lane on studio" })

    expect(created).toMatchObject({
      kind: "error",
      error: { code: "device_service_unavailable", details: { reason: "no_device_service" } },
    })
  })
})
