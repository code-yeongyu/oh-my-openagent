import { afterEach, describe, expect, onTestFinished, spyOn, test } from "bun:test"
import { generateKeyPairSync } from "node:crypto"
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  connectDeviceService,
  type DeviceService,
  deviceServiceEndpointPath,
} from "../../device-service-core/src/index.ts"
import { startFakeOwner, type FakeOwner } from "../../device-service-core/test/local-api/conformance/fake-owner.ts"
import { defaultWorld } from "../../device-service-core/test/local-api/conformance/world.ts"
import { createCredentialStore, credentialId, type CredentialStore } from "../../account-core/src/keystore"
import type { Credentials } from "../../account-core/src/protocol"
import { createSession, type DeviceServiceHandoff } from "../../account-core/src/session"
import { signedOutMarkerPath, writeSignedOutMarker } from "../../account-core/src/signed-out-marker"
import { fakeApi, grant, memorySecrets, minted, noOwnDevice, refusal } from "../../account-core/src/test-support"
import { accountStateNotice, classifyAccountShow } from "../../device-service-core/src/account-state"
import { readAccountInProcess } from "../account-show"
import { ACCOUNT_EXIT, runAccountVerb } from "../account-cli"
import { cliDeviceServiceHandoff, linkStoredSignIn } from "../device-service-handoff"

// Design D r9 sections 4-5, the omo CLI side: `omo login` and `omo account adopt` hand the keys they hold to the
// device service after the signed-out marker is gone; `omo account forget` (both forms) tells it to forget.

const owners: FakeOwner[] = []
const services: DeviceService[] = []
const dirs: string[] = []
afterEach(async () => {
  for (const service of services.splice(0)) service.close()
  for (const owner of owners.splice(0)) await owner.stop()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const temp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "omo-dsh-"))
  chmodSync(dir, 0o700)
  dirs.push(dir)
  return dir
}

const signedIn = (accountId?: string): Credentials => ({
  accessToken: "access-1",
  accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  refreshToken: "refresh-1",
  device: { id: "dev-self", name: "This Mac" },
  signingPrivateKey: generateKeyPairSync("ed25519")
    .privateKey.export({ format: "der", type: "pkcs8" })
    .toString("base64"),
  sealingPrivateKey: generateKeyPairSync("x25519")
    .privateKey.export({ format: "der", type: "pkcs8" })
    .toString("base64"),
  ...(accountId === undefined ? {} : { accountId }),
})

async function runningService(version = "0.1.3") {
  const stateDir = join(temp(), "ds")
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const owner = await startFakeOwner({ stateDir, world: { ...defaultWorld(), service_version: version } })
  owners.push(owner)
  const connect = async () => {
    const service = await connectDeviceService({ version: "5.1.60", stateDir })
    services.push(service)
    return service
  }
  return { owner, stateDir, connect }
}

const me: typeof fetch = Object.assign(
  async (input: Parameters<typeof fetch>[0]) =>
    String(input).endsWith("/v1/me")
      ? Response.json({ account: { id: "acct_from_me" } })
      : new Response("{}", { status: 404 }),
  { preconnect: fetch.preconnect },
)

