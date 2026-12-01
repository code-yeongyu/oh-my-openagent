import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { untilStopped } from "../../thread/control/resume"
import { createGatewayStore, type GatewayStore } from "../../thread/gateway/store"
import type { RemoteThreadSurface } from "../../thread/remote/ports"
import type { ThreadHost } from "../../thread/tools/ports"

import { type DeviceServiceStatusPort, type OmoSdk } from ".."
import { testOmoSdk } from "../sdk-root.test-support"
import type { CallOptions } from "../contract"
import { ROOT_RACED_CALLS } from "../contract/cancellation"
import { ROOT_DISPOSED } from "./assemble"

// The env names a home of its own: a root given an env resolves its device service there, never this process's home
// (#15214); the injected status port answers before any service is reached.
const SANDBOX_HOME = join(tmpdir(), "omo-sdk-call-conventions-home")
const env = { OMO_SERVICE_API_URL: "https://accounts.example.test", HOME: SANDBOX_HOME, USERPROFILE: SANDBOX_HOME }

// The port answers no_answer once the signal it was handed aborts, as the real reader does when its wait is stopped.
function signalledPort() {
  const handed: (AbortSignal | undefined)[] = []
  const port: DeviceServiceStatusPort = ({ signal }) => {
    handed.push(signal)
    if (signal === undefined) return Promise.resolve("not_running")
    if (signal.aborted) return Promise.resolve("no_answer")
    return new Promise((resolve) => signal.addEventListener("abort", () => resolve("no_answer"), { once: true }))
  }
  return { port, handed }
}

describe("deviceService.status keeps both call conventions", () => {
  test("#given the shipped one-argument call with a signal #when it is aborted #then the port got that signal and the answer is no_answer", async () => {
    const { port, handed } = signalledPort()
    const sdk = testOmoSdk({ env, cwd: tmpdir(), ports: { deviceServiceStatus: port } })
    const stop = new AbortController()
    const answer = sdk.deviceService.status({ signal: stop.signal })
    stop.abort()
    expect(await answer).toMatchObject({ kind: "ok", value: { state: "no_answer" } })
    expect(handed).toEqual([stop.signal])
  })

  test("#given the root call with its signal in the call options #when it is aborted #then the port's wait stops and the answer is no_answer", async () => {
    const { port, handed } = signalledPort()
    const sdk = testOmoSdk({ env, cwd: tmpdir(), ports: { deviceServiceStatus: port } })
    const stop = new AbortController()
    const answer = sdk.deviceService.status({}, { signal: stop.signal })
    stop.abort()
    expect(await answer).toMatchObject({ kind: "ok", value: { state: "no_answer" } })
    expect(handed[0]?.aborted).toBe(true)
  })

  test("#given the root call with a deadline in the call options #when the deadline passes #then the port's wait stops and the answer is no_answer", async () => {
    const { port } = signalledPort()
    const sdk = testOmoSdk({ env, cwd: tmpdir(), ports: { deviceServiceStatus: port } })
    expect(await sdk.deviceService.status({}, { deadline_ms: 1 })).toMatchObject({
      kind: "ok",
      value: { state: "no_answer" },
    })
  })
})

