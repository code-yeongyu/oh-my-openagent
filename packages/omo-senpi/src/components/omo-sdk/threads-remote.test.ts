import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import net from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Credentials } from "@oh-my-opencode/account-core"
import { deviceServiceStateDir } from "@oh-my-opencode/device-service-core/state-dir"
import { SOCKET_FILE } from "../../../../device-service-core/src/local-api/access.ts"
import { readEndpointPort } from "../../../../device-service-core/src/local-api/transport.ts"
import {
  defaultWorld,
  PEER,
  SESSION_ID,
  type World,
} from "../../../../device-service-core/test/local-api/conformance/world.ts"
import { closeClients, startOwner } from "../remote/testing/fake-service"
import type { ThreadHost } from "../thread/tools/ports"
import type { SessionPort } from "./access"
import type { OmoSdk } from "."
import { testOmoSdk } from "./sdk-root.test-support"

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
const sdkUnder = (
  home: string | undefined,
  agentHome: string = home ?? tempDir("omo-sdk-agent-"),
  extra: {
    readonly env?: Readonly<Record<string, string>>
    readonly session?: SessionPort
    /** The process environment the agent-session gate reads; absent, no marker. */
    readonly markerEnv?: Readonly<Record<string, string>>
  } = {},
): OmoSdk => {
  const sdk = testOmoSdk(
    {
      ...(home === undefined ? {} : { home }),
      env: extra.env ?? {},
      cwd: agentHome,
      agentDir: join(agentHome, ".omo", "agent"),
      ports: {
        desktopLaunch: () => false,
        credentialStore: { read: async () => SIGNED_IN },
        host: idleHost(join(agentHome, "rpc.sock")),
        ...(extra.session === undefined ? {} : { session: extra.session }),
      },
    },
    { markerEnv: extra.markerEnv ?? {} },
  )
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
  // Studio's engine answers every session record as an idle session that starts a turn (a send's prompt).
  const reply = { isStreaming: false, pendingDialogs: [], pendingMessageCount: 0, disposition: "started", turnId: "7" }
  const replying = { ...live, delegated: { data: reply, frames: [] } }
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

  // #15691 security review (1): the root's script reaches Studio on the send-another-device line's leg (principal matrix
  // 4.1: a script takes the person leg), exactly what `omo thread send` sends: one plain prompt, never a delivery.
  test("#given the root's own remote surface #when a script sends to a thread on Studio #then Studio gets one plain prompt on the person leg and no delivery", async () => {
    const home = tempDir("omo-sdk-remote-")
    const owner = await studioUnder(home)

    const sent = await sdkUnder(home).threads.send({ thread: "Studio/Live session", message: "hello studio" })

    expect(sent).toMatchObject({ kind: "ok", device: PEER, deduplicated: false })
    expect(owner.state.commands).toEqual([
      { type: "prompt", sessionId: SESSION_ID, message: "hello studio", streamingBehavior: "followUp" },
    ])
  })
})

// #15691 security review (2): when the account cannot be read, an address that names another device is refused with
// that cause, never answered as a local miss that hides the device; only a bare address that misses here stays local.
describe("omo SDK threads naming another device the root cannot reach", () => {
  const unreached = {
    "this device is signed out": async (home: string) => {
      const world = studioWorld()
      await studioUnder(home, { ...world, status: { ...world.status, state: "signed_out" } })
      return sdkUnder(home)
    },
    "this device needs a sign-in": async (home: string) => {
      const world = studioWorld()
      await studioUnder(home, { ...world, status: { ...world.status, state: "sign_in_required" } })
      return sdkUnder(home)
    },
    "no device service is installed under the root's home": async (home: string) => {
      mkdirSync(deviceServiceStateDir(process.platform, {}, home), { recursive: true, mode: 0o700 })
      return sdkUnder(home)
    },
    "the root's environment names no device service": async (_home: string) => sdkUnder(undefined),
  } as const
  const CAUSE = {
    "this device is signed out": "signed_out",
    "this device needs a sign-in": "signed_out",
    "no device service is installed under the root's home": "device_service_unavailable",
    "the root's environment names no device service": "device_service_unavailable",
  } as const

  test.each(Object.keys(unreached) as (keyof typeof unreached)[])(
    "#given %s #when read and send name a thread on Studio #then each answers that cause naming Studio, and a bare name that misses stays not_found",
    async (given) => {
      const sdk = await unreached[given](tempDir("omo-sdk-unreached-"))

      const read = await sdk.threads.read({ thread: "Studio/Live session" })
      const sent = await sdk.threads.send({ thread: "Studio/Live session", message: "hello studio" })
      const local = await sdk.threads.read({ thread: "no-such-thread" })

      expect(read).toMatchObject({ kind: "error", error: { code: CAUSE[given], details: { device: "Studio" } } })
      expect(sent).toMatchObject({ kind: "error", error: { code: CAUSE[given], details: { device: "Studio" } } })
      expect(local).toMatchObject({ kind: "error", error: { code: "not_found" } })
    },
  )
})