describe("the omo CLI device service hand-off", () => {
  test("a sign-in that names its account hands account and keys to the service", async () => {
    const s = await runningService()
    const credential = signedIn("acct_42")
    await cliDeviceServiceHandoff({
      api: "http://127.0.0.1:9",
      stateDir: s.stateDir,
      connect: s.connect,
      fetch: me,
      log: () => {},
    }).adopt(credential)
    expect(s.owner.state.adoptRequests).toEqual([
      expect.objectContaining({
        account: "acct_42",
        device: credential.device,
        signing_private_key: credential.signingPrivateKey,
      }),
    ])
  })

  test("a sign-in that names no account asks the service API with the in-memory token, never the store", async () => {
    const s = await runningService()
    await cliDeviceServiceHandoff({
      api: "http://127.0.0.1:9",
      stateDir: s.stateDir,
      connect: s.connect,
      fetch: me,
      log: () => {},
    }).adopt(signedIn())
    expect(s.owner.state.adoptRequests.map((request) => request["account"])).toEqual(["acct_from_me"])
  })

  test("with no running service a sign-in asks nothing and reports nothing", async () => {
    const lines: string[] = []
    let fetched = 0
    const counting: typeof fetch = Object.assign(
      async (input: Parameters<typeof fetch>[0]) => {
        fetched += 1
        return me(input)
      },
      { preconnect: fetch.preconnect },
    )
    await cliDeviceServiceHandoff({
      api: "http://127.0.0.1:9",
      stateDir: join(temp(), "ds"),
      fetch: counting,
      log: (line) => lines.push(line),
    }).adopt(signedIn())
    expect([fetched, lines]).toEqual([0, []])
  })

  test("forget tells a running service to forget the device", async () => {
    const s = await runningService()
    await cliDeviceServiceHandoff({
      api: "http://127.0.0.1:9",
      stateDir: s.stateDir,
      connect: s.connect,
      fetch: me,
      log: () => {},
    }).forget()
    expect(s.owner.state.log).toEqual(["device.forget"])
  })

  // #6503: the machine's device service holds its one account device; omo login reads it instead of minting another.
  test("machineDevice names the device a running service holds, parked included, and absent when no service runs", async () => {
    const s = await runningService()
    const handoff = cliDeviceServiceHandoff({
      api: "http://127.0.0.1:9",
      stateDir: s.stateDir,
      connect: s.connect,
      fetch: me,
      log: () => {},
    })
    expect(await handoff.machineDevice?.()).toEqual({ kind: "held", device: { id: "dev-self", name: "This Mac" } })
    s.owner.state.status = { ...s.owner.state.status, state: "sign_in_required" }
    expect(await handoff.machineDevice?.()).toEqual({ kind: "held", device: { id: "dev-self", name: "This Mac" } })
    const none = cliDeviceServiceHandoff({
      api: "http://127.0.0.1:9",
      stateDir: join(temp(), "ds"),
      fetch: me,
      log: () => {},
    })
    expect(await none.machineDevice?.()).toEqual({ kind: "absent" })
  })

  test.each(["missing", "unreadable"])(
    "#given a parked socket owner and a %s CLI credential state #then sign-in refuses before enrollment or consent",
    async (condition) => {
      const s = await runningService()
      s.owner.state.status = { ...s.owner.state.status, state: "sign_in_required" }
      const requests: string[] = []
      const api = fakeApi((request) => {
        const path = new URL(request.url).pathname
        requests.push(path)
        if (path === "/v1/health") return Response.json({ ok: true })
        return Response.json(path === "/v1/device/code" ? minted : grant)
      })
      const deviceService = cliDeviceServiceHandoff({ api, stateDir: s.stateDir, connect: s.connect, log: () => {} })
      const secrets = memorySecrets()
      const store = secrets.store(api)
      if (condition === "unreadable") {
        await store.write(signedIn("account"))
        for (const key of secrets.values.keys()) secrets.values.set(key, "not JSON")
      }
      const original = new Map(secrets.values)
      const home = temp()
      const lines: string[] = []
      const run = (args: string[], stdin = "") =>
        runAccountVerb(
          {
            api,
            store,
            home,
            deviceService,
            pinDir: () => join(home, "pins"),
            readStdin: async () => stdin,
            output: (line) => lines.push(line),
            error: () => {},
            sleep: async () => {},
          },
          args,
        )
      for (const input of [{ deviceCode: minted }, { replace: true }, {}]) {
        lines.length = 0
        const code = await run(["sign-in", "--stdin"], JSON.stringify(input))
        expect({ requests, code, events: lines.map((line) => JSON.parse(line)) }).toMatchObject({
          requests: [],
          code: ACCOUNT_EXIT.conflict,
          events: [{ event: "refused", code: "held_by_device_service" }],
        })
        expect(lines).toHaveLength(1)
        const action = JSON.parse(lines[0] ?? "{}").next_action
        expect(action).toContain("omo account forget")
        expect(action).toContain("new device")
        expect(action).not.toContain("omo login")
      }
      expect(secrets.values).toEqual(original)
      expect(s.owner.state.adoptRequests).toHaveLength(0)
      expect(s.owner.state.status.device?.id).toBe("dev-self")
      lines.length = 0
      expect(await run(["show"])).toBe(ACCOUNT_EXIT.ok)
      const device = { id: "dev-self", name: "This Mac" }
      expect(JSON.parse(lines.join(""))).toMatchObject({ signedIn: false, heldDevice: device })
      const remote = classifyAccountShow(
        await readAccountInProcess(
          () => {},
          () => store,
          deviceService.machineDevice,
        ),
      )
      expect(remote).toEqual({ kind: "held_by_device_service", device })
      expect(accountStateNotice(remote)).toContain("omo account forget")
      expect(accountStateNotice(remote)).not.toContain("repair the same device")
      expect(requests).toEqual([])
    },
  )

  test("#given an endpoint file nothing answers #when machineDevice reads it #then it is not-responding, not absent", async () => {
    const stateDir = join(temp(), "ds")
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    await Bun.write(deviceServiceEndpointPath(stateDir), "")
    const lines: string[] = []
    const handoff = cliDeviceServiceHandoff({
      api: "http://127.0.0.1:9",
      stateDir,
      fetch: me,
      log: (line) => lines.push(line),
      connect: async () => {
        throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })
      },
    })
    const state = await handoff.machineDevice?.()
    expect(state?.kind).toBe("unknown")
    expect(state && state.kind === "unknown" ? state.reason : "").toContain("dead_endpoint")
    // #13096 review LOW: the sign-in refusal names the leftover file to remove, and nothing on stderr claims the opposite
    // ("treated as not running") just before it.
    expect(state && state.kind === "unknown" ? state.endpoint : "").toBe(deviceServiceEndpointPath(stateDir))
    expect(lines.filter((line) => line.includes("treated as not running"))).toEqual([])
  })

  test("#given a service that left its endpoint and does not answer #when a sign-in hands its keys over #then the line names the cause and the step that clears it", async () => {
    const stateDir = join(temp(), "ds")
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    await Bun.write(deviceServiceEndpointPath(stateDir), "")
    const lines: string[] = []
    const handoff = cliDeviceServiceHandoff({
      api: "http://127.0.0.1:9",
      stateDir,
      fetch: me,
      log: (line) => lines.push(line),
      connect: async () => {
        throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), { code: "ECONNREFUSED" })
      },
    })
    await handoff.adopt(signedIn("acct_42"))
    const line =
      "OmO device service: this sign-in did not reach it, so remote sessions stay signed out on this device: the device service is not running (dead_endpoint: connect ECONNREFUSED 127.0.0.1:1). Run `omo remote enable`, then start omo once to hand the sign-in over."
    expect(lines).toEqual([line])
    // `omo login` reads this to fail instead of reporting success (omo#14471).
    expect(handoff.notHanded?.()).toBe(line)
  })

  test("#given the account read fails #when a sign-in hands its keys over #then the hand-off reports it as not handed, with the step that clears it", async () => {
    const stateDir = join(temp(), "ds")
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    await Bun.write(deviceServiceEndpointPath(stateDir), "")
    const lines: string[] = []
    const handoff = cliDeviceServiceHandoff({
      api: "http://127.0.0.1:9",
      stateDir,
      fetch: Object.assign(async () => new Response("", { status: 500 }), { preconnect: fetch.preconnect }),
      log: (line) => lines.push(line),
      connect: async () => {
        throw new Error("never reached: the account read fails first")
      },
    })
    await handoff.adopt(signedIn())
    expect(lines).toEqual([
      "OmO device service: this sign-in did not reach it, so remote sessions stay signed out on this device: the account read failed (500). Run `omo remote enable`, then start omo once to hand the sign-in over.",
    ])
    expect(handoff.notHanded?.()).toBe(lines[0])
  })

  test("#given a running service #when a sign-in hands its keys over #then nothing is reported as not handed", async () => {
    const s = await runningService()
    const handoff = cliDeviceServiceHandoff({
      api: "http://127.0.0.1:9",
      stateDir: s.stateDir,
      connect: s.connect,
      fetch: me,
      log: () => {},
    })
    await handoff.adopt(signedIn("acct_42"))
    expect(s.owner.state.adoptRequests).toHaveLength(1)
    expect(handoff.notHanded?.()).toBeUndefined()
  })

  test("a failure is reported on the log and never fails the sign-in or sign-out", async () => {
    const stateDir = join(temp(), "ds")
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    // An endpoint file that exists but answers nothing a client can use.
    await Bun.write(deviceServiceEndpointPath(stateDir), "")
    const lines: string[] = []
    const handoff = cliDeviceServiceHandoff({
      api: "http://127.0.0.1:9",
      stateDir,
      fetch: me,
      log: (line) => lines.push(line),
      connect: async () => {
        throw new Error("handshake refused")
      },
    })
    await handoff.adopt(signedIn("acct_42"))
    await handoff.forget()
    expect(lines).toHaveLength(2)
  })
})

