import { expect, test } from "bun:test"
import { cancelled, type ChildEngine, NOT_SENT, type StopLift } from "@oh-my-opencode/omo-computer-sdk"
import { resolveComputerSettings } from "@oh-my-opencode/senpi-desktop-tool"

import type { ConsentDecisions } from "./consent-file"
import { ALLOWING_HOST, HOST_CONTEXT, noConsentFile } from "./eval-binding.test-support"
import { createComputerEvalRuntime } from "./eval-engine"

const never = new AbortController().signal
const lifetimes = { cell: never, turn: never, kernel: never, context: never, session: never }
const typeInto = (target: string) => ({ action: "call", chain: [{ method: "type", args: [target, "a"] }] })
const type = typeInto("1")
const HEALTHY = { permissions: {}, consentFault: null, hostFaults: [], deafness: null }
const refused = (reason: string) => ({ failure: { code: "COMPUTER_NOT_ALLOWED", reason } })

/**
 * A computer whose engines share the mark of the stop key, and a user who says yes to every question. `log` has what
 * the engines did, each with what the host allowed at that moment.
 */
function computer({ isStopped = false } = {}) {
  let allowed: ConsentDecisions["permissions"] | undefined
  let escaped = false
  let isNewer = false
  let exit = () => {}
  const log: string[] = []
  const told: string[] = []
  let asked = 0
  const lift = (engine: string): StopLift => {
    log.push(`${engine} lifts under ${allowed?.exec}`)
    if (isNewer) return "stands"
    isStopped = false
    return "lifted"
  }
  const refuse = (code: string, reason: string) => Promise.reject(Object.assign(new Error(code), { code, reason }))
  const runtime = createComputerEvalRuntime(
    resolveComputerSettings({ enginePath: "/engine" }),
    {
      ...ALLOWING_HOST,
      warnUser: (message) => void told.push(message),
      permissions: { getFlag: () => "computer:read=allow,computer:exec=ask" },
      context: () => ({ ...HOST_CONTEXT, hasUI: true, ui: { notify: () => {}, confirm: async () => ++asked > 0 } }),
    },
    async (): Promise<ChildEngine> => {
      if (isStopped) return refuse("Suspended", "stop_marker")
      const exited = Promise.withResolvers<undefined>()
      exit = () => exited.resolve(undefined)
      return {
        backend: "child",
        pid: 1,
        exited: exited.promise,
        async request({ method }) {
          if (method !== "typeText") return []
          if (isStopped) return refuse("Suspended", "hotkey")
          if (escaped) return refuse("ControlRequired", "user_stopped")
          log.push(`types under ${allowed?.exec}`)
          return JSON.parse(
            '{"auditIds":[],"disposition":{"delivery":"delivered_unverified","retry":"unsafe"},"effect":"unverifiable"}',
          )
        },
        appInFront: async () => undefined,
        isStopped: async () => isStopped,
        async liftStop(takeBack, signal) {
          if (signal?.aborted) throw cancelled(signal, NOT_SENT)
          if (!isStopped) return "none"
          await takeBack()
          return lift("the engine")
        },
        diagnose: async () => ({ ...HEALTHY, isStopped }),
        grantForeground: async () => {},
        userMessage: async () => void (escaped = false),
        releaseDesktop: async () => {},
        close: async () => exit(),
      }
    },
    async (decisions) => {
      allowed = decisions.permissions
      return { ...(await noConsentFile(decisions)), update: async (next) => void (allowed = next.permissions) }
    },
    {
      diagnose: async () => ({ ...HEALTHY, isStopped }),
      liftStop: async () => lift("an engine of its own"),
    },
  )
  return {
    runtime,
    log,
    told,
    asked: () => asked,
    call: (input: object = type) => runtime.dispatch("k", input, never, lifetimes),
    pressStopKey: () => void (isStopped = true),
    pressEscape: () => void (escaped = true),
    pressesAgain: (again: boolean) => void (isNewer = again),
    exit: () => exit(),
    isStopped: () => isStopped,
  }
}

test("the user takes the stop back, and what they had allowed is asked for again", async () => {
  const user = computer()
  await user.call()
  user.pressStopKey()
  await user.call()
  expect(await user.call()).toMatchObject(refused("stop_key"))
  expect(await user.runtime.liftStop()).toBe("lifted")
  expect(await user.call()).toMatchObject({ stop: null })
  expect(user.asked()).toBe(2)
  expect(user.log).toEqual(["types under allow", "the engine lifts under ask", "types under allow"])
})

test("a stop that no call has met takes the answer back as well, before the engine takes input again", async () => {
  const user = computer()
  await user.call()
  user.pressStopKey()
  await user.runtime.liftStop()
  await user.call()
  expect([user.log[1], user.asked()]).toEqual(["the engine lifts under ask", 2])
})

