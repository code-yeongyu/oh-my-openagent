import { describe, expect, test } from "bun:test"
import { ApiRefusal, type Credentials } from "@oh-my-opencode/account-core"
import { createSession } from "@oh-my-opencode/account-core/session"
import { fakeApi, memorySecrets, refusal, temporaryHome } from "@oh-my-opencode/account-core/test-support"
import { type OmoResult, type OmoSdkPorts, type SignInProcess, type UserCode } from "."
import { testOmoSdk } from "./sdk-root.test-support"

const ORIGIN = "https://accounts.example.test"
const code: UserCode = {
  verificationUri: "https://signin.example.test/device?code=BCDF-GHJK",
  userCode: "BCDF-GHJK",
  matchingCode: "482 913",
  expiresAt: "2030-01-01T00:05:00.000Z",
}

type Run = {
  readonly args: readonly string[]
  readonly stdin: string
  readonly env: Readonly<Record<string, string | undefined>>
}

function scripted(lines: readonly unknown[], exit = 0): { process: SignInProcess; runs: Run[] } {
  const runs: Run[] = []
  return {
    runs,
    process: async ({ args, stdin, env, onLine }) => {
      runs.push({ args, stdin, env })
      for (const line of lines) onLine(typeof line === "string" ? line : JSON.stringify(line))
      return { code: exit }
    },
  }
}

const sdkWith = (ports: OmoSdkPorts) =>
  testOmoSdk({
    env: { OMO_SERVICE_API_URL: ORIGIN, PATH: "/usr/bin" },
    ports: { desktopLaunch: () => false, ...ports },
  })

const errorOf = <T>(result: OmoResult<T>) => {
  if (result.kind !== "error") throw new Error(`expected an error, got ${JSON.stringify(result)}`)
  return result.error
}