// #15691 security review (3): the default surface opens no new network origin. During a remote create with an alias
// (the device service opens the thread, the account's alias registry resolves and claims the alias), every socket this
// process connects and every request it fetches is captured: the device service's socket under the root's state dir
// and the root's configured account origin are the only targets.
describe("omo SDK remote create: what the default surface connects to", () => {
  test("#given a root with a configured account origin #when it creates an aliased thread on Studio #then its only connect and fetch targets are the state dir's socket and that origin", async () => {
    const home = tempDir("omo-sdk-remote-")
    const origin = "https://accounts.omo.test"
    await studioUnder(home)
    const stateDir = deviceServiceStateDir(process.platform, {}, home)
    const connects = spyOn(net.Socket.prototype, "connect")
    const routes: string[] = []
    const fetched = spyOn(globalThis, "fetch").mockImplementation((async (input: Request | string | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      routes.push(url.pathname)
      // The alias is free, then claimed for the thread Studio opened.
      return url.pathname.endsWith("/resolve")
        ? Response.json({ error: { code: "alias_not_found", message: "no holder" } }, { status: 404 })
        : Response.json({ alias_value: "lane-15691", session_value: OPENED_ID, device: PEER })
    }) as typeof fetch)
    try {
      const sdk = sdkUnder(home, home, {
        env: { OMO_SERVICE_API_URL: origin },
        session: { accessToken: async () => "access-token-fixture", request: async () => new Response("{}") },
      })

      const created = await sdk.threads.create({ device: "Studio", name: "lane on studio", alias: "lane-15691" })

      expect(created).toMatchObject({ kind: "ok", thread: OPENED_ID, device: PEER })
      expect(routes).toEqual(["/v1/session-aliases/resolve", "/v1/session-aliases"])
      const targets = new Set([
        ...connects.mock.calls.map(([given]) => {
          // net.createConnection hands connect its normalized arguments, [options, listener], as one array.
          const options: unknown = Array.isArray(given) ? given[0] : given
          const { path, host, port } = Object(options) as { path?: string; host?: string; port?: number }
          return path === undefined ? `tcp:${host}:${port}` : `unix:${path}`
        }),
        ...fetched.mock.calls.map(([input]) => new URL(input instanceof Request ? input.url : String(input)).origin),
      ])
      // The device service listens on its state dir's socket, or on win32 on the loopback port its endpoint record names.
      const service =
        process.platform === "win32"
          ? `tcp:127.0.0.1:${readEndpointPort(stateDir)}`
          : `unix:${join(stateDir, SOCKET_FILE)}`
      expect(targets).toEqual(new Set([service, origin]))
    } finally {
      connects.mockRestore()
      fetched.mockRestore()
    }
  })
})

// #15691 security review (1): under the agent-session marker (#15669's gate, root/agent-gate.ts), a thread call on another
// device through the root's own remote surface meets the same gate rows as one on this device, before any member, port
// or device; a send to another device keeps the send-another-device leg, the same with the marker as without.
describe("the agent-session gate with the root's own remote surface", () => {
  const MARKED = { PI_CODING_AGENT: "true" }

  test("#given the marker #when a create on Studio asks a mode wider than ask #then it is refused exactly as the same create here, and nothing reaches Studio", async () => {
    const home = tempDir("omo-sdk-remote-gate-")
    const owner = await studioUnder(home)
    const marked = sdkUnder(home, home, { markerEnv: MARKED })

    const remote = await marked.threads.create({
      device: "Studio",
      name: "wide",
      permission_preset: "full-access",
    } as never)
    const local = await marked.threads.create({ name: "wide", permission_preset: "full-access" } as never)

    expect(remote).toMatchObject({
      kind: "error",
      error: { code: "sender_not_allowed", details: { reason: "agent_session" } },
    })
    expect(remote).toEqual(local)
    expect(owner.state.commands).toEqual([])
  })

  test("#given the marker #when a create on Studio asks ask #then the gate lets it through to Studio, as here", async () => {
    const home = tempDir("omo-sdk-remote-gate-")
    const owner = await studioUnder(home)

    const created = await sdkUnder(home, home, { markerEnv: MARKED }).threads.create({
      device: "Studio",
      name: "narrow",
      permission_preset: "ask",
    } as never)

    expect(created).not.toMatchObject({ error: { details: { reason: "agent_session" } } })
    expect(owner.state.commands.map((rpc) => rpc["type"])).toContain("open_session")
  })

  test("#given the marker #when a script sends to a thread on Studio #then Studio gets the same one plain prompt as without it, never a delivery", async () => {
    const sentTo = async (markerEnv: Readonly<Record<string, string>>) => {
      const home = tempDir("omo-sdk-remote-gate-")
      const owner = await studioUnder(home)
      const sent = await sdkUnder(home, home, { markerEnv }).threads.send({
        thread: "Studio/Live session",
        message: "hello studio",
      })
      return { sent, commands: owner.state.commands }
    }

    const marked = await sentTo(MARKED)
    const plain = await sentTo({})

    expect(marked.sent).toMatchObject({ kind: "ok", device: PEER })
    expect(marked.commands).toEqual([
      { type: "prompt", sessionId: SESSION_ID, message: "hello studio", streamingBehavior: "followUp" },
    ])
    expect(marked.commands).toEqual(plain.commands)
  })
})