describe.skipIf(process.platform === "win32")("a relayd that died and left its endpoint file behind", () => {
  test("sign-in, omo account adopt and every sign-out still succeed, each with one log line", async () => {
    const stateDir = join(temp(), "ds")
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    const endpoint = deviceServiceEndpointPath(stateDir)
    const server = createServer()
    await new Promise<void>((resolve) => server.listen(endpoint, resolve))
    linkSync(endpoint, `${endpoint}.kept`)
    await new Promise<void>((resolve) => server.close(() => resolve()))
    renameSync(`${endpoint}.kept`, endpoint)
    chmodSync(endpoint, 0o600)
    const lines: string[] = []
    const deviceService = cliDeviceServiceHandoff({
      api: "http://127.0.0.1:9",
      stateDir,
      fetch: me,
      log: (line) => lines.push(line),
      connect: () => connectDeviceService({ version: "5.1.60", stateDir }),
    })
    let value = null as Credentials | null
    const store: CredentialStore = {
      read: async () => value,
      readAuthoritative: async () => value,
      write: async (next) => {
        value = next
      },
      clear: async () => {
        value = null
      },
    }
    const home = temp()
    const session = createSession({
      api: "http://127.0.0.1:9",
      store,
      home,
      beforeKeysDiscarded: async () => undefined,
      deviceService,
    })
    const signedInCredential = signedIn("acct_42")
    await session.save(signedInCredential)
    expect(value).toEqual(signedInCredential)
    await session.forget()
    expect(value).toBeNull()
    const adopt = await runAccountVerb(
      {
        api: "http://127.0.0.1:9",
        store,
        home,
        deviceService,
        pinDir: () => join(home, "pins"),
        readStdin: async () => JSON.stringify(signedIn("acct_42")),
        output: () => {},
        error: () => {},
      },
      ["adopt"],
    )
    expect(adopt).toBe(ACCOUNT_EXIT.ok)
    expect(lines).toHaveLength(3)
  })
})

