import { describe, expect, test } from "bun:test"

import type { CredentialStore } from "../keystore"
import { createSession, type DeviceServiceHandoff } from "../session"
import { clock, fakeApi, grant, memorySecrets, minted, refusal, temporaryHome } from "../test-support"
import type { CustodyLog } from "./custody-log"
import { accountSignIn } from "./sign-in"

// The commit point of account.signIn: the request that turns an approval into a granted device, together with the
// store write after it. An abort before it ends the call `cancelled` with nothing stored and nothing asked of the
// service; the commit itself is not split by an abort; an abort after it ends the call signed in, the device-service
// setup not run or abandoned (`not_on`, its answer when it does not finish), and the custody record says partial.

const never = () => new Promise<never>(() => undefined)

async function world(options: { readonly onToken?: () => void; readonly token?: () => Response } = {}) {
  const calls: string[] = []
  const api = fakeApi(async (request) => {
    const path = new URL(request.url).pathname
    calls.push(path)
    if (path === "/v1/health") return Response.json({ ok: true })
    if (path === "/v1/device/code") return Response.json(minted)
    if (path === "/v1/device/token") {
      options.onToken?.()
      return options.token?.() ?? Response.json(grant)
    }
    return new Response("", { status: 404 })
  })
  const controller = new AbortController()
  const store = memorySecrets().store(api)
  const home = await temporaryHome()
  const records: string[] = []
  const custody: CustodyLog = {
    begin: async () => ({
      recorded: true,
      end: async (outcome, code) => {
        records.push(code === undefined ? outcome : `${outcome} ${code}`)
        return true
      },
    }),
    refused: async () => true,
  }
  return { api, calls, controller, store, home, records, custody }
}

type World = Awaited<ReturnType<typeof world>>

function run(
  w: World,
  extra: {
    readonly onUserCode?: (signal?: AbortSignal) => void | Promise<void>
    readonly setUp?: (signal?: AbortSignal) => Promise<"on">
    readonly store?: CredentialStore
  } = {},
) {
  const store = extra.store ?? w.store
  const session = createSession({
    api: w.api,
    store,
    home: w.home,
    signal: w.controller.signal,
    beforeKeysDiscarded: async () => undefined,
  })
  return accountSignIn(
    {
      api: w.api,
      session,
      store,
      accountsOpen: false,
      custody: w.custody,
      ...(extra.setUp === undefined ? {} : { setUpDeviceService: extra.setUp }),
      ...clock(),
    },
    {
      method: "device_code",
      onUserCode: (_code, signal) => extra.onUserCode?.(signal),
      signal: w.controller.signal,
    },
  )
}

const bounded = <T>(answer: Promise<T>) =>
  Promise.race([
    answer,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("waited 5s for the cancelled sign-in")), 5000)),
  ])

const signedInNotOn = { kind: "ok", value: { device: { id: grant.device.id }, deviceService: "not_on" } }

test("#given a sign-in that completes #then its custody record closes ok", async () => {
  const w = await world()
  expect(await run(w, { setUp: async () => "on" })).toMatchObject({ kind: "ok", value: { deviceService: "on" } })
  expect(w.records).toEqual(["ok"])
})

test("#given a held identity #then login cannot ask to replace it, show a code or request a new device", async () => {
  const w = await world({
    token: () => refusal("machine_exists", { deviceId: "held-device", deviceName: "Relay" }, 409),
  })
  const prompts: string[] = []
  const held: DeviceServiceHandoff = {
    adopt: async () => {
      throw new Error("unexpected adoption")
    },
    forget: async () => {
      throw new Error("unexpected forget")
    },
    machineDevice: async () => ({ kind: "held", device: { id: "held-device", name: "Relay" } }),
  }
  const session = createSession({
    api: w.api,
    store: w.store,
    home: w.home,
    deviceService: held,
    beforeKeysDiscarded: async () => {},
  })
  const result = await accountSignIn(
    { api: w.api, session, store: w.store, deviceService: held, accountsOpen: true, ...clock() },
    {
      method: "browser",
      onOpenUrl: async () => {
        prompts.push("open")
        return false
      },
      onUserCode: () => {
        prompts.push("code")
      },
      replaceDevice: async () => {
        prompts.push("replace")
        return true
      },
      chooseDevice: async () => {
        prompts.push("choose")
        return null
      },
    },
  )
  expect({ requests: w.calls, prompts, stored: await w.store.read() }).toEqual({
    requests: [],
    prompts: [],
    stored: null,
  })
  expect(result).toMatchObject({ kind: "refused", code: "held_by_device_service" })
})

describe("an onUserCode that rejects (#14523)", () => {
  const rejects = () => Promise.reject(new TypeError("the code could not be shown"))

  test("#given no device is granted #then the answer names the callback's failure, not the sign-in's", async () => {
    const w = await world({ token: () => refusal("expired_token") })
    expect(await run(w, { onUserCode: rejects })).toMatchObject({
      kind: "refused",
      code: "internal_error",
      details: { reason: "on_user_code_failed", name: "TypeError" },
    })
    expect(await w.store.read()).toBeNull()
  })

  test("#given the device is still granted and stored #then the call answers signed in", async () => {
    const w = await world()
    expect(await run(w, { onUserCode: rejects })).toMatchObject({
      kind: "ok",
      value: { device: { id: grant.device.id } },
    })
    expect(w.records).toEqual(["ok"])
  })
})