describe("account.signIn", () => {
  test("#given the sign-in verb approves #when signIn runs #then onUserCode gets the code once and the device comes back", async () => {
    const { process, runs } = scripted([
      { event: "code", ...code },
      "a stray line that is not JSON",
      { event: "code", ...code, userCode: "ZZZZ-ZZZZ" },
      { event: "signed_in", api: ORIGIN, device: { id: "dev-new", name: "device-b" }, deviceService: "on" },
    ])
    const shown: UserCode[] = []
    const result = await sdkWith({ signInProcess: process }).account.signIn({
      onUserCode: (value) => {
        shown.push(value)
      },
      deviceName: "device-b",
      replace: true,
    })
    expect(result).toEqual({
      kind: "ok",
      value: { device: { id: "dev-new", name: "device-b" }, deviceService: "on" },
    })
    expect(shown).toEqual([code])
    expect(runs.map((run) => run.args)).toEqual([["account", "sign-in", "--stdin"]])
    expect(runs.map((run) => JSON.parse(run.stdin))).toEqual([
      { deviceName: "device-b", replace: true, custodyRecordedByCaller: true },
    ])
    expect(runs[0]?.env["OMO_SERVICE_API_URL"]).toBe(ORIGIN)
  })

  // Code review 7202063494 (LOW) and the security read's M10: the shipped options never had to be enumerable, and the
  // root reads each of them once, from its copy.
  test("#given shipped options whose callback and signal are non-enumerable and whose deviceName counts its reads #when signIn runs #then the callback gets the code, the signal reaches the verb and each field is read once", async () => {
    // given
    const { process, runs } = scripted([
      { event: "code", ...code },
      { event: "signed_in", api: ORIGIN, device: { id: "dev-new", name: "device-b" }, deviceService: "on" },
    ])
    const shown: UserCode[] = []
    const controller = new AbortController()
    let nameReads = 0
    const options = {}
    Object.defineProperty(options, "onUserCode", { enumerable: false, value: (value: UserCode) => shown.push(value) })
    Object.defineProperty(options, "signal", { enumerable: false, value: controller.signal })
    Object.defineProperty(options, "deviceName", {
      enumerable: true,
      get() {
        nameReads += 1
        return "device-b"
      },
    })
    const signals: AbortSignal[] = []
    const watching: SignInProcess = async (input) => {
      signals.push(input.signal)
      return process(input)
    }

    // when
    const result = await sdkWith({ signInProcess: watching }).account.signIn(options as never)

    // then
    expect(result.kind).toBe("ok")
    expect(shown).toEqual([code])
    // The root records the call in custody itself, so the verb is told not to record it again (A1b, security design 8.2).
    expect(runs.map((run) => JSON.parse(run.stdin))).toEqual([
      { deviceName: "device-b", custodyRecordedByCaller: true },
    ])
    expect(nameReads).toBe(1)
    controller.abort()
    expect(signals.map((signal) => signal.aborted)).toEqual([true])
  })

  test("#given the verb refuses with the device limit #when signIn runs #then device_limit carries the devices", async () => {
    const devices = [{ id: "dev-a", name: "device-a" }]
    const { process } = scripted([
      { event: "code", ...code },
      { event: "refused", code: "device_limit", message: "limit", next_action: "remove one", details: { devices } },
    ])
    const error = errorOf(await sdkWith({ signInProcess: process }).account.signIn({ onUserCode: () => undefined }))
    expect(error).toMatchObject({ code: "device_limit", details: { devices } })
  })

  test("#given the verb exits without an outcome #when signIn runs #then it answers internal_error", async () => {
    const { process } = scripted([{ event: "code", ...code }], 1)
    expect(
      errorOf(await sdkWith({ signInProcess: process }).account.signIn({ onUserCode: () => undefined })).code,
    ).toBe("internal_error")
  })

  test("#given an onUserCode that throws #when the code then expires #then the answer names the callback's failure, not the process", async () => {
    const { process } = scripted([
      { event: "code", ...code },
      { event: "refused", code: "approval_expired", message: "expired", next_action: "start a new sign-in" },
    ])
    const error = errorOf(
      await sdkWith({ signInProcess: process }).account.signIn({
        onUserCode: () => {
          throw new TypeError("the code could not be shown")
        },
      }),
    )
    expect(error).toMatchObject({
      code: "internal_error",
      details: { reason: "on_user_code_failed", name: "TypeError" },
    })
  })

  test("#given an engine the omo launcher did not start #when signIn runs #then it refuses without running anything", async () => {
    const sdk = testOmoSdk({ env: {}, ports: { desktopLaunch: () => false } })
    expect(errorOf(await sdk.account.signIn({ onUserCode: () => undefined })).code).toBe("internal_error")
  })

  test("#given a desktop launch #when signIn runs #then it answers desktop_sign_in and runs no process", async () => {
    const { process, runs } = scripted([])
    const result = await sdkWith({ signInProcess: process, desktopLaunch: () => true }).account.signIn({
      onUserCode: () => undefined,
    })
    expect(errorOf(result).code).toBe("desktop_sign_in")
    expect(runs).toEqual([])
  })
})

const stored: Credentials = {
  accessToken: "access-fixture",
  accessTokenExpiresAt: "2030-01-01T00:00:00.000Z",
  refreshToken: "refresh-fixture",
  device: { id: "dev-a", name: "device-a" },
  signingPrivateKey: "signing-fixture",
  sealingPrivateKey: "sealing-fixture",
}

function account(initial: Record<string, string>) {
  const names = new Map(Object.entries(initial))
  const requests: { method: string; path: string; body?: unknown }[] = []
  const ports: OmoSdkPorts = {
    credentialStore: { read: async () => stored },
    session: {
      accessToken: async () => "access-fixture",
      request: async (path, init) => {
        const method = init.method ?? "GET"
        const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined
        requests.push({ method, path, ...(body === undefined ? {} : { body }) })
        if (method === "PATCH") {
          const id = decodeURIComponent(path.slice("/v1/devices/".length))
          if (!names.has(id)) throw new ApiRefusal("not_found", 404)
          names.set(id, body.name)
          return { device: { id, name: body.name } }
        }
        return { devices: [...names].map(([id, name]) => ({ id, name, revokedAt: null, current: id === "dev-a" })) }
      },
    },
  }
  return { ports, requests, names }
}