// The calls the root honours by racing the answer (contract/cancellation.ts ROOT_RACED_CALLS, design lane ruling (A)):
// their core is not handed the signal, so a late result and a late rejection must never surface. The harness map is keyed
// by that list, so a call added to it without its cases does not compile.
type RacedCall = (typeof ROOT_RACED_CALLS)[number]
type Held = {
  readonly sdk: OmoSdk
  readonly inRead: Promise<void>
  readonly uses: readonly string[]
  readonly settle: (outcome: { ok: unknown } | { fail: unknown }) => void
}
// One read the test holds open: it records its use, says when it was entered and settles when the test says so.
const heldPort = () => {
  let settle: ((outcome: { ok: unknown } | { fail: unknown }) => void) | undefined
  let entered: (() => void) | undefined
  const inRead = new Promise<void>((resolve) => {
    entered = resolve
  })
  const uses: string[] = []
  const read = (use: string): Promise<never> => {
    uses.push(use)
    entered?.()
    return new Promise((resolve, reject) => {
      settle = (outcome) => ("ok" in outcome ? resolve(outcome.ok as never) : reject(outcome.fail))
    })
  }
  return { inRead, uses, read, settle: (outcome: { ok: unknown } | { fail: unknown }) => settle?.(outcome) }
}
const signedIn = { device: { id: "dev-1", name: "laptop" }, accessToken: "t" }
const heldAccountRead = (): Held => {
  const { read, ...held } = heldPort()
  const sdk = testOmoSdk({
    env,
    cwd: tmpdir(),
    ports: {
      desktopLaunch: () => false,
      credentialStore: { read: async () => signedIn as never },
      session: { accessToken: async () => "t", request: (async (path: string) => await read(path)) as never },
    },
  })
  return { sdk, ...held }
}
const heldRoots: { readonly sdk: OmoSdk; readonly agentDir: string }[] = []
afterEach(async () => {
  for (const { sdk, agentDir } of heldRoots.splice(0)) {
    await sdk.dispose()
    rmSync(agentDir, { recursive: true, force: true })
  }
})
// threads.harnesses reads the host's protocol capabilities (tools/harnesses.ts), which take no signal.
const heldCapabilitiesRead = (): Held => {
  const { read, ...held } = heldPort()
  const agentDir = mkdtempSync(join(tmpdir(), "omo-sdk-raced-harnesses-"))
  const host = {
    socket: join(agentDir, "rpc.sock"),
    listSessions: async () => [],
    capabilities: async () => await read("get_protocol_info"),
  } as unknown as ThreadHost
  const sdk = testOmoSdk({ env, cwd: agentDir, agentDir, ports: { host, store: createGatewayStore({ agentDir }) } })
  heldRoots.push({ sdk, agentDir })
  return { sdk, ...held }
}
// threads.devices reads the account roster through the remote port (tools/devices.ts), which takes no signal.
const heldRosterRead = (): Held => {
  const { read, ...held } = heldPort()
  const agentDir = mkdtempSync(join(tmpdir(), "omo-sdk-raced-devices-"))
  const host = { socket: join(agentDir, "rpc.sock"), listSessions: async () => [] } as unknown as ThreadHost
  const remote = {
    client: {
      service: { status: async () => ({ kind: "ok", value: { state: "connected", device: { id: "here" } } }) },
    },
    sessions: { devices: async () => await read("devices.list"), thisDeviceName: async () => "this mac" },
    chain: {},
  } as unknown as RemoteThreadSurface
  const sdk = testOmoSdk({
    env,
    cwd: agentDir,
    agentDir,
    ports: { host, remote, store: createGatewayStore({ agentDir }) },
  })
  heldRoots.push({ sdk, agentDir })
  return { sdk, ...held }
}
// threads.messages: the engine's getMessages for a session this device's host lists is the held read.
const heldMessagesRead = (): Held => {
  const { read, ...held } = heldPort()
  const agentDir = mkdtempSync(join(tmpdir(), "omo-sdk-raced-messages-"))
  const session = { sessionId: "rpc-t-1", durableSessionId: "t-1", cwd: agentDir, name: "lane", status: "open" }
  const host = {
    socket: join(agentDir, "rpc.sock"),
    listSessions: async () => [session],
    getMessages: async (sessionId: string) => await read(`getMessages ${sessionId}`),
  } as unknown as ThreadHost
  const sdk = testOmoSdk({ env, cwd: agentDir, agentDir, ports: { host, store: createGatewayStore({ agentDir }) } })
  heldRoots.push({ sdk, agentDir })
  return { sdk, ...held }
}
// threads.extensions.sessionOps reads the store's declared session ops (store.sessionCallableOps), which take no signal;
// only a session root reaches the read (S0 4.1).
const heldSessionOpsRead = (): Held => {
  const { read, ...held } = heldPort()
  const agentDir = mkdtempSync(join(tmpdir(), "omo-sdk-raced-session-ops-"))
  const store = {
    sessionCallableOps: async () => await read("session_callable_ops"),
    dispose: async () => undefined,
  } as unknown as GatewayStore
  const sdk = testOmoSdk({
    env,
    cwd: agentDir,
    agentDir,
    principal: { kind: "session", session_id: "01-session" },
    ports: { store },
  })
  heldRoots.push({ sdk, agentDir })
  return { sdk, ...held }
}
// threads.models reads the engine's models.list through the engine port (root/thread-models.ts), which takes no signal.
const heldEngineRead = (): Held => {
  const { read, ...held } = heldPort()
  const sdk = testOmoSdk({
    env,
    cwd: tmpdir(),
    ports: { engine: { models: { list: (async () => await read("models.list")) as never } } },
  })
  return { sdk, ...held }
}
const RACED: Readonly<
  Record<
    RacedCall,
    {
      readonly call: (sdk: OmoSdk, options?: CallOptions) => Promise<unknown>
      readonly late: unknown
      readonly held: () => Held
    }
  >