test("without a stop the answer of the run stays, and without an engine nothing starts", async () => {
  const user = computer()
  expect(await user.runtime.liftStop()).toBe("none")
  await user.call()
  expect(await user.runtime.liftStop()).toBe("none")
  await user.call()
  expect([user.asked(), user.log]).toEqual([1, ["types under allow", "types under allow"]])
})

test("Escape is another stop: only a message of the user ends that one", async () => {
  const user = computer()
  await user.call()
  user.pressEscape()
  await user.call()
  user.pressStopKey()
  await user.runtime.liftStop()
  expect(await user.call()).toMatchObject(refused("user_stopped"))
  expect(user.asked()).toBe(1)
  await user.runtime.userMessage()
  expect(await user.call()).toMatchObject({ stop: null })
})

test("the screen is asked for again as well", async () => {
  const user = computer()
  await user.call(typeInto("desktop"))
  user.pressStopKey()
  await user.call(typeInto("desktop"))
  await user.runtime.liftStop()
  expect(await user.call(typeInto("desktop"))).toMatchObject({ stop: null })
  // Input and the screen have a question each.
  expect(user.asked()).toBe(4)
})

test("a stop that stands asks nothing, also while no engine runs", async () => {
  const user = computer({ isStopped: true })
  await user.call()
  const asked = user.asked()
  user.pressesAgain(true)
  expect(await user.runtime.liftStop()).toBe("stands")
  expect(await user.call()).toMatchObject(refused("stop_key"))
  expect(user.asked()).toBe(asked)
})

test("a stop that stands is still one for the host", async () => {
  const user = computer()
  await user.call()
  user.pressStopKey()
  user.pressesAgain(true)
  expect(await user.runtime.liftStop()).toBe("stands")
  expect(await user.call()).toMatchObject(refused("stop_key"))
  user.pressesAgain(false)
  expect(await user.runtime.liftStop()).toBe("lifted")
  expect(await user.call()).toMatchObject({ stop: null })
})

// The mark outlives the engine that made it, and under it no engine opens a session.
test.each([
  ["a call that could not start", (user: ReturnType<typeof computer>) => user.call()],
  ["a diagnosis", (user: ReturnType<typeof computer>) => user.call({ action: "diagnose" })],
])("a stop left by an earlier engine is taken back once %s has met it", async (_name, meet) => {
  const user = computer({ isStopped: true })
  await meet(user)
  expect(await user.runtime.liftStop()).toBe("lifted")
  expect(user.log).toEqual(["an engine of its own lifts under ask"])
  expect(await user.call()).toMatchObject({ stop: null })
})

test("a stop left by an earlier engine is asked about once, not before every call", async () => {
  const user = computer({ isStopped: true })
  await user.call()
  await user.runtime.userMessage()
  expect(await user.call()).toMatchObject(refused("stop_key"))
  expect([user.asked(), user.told.length]).toEqual([1, 1])
  await user.runtime.liftStop()
  expect(await user.call()).toMatchObject({ stop: null })
  expect(user.asked()).toBe(2)
})

test("a call that runs on past the time limit was not stopped, but a stop that is known is not talked away", async () => {
  const user = computer()
  await user.call()
  expect(await user.runtime.liftStop(AbortSignal.abort())).toBe("none")
  user.pressStopKey()
  await user.call()
  await expect(user.runtime.liftStop(AbortSignal.abort())).rejects.toMatchObject({ code: "COMPUTER_CANCELLED" })
})

test("a stop is remembered when its engine ends", async () => {
  const user = computer()
  await user.call()
  user.pressStopKey()
  await user.call()
  await user.runtime.close()
  expect(await user.runtime.liftStop()).toBe("lifted")
  expect(await user.call()).toMatchObject({ stop: null })
})

test("the user reads of every stop, also of one after the last was taken back", async () => {
  const user = computer()
  for (const _press of [1, 2]) {
    await user.call()
    user.pressStopKey()
    await user.call()
    await user.runtime.liftStop()
  }
  expect(user.told).toHaveLength(2)
})

test("nothing a cell can send takes the stop back", async () => {
  const user = computer()
  await user.call()
  user.pressStopKey()
  const methods = ["liftStop", "resume", "stopPath.resume", "displays", "type"]
  const inputs = [
    ...methods.map((method) => ({ action: "call", chain: [{ method, args: ["1", "a"] }] })),
    ...["on", "resume", "liftStop", "diagnose"].map((action) => ({ action })),
    { action: "batch", target: "1", actions: [{ action: "resume" }] },
  ]
  for (const input of inputs) await user.call(input)
  expect([user.isStopped(), user.log]).toEqual([true, ["types under allow"]])
})