describe("account.signIn cancelled before the commit point: nothing stored", () => {
  test("#given a signal already aborted #then it answers cancelled before any request", async () => {
    const w = await world()
    w.controller.abort()
    expect(await run(w)).toEqual({ kind: "refused", code: "cancelled" })
    expect({ calls: w.calls, stored: await w.store.read(), records: w.records }).toEqual({
      calls: [],
      stored: null,
      records: ["cancelled cancelled"],
    })
  })

  test("#given an abort while the code waits for approval #then cancelled, no token asked for", async () => {
    const w = await world()
    expect(await run(w, { onUserCode: () => w.controller.abort() })).toEqual({ kind: "refused", code: "cancelled" })
    expect({ token: w.calls.includes("/v1/device/token"), stored: await w.store.read() }).toEqual({
      token: false,
      stored: null,
    })
  })

  test("#given an onUserCode that never settles #when the caller aborts #then the call ends cancelled, and the callback had the signal", async () => {
    const w = await world()
    const seen: (AbortSignal | undefined)[] = []
    const answer = await bounded(
      run(w, {
        onUserCode: (signal) => {
          seen.push(signal)
          queueMicrotask(() => w.controller.abort())
          return never()
        },
      }),
    )
    expect(answer).toEqual({ kind: "refused", code: "cancelled" })
    expect({ seen: seen[0] === w.controller.signal, stored: await w.store.read() }).toEqual({
      seen: true,
      stored: null,
    })
  })
})

describe("a cooperative callback that rejects as the caller aborts", () => {
  const unhandled: unknown[] = []
  const seen = (reason: unknown) => unhandled.push(reason)
  const quiet = () => new Promise<void>((resolve) => setImmediate(resolve))

  test("#given an onUserCode that aborts and rejects at once #then the call ends cancelled and no rejection escapes", async () => {
    process.on("unhandledRejection", seen)
    try {
      const w = await world()
      const answer = await run(w, {
        onUserCode: () => {
          w.controller.abort()
          return Promise.reject(new Error("the caller stopped waiting"))
        },
      })
      await quiet()
      expect({ answer, unhandled }).toEqual({ answer: { kind: "refused", code: "cancelled" }, unhandled: [] })
    } finally {
      process.off("unhandledRejection", seen)
    }
  })

  test("#given a setup that rejects when the signal it was given aborts #then the call ends signed in and no rejection escapes", async () => {
    process.on("unhandledRejection", seen)
    try {
      const w = await world()
      const answer = await run(w, {
        setUp: (signal) =>
          new Promise<"on">((_, reject) => {
            signal?.addEventListener("abort", () => reject(new Error("setup stopped")), { once: true })
            queueMicrotask(() => w.controller.abort())
          }),
      })
      await quiet()
      expect({ answer, unhandled }).toMatchObject({ answer: signedInNotOn, unhandled: [] })
    } finally {
      process.off("unhandledRejection", seen)
    }
  })
})

describe("account.signIn cancelled at or after the commit point: signed in, setup not on", () => {
  test("#given an abort while the grant is exchanged #then the grant is stored and the setup never runs", async () => {
    const w = await world({ onToken: () => w.controller.abort() })
    let setUp = false
    const answer = await run(w, {
      setUp: async () => {
        setUp = true
        return "on"
      },
    })
    expect(answer).toMatchObject(signedInNotOn)
    expect({ setUp, stored: (await w.store.read())?.device.id, records: w.records }).toEqual({
      setUp: false,
      stored: grant.device.id,
      records: ["partial setup_cancelled"],
    })
  })

  test("#given an abort during the store write #then the write completes and the call answers signed in", async () => {
    const w = await world()
    const store: CredentialStore = {
      ...w.store,
      write: async (...args) => {
        w.controller.abort()
        await w.store.write(...args)
      },
    }
    let setUp = false
    const answer = await run(w, {
      store,
      setUp: async () => {
        setUp = true
        return "on"
      },
    })
    expect(answer).toMatchObject(signedInNotOn)
    expect({ setUp, stored: (await w.store.read())?.device.id }).toEqual({ setUp: false, stored: grant.device.id })
  })

  test("#given an abort after the store write, before the setup #then the setup never runs", async () => {
    const w = await world()
    let reads = 0
    const store: CredentialStore = {
      ...w.store,
      read: async () => {
        const stored = await w.store.read()
        if (stored !== null && ++reads === 1) w.controller.abort()
        return stored
      },
    }
    let setUp = false
    const answer = await run(w, {
      store,
      setUp: async () => {
        setUp = true
        return "on"
      },
    })
    expect(answer).toMatchObject(signedInNotOn)
    expect(setUp).toBe(false)
  })

  test("#given a setup that never settles #when the caller aborts #then the call ends signed in, the setup had the signal", async () => {
    const w = await world()
    const seen: (AbortSignal | undefined)[] = []
    const answer = await bounded(
      run(w, {
        setUp: (signal) => {
          seen.push(signal)
          queueMicrotask(() => w.controller.abort())
          return never()
        },
      }),
    )
    expect(answer).toMatchObject(signedInNotOn)
    expect({ seen: seen[0] === w.controller.signal, records: w.records }).toEqual({
      seen: true,
      records: ["partial setup_cancelled"],
    })
  })
})