> = {
  "account.devices": {
    call: (sdk, options) => sdk.account.devices({}, options),
    late: { devices: [] },
    held: heldAccountRead,
  },
  "threads.messages": {
    call: (sdk, options) => sdk.threads.messages({ thread: "t-1" }, options),
    late: [],
    held: heldMessagesRead,
  },
  "threads.harnesses": {
    call: (sdk, options) => sdk.threads.harnesses({}, options),
    late: ["open_session_fork"],
    held: heldCapabilitiesRead,
  },
  "threads.devices": {
    call: (sdk, options) => sdk.threads.devices({}, options),
    late: [],
    held: heldRosterRead,
  },
  "threads.extensions.sessionOps": {
    call: (sdk, options) => sdk.threads.extensions.sessionOps({}, options),
    late: [],
    held: heldSessionOpsRead,
  },
  // threads.read on an engine without get_entries reads the same held getMessages.
  "threads.read": {
    call: (sdk, options) => sdk.threads.read({ thread: "t-1" }, options),
    late: [],
    held: heldMessagesRead,
  },
  "threads.models": {
    call: (sdk, options) => sdk.threads.models({ harness: "omo" }, options),
    late: { kind: "ok", value: { models: [] } },
    held: heldEngineRead,
  },
}
const unhandled: unknown[] = []
const onUnhandled = (reason: unknown) => unhandled.push(reason)

// account.devices is the shipped member whose account read takes no signal (omo-sdk/account/index.ts): it must stay on the
// raced list, or the cases below run for nothing and its caller's signal is ignored (security review 6083883051, L2).
test("#given the contract's raced-call list #then it holds account.devices and the harness covers exactly that list", () => {
  expect(ROOT_RACED_CALLS).toContain("account.devices")
  expect(Object.keys(RACED).toSorted()).toEqual([...ROOT_RACED_CALLS].toSorted())
})