describe("a 404 from the account service (#14523)", () => {
  test("#given /v1/me answers 404 #when whoami runs #then not_found names the account, not a device", async () => {
    const api = fakeApi(() => refusal("not_found", undefined, 404))
    const store = memorySecrets().store(api)
    await store.write(stored)
    const session = createSession({
      api,
      store,
      home: await temporaryHome(),
      beforeKeysDiscarded: async () => undefined,
    })
    const error = errorOf(await sdkWith({ credentialStore: store, session }).account.whoami())
    expect({ code: error.code, resource: error.details?.["resource"] }).toEqual({
      code: "not_found",
      resource: "account",
    })
  })
})

describe("devices.rename", () => {
  test("#given a device of the account #when renamed #then the list read back names it and one PATCH was sent", async () => {
    const { ports, requests } = account({ "dev-a": "device-a", "dev-b": "device-b" })
    const result = await sdkWith(ports).devices.rename({ id: "dev-b", name: "device-b2" })
    expect(result).toEqual({ kind: "ok", value: { id: "dev-b", name: "device-b2", current: false } })
    expect(requests.filter((request) => request.method === "PATCH")).toEqual([
      { method: "PATCH", path: "/v1/devices/dev-b", body: { name: "device-b2" } },
    ])
  })

  test.each([
    ["an empty name", ""],
    ["a 129-character name", "n".repeat(129)],
  ])("#given %s #when renamed #then invalid_arguments and no request was sent (#14523)", async (_label, name) => {
    const { ports, requests } = account({ "dev-a": "device-a" })
    const result = await sdkWith(ports).devices.rename({ id: "dev-a", name })
    expect({ code: errorOf(result).code, requests }).toEqual({ code: "invalid_arguments", requests: [] })
  })

  // Review of #15803 (LOW): rename's deadline_ms runs on the root's remoteTimers port (shipped.ts), so a test clock, not
  // wall time, ends a held rename.
  test("#given a held rename and the root's timers #when the deadline passes on them #then timeout, and the PATCH was sent", async () => {
    const due: (() => void)[] = []
    const { ports, requests } = account({ "dev-a": "device-a" })
    const session = ports.session
    if (session === undefined) throw new Error("the fixture has a session port")
    const held: OmoSdkPorts = {
      ...ports,
      remoteTimers: { now: () => 0, after: (_ms, fire) => (due.push(fire), () => {}) },
      session: {
        ...session,
        request: async (path, init) => {
          if ((init.method ?? "GET") !== "PATCH") return session.request(path, init)
          requests.push({ method: "PATCH", path })
          const signal = init.signal
          if (signal === undefined || signal === null) throw new Error("the rename sends its signal")
          return new Promise((_, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
          )
        },
      },
    }
    const answer = sdkWith(held).devices.rename({ id: "dev-a", name: "renamed" }, { deadline_ms: 60_000 })
    while (!requests.some((request) => request.method === "PATCH")) await Promise.resolve()
    for (const fire of due) fire()
    expect(await answer).toMatchObject({ kind: "error", error: { code: "timeout" } })
  })

  // The CLI trims, then bounds (z.string().trim().min(1).max(128)); review of #15560 at edd31e0097, M4.
  test("#given a 128-character name with surrounding whitespace #when renamed #then it is accepted and sent trimmed", async () => {
    const { ports, requests } = account({ "dev-a": "device-a" })
    const name = "n".repeat(128)
    expect(await sdkWith(ports).devices.rename({ id: "dev-a", name: `  ${name} \n` })).toMatchObject({ kind: "ok" })
    expect(requests.filter((request) => request.method === "PATCH")).toEqual([
      { method: "PATCH", path: "/v1/devices/dev-a", body: { name } },
    ])
  })

  test("#given a 129-character name with surrounding whitespace #when renamed #then invalid_arguments and no request", async () => {
    const { ports, requests } = account({ "dev-a": "device-a" })
    const result = await sdkWith(ports).devices.rename({ id: "dev-a", name: ` ${"n".repeat(129)} ` })
    expect({ code: errorOf(result).code, requests }).toEqual({ code: "invalid_arguments", requests: [] })
  })

  test("#given an id the account does not have #when renamed #then not_found and every name is unchanged", async () => {
    const { ports, names } = account({ "dev-a": "device-a" })
    const result = await sdkWith(ports).devices.rename({ id: "dev-missing", name: "anything" })
    expect(errorOf(result).code).toBe("not_found")
    expect(Object.fromEntries(names)).toEqual({ "dev-a": "device-a" })
  })
})