describe("omo account verbs and the device service", () => {
  const EXPIRED = "2000-01-01T00:00:00.000Z"
  /** An account service that renews or refuses, and answers /v1/me only to the renewed token. */
  const accountService = (refresh: () => Response) =>
    fakeApi((request) => {
      const { pathname } = new URL(request.url)
      if (pathname === "/v1/session/refresh") return refresh()
      if (pathname === "/v1/me")
        return request.headers.get("authorization") === "Bearer renewed"
          ? Response.json({ account: { id: "acct_renewed" } })
          : refusal("unauthorized", undefined, 401)
      return noOwnDevice(request) ?? new Response("{}", { status: 404 })
    })
  const renewed = () =>
    Response.json({
      accessToken: "renewed",
      accessTokenExpiresAt: "2099-01-01T00:00:00.000Z",
      refreshToken: "refresh-2",
    })

  test.each([
    ["is renewed", renewed, ACCOUNT_EXIT.ok, "adopted", ["acct_renewed"], 0],
    ["has ended", () => refusal("invalid_grant", undefined, 401), ACCOUNT_EXIT.ended, "ended", [], 1],
    ["cannot be renewed now", () => refusal("rate_limited", undefined, 429), ACCOUNT_EXIT.ok, "adopted", [], 1],
  ])(
    "#given an adopted sign-in without an account whose token expired #when it %s #then the reply and the service agree (#16675)",
    async (_name, refresh, exit, key, accounts, notHanded) => {
      const s = await runningService()
      const api = accountService(refresh)
      const lines: string[] = []
      const replies: Record<string, unknown>[] = []
      const home = temp()
      const code = await runAccountVerb(
        {
          api,
          store: memorySecrets().store(api),
          home,
          deviceService: cliDeviceServiceHandoff({
            api,
            stateDir: s.stateDir,
            connect: s.connect,
            log: (line) => lines.push(line),
          }),
          pinDir: () => join(home, "pins"),
          readStdin: async () => JSON.stringify({ ...signedIn(), accessTokenExpiresAt: EXPIRED }),
          output: (line) => replies.push(JSON.parse(line)),
          error: () => {},
        },
        ["adopt"],
      )
      expect([code, replies.map((reply) => key in reply)]).toEqual([exit, [true]])
      expect(s.owner.state.adoptRequests.map((request) => request["account"])).toEqual(accounts)
      expect(lines.filter((line) => line.includes("did not reach it"))).toHaveLength(notHanded)
      expect(lines.join()).not.toContain("(401)")
    },
  )

  test.each([
    ["is renewed", renewed, "linked", ["acct_renewed"]],
    ["has ended", () => refusal("invalid_grant", undefined, 401), "signed_out", []],
  ] as const)(
    "#given a stored sign-in whose token expired #when omo remote enable links it and it %s #then the answer says so (#16675)",
    async (_name, refresh, answer, accounts) => {
      const s = await runningService()
      const api = accountService(refresh)
      const store = {
        secrets: memorySecrets().api,
        platform: "win32",
        lockProbe: async () => "unlocked" as const,
        notice: () => {},
      } as const
      await createCredentialStore(api, store).write({ ...signedIn(), accessTokenExpiresAt: EXPIRED })
      const handoff = cliDeviceServiceHandoff({ api, stateDir: s.stateDir, connect: s.connect, log: () => {} })
      expect(await linkStoredSignIn(api, handoff, store)).toBe(answer)
      expect(s.owner.state.adoptRequests.map((request) => request["account"])).toEqual([...accounts])
    },
  )

  test("#given an account read that never answers #when its limit passes #then the hand-off ends and says so", async () => {
    const s = await runningService()
    const limit = spyOn(AbortSignal, "timeout").mockImplementation(() =>
      AbortSignal.abort(new DOMException("The operation timed out.", "TimeoutError")),
    )
    onTestFinished(() => limit.mockRestore())
    const stalled = async (_url: unknown, init?: RequestInit) => {
      init?.signal?.throwIfAborted()
      return new Promise<Response>(() => undefined)
    }
    const handoff = cliDeviceServiceHandoff({
      api: "http://127.0.0.1:9",
      stateDir: s.stateDir,
      connect: s.connect,
      fetch: Object.assign(stalled, { preconnect: fetch.preconnect }),
      log: () => {},
    })
    await handoff.adopt(signedIn())
    expect(handoff.notHanded?.()).toContain("timed out")
  })

  test.each([
    ["names its account", "acct_42", true],
    ["finds no device service", undefined, false],
  ])("#given a sign-in that %s #then nothing is renewed (#16675)", async (_name, account, running) => {
    const s = running ? await runningService() : { stateDir: join(temp(), "ds"), connect: undefined }
    let asked = 0
    await cliDeviceServiceHandoff({
      api: "http://127.0.0.1:9",
      stateDir: s.stateDir,
      ...(s.connect === undefined ? {} : { connect: s.connect }),
      fetch: me,
      log: () => {},
    }).adopt(signedIn(account), async () => {
      asked += 1
      return null
    })
    expect(asked).toBe(0)
  })

  function machine(initial: Credentials | null) {
    const home = temp()
    const api = "http://127.0.0.1:9"
    let value = initial
    const store: CredentialStore = {
      read: async () => value,
      readAuthoritative: async () => value,
      write: async (next) => {
        value = next
      },
      clear: async () => {
        value = null
      },
    }
    const markerPath = signedOutMarkerPath(home, credentialId(api))
    const events: string[] = []
    const handed: Credentials[] = []
    const deviceService: DeviceServiceHandoff = {
      adopt: async (credentials) => {
        events.push(`adopt marker=${existsSync(markerPath) ? "present" : "absent"}`)
        handed.push(credentials)
      },
      forget: async () => {
        events.push("forget")
      },
    }
    const account = (args: string[], stdin = "") =>
      runAccountVerb(
        {
          api,
          store,
          home,
          deviceService,
          pinDir: () => join(home, "pins"),
          readStdin: async () => stdin,
          output: () => {},
          error: () => {},
        },
        args,
      )
    return { account, markerPath, events, handed }
  }

  test("adopt deletes the signed-out marker, then hands the adopted keys over", async () => {
    const m = machine(null)
    await writeSignedOutMarker(m.markerPath, "dev-old")
    const incoming = signedIn("acct_42")
    expect(await m.account(["adopt"], JSON.stringify(incoming))).toBe(ACCOUNT_EXIT.ok)
    expect(m.events).toEqual(["adopt marker=absent"])
    expect(m.handed.map((credential) => credential.device.id)).toEqual(["dev-self"])
  })

  test("forget forgets the device", async () => {
    const m = machine(signedIn("acct_42"))
    expect(await m.account(["forget"])).toBe(ACCOUNT_EXIT.ok)
    expect(m.events).toEqual(["forget"])
  })

  test("forget --device forgets the device", async () => {
    const m = machine(signedIn("acct_42"))
    expect(await m.account(["forget", "--device", "dev-self"])).toBe(ACCOUNT_EXIT.ok)
    expect(m.events).toEqual(["forget"])
  })

  test("forget --device naming another device is no sign-out and forgets nothing", async () => {
    const m = machine(signedIn("acct_42"))
    expect(await m.account(["forget", "--device", "dev-other"])).toBe(ACCOUNT_EXIT.conflict)
    expect(m.events).toEqual([])
  })
})