for (const key of ROOT_RACED_CALLS) {
  const { call, late, held } = RACED[key]
  describe(`${key} honours signal and deadline_ms on its answer`, () => {
    // An already-aborted signal answers cancelled without starting the read (security review 6083883051, L1).
    test("#given a signal aborted before the call #then the answer is cancelled and the read never starts", async () => {
      const { sdk, uses } = held()
      const stop = new AbortController()
      stop.abort()
      expect(await call(sdk, { signal: stop.signal })).toMatchObject({ kind: "error", error: { code: "cancelled" } })
      expect(uses).toEqual([])
    })

    test("#given a read in flight #when the caller's signal aborts #then the answer is cancelled and a late answer of the read is dropped", async () => {
      process.on("unhandledRejection", onUnhandled)
      try {
        const { sdk, inRead, settle } = held()
        const stop = new AbortController()
        const answer = call(sdk, { signal: stop.signal })
        await inRead
        stop.abort()
        expect(await answer).toMatchObject({ kind: "error", error: { code: "cancelled" } })
        settle({ ok: late })
        await new Promise((resolve) => setImmediate(resolve))
        expect(unhandled).toEqual([])
      } finally {
        process.off("unhandledRejection", onUnhandled)
      }
    })

    test("#given a read in flight #when the deadline passes and the read then fails #then the answer is timeout and the failure surfaces nowhere", async () => {
      process.on("unhandledRejection", onUnhandled)
      try {
        const { sdk, inRead, settle } = held()
        const answer = call(sdk, { deadline_ms: 1 })
        await inRead
        expect(await answer).toMatchObject({ kind: "error", error: { code: "timeout" } })
        settle({ fail: new Error("late failure") })
        await new Promise((resolve) => setImmediate(resolve))
        expect(unhandled).toEqual([])
      } finally {
        process.off("unhandledRejection", onUnhandled)
      }
    })

    test("#given a read in flight #when the root is disposed and the port then answers #then the call answers what the port did and the next call is refused with no port use", async () => {
      const { sdk, inRead, uses, settle } = held()
      const answer = call(sdk)
      await inRead

      const disposed = sdk.dispose()
      settle({ ok: late })

      expect(await answer).toMatchObject({ kind: "ok" })
      await disposed
      const after = uses.length
      expect(await call(sdk)).toEqual({ kind: "error", error: ROOT_DISPOSED })
      expect(uses.length).toBe(after)
    })
  })
}

// threads.resume's core takes the signal and deadline itself (contract/cancellation.ts): the host's guarded resume is
// handed the stop and, like the socket path, gives up once it fires before resume_session is written.
async function heldResume(run: (sdk: OmoSdk, held: { entered: Promise<void>; stops: AbortSignal[] }) => Promise<void>) {
  const agentDir = mkdtempSync(join(tmpdir(), "omo-sdk-resume-stop-"))
  const stops: AbortSignal[] = []
  let enter = () => {}
  const entered = new Promise<void>((resolve) => {
    enter = resolve
  })
  const session = { sessionId: "rpc-t-1", durableSessionId: "t-1", cwd: agentDir, name: "lane", status: "open" }
  const host = {
    socket: join(agentDir, "rpc.sock"),
    listSessions: async () => [session],
    resumeGuarded: (_routing: string, _durable: string, stop?: AbortSignal) => {
      if (stop !== undefined) stops.push(stop)
      enter()
      return untilStopped(stop, () => new Promise<never>(() => {}))
    },
  } as unknown as ThreadHost
  const sdk = testOmoSdk({ env, cwd: agentDir, agentDir, ports: { host, store: createGatewayStore({ agentDir }) } })
  try {
    await run(sdk, { entered, stops })
  } finally {
    await sdk.dispose()
    rmSync(agentDir, { recursive: true, force: true })
  }
}

describe("threads.resume honours signal and deadline_ms in its core", () => {
  test("#given a signal aborted before the call #then the answer is cancelled and no resume reaches the host", async () => {
    await heldResume(async (sdk, { stops }) => {
      const stop = new AbortController()
      stop.abort()
      expect(await sdk.threads.resume({ thread: "t-1" }, { signal: stop.signal })).toMatchObject({
        kind: "error",
        error: { code: "cancelled" },
      })
      expect(stops).toEqual([])
    })
  })

  test("#given a resume in flight #when the caller's signal aborts #then the answer is cancelled and the host was handed that stop", async () => {
    await heldResume(async (sdk, { entered, stops }) => {
      const stop = new AbortController()
      const answer = sdk.threads.resume({ thread: "t-1" }, { signal: stop.signal })
      await entered
      stop.abort()
      expect(await answer).toMatchObject({ kind: "error", error: { code: "cancelled" } })
      expect(stops.map((handed) => handed.aborted)).toEqual([true])
    })
  })

  test("#given a resume in flight #when its deadline passes #then the answer is timeout", async () => {
    await heldResume(async (sdk) => {
      expect(await sdk.threads.resume({ thread: "t-1" }, { deadline_ms: 1 })).toMatchObject({
        kind: "error",
        error: { code: "timeout" },
      })
    })
  })
})
