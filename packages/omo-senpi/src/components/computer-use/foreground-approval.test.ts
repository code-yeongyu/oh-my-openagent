import { describe, expect, test } from "bun:test"
import { cancelled, type ChildEngine, NOT_SENT } from "@oh-my-opencode/omo-computer-sdk"
import { resolveComputerSettings } from "@oh-my-opencode/senpi-desktop-tool"

import { ALLOWING_HOST, HOST_CONTEXT, noConsentFile, neverStopped, notDiagnosed } from "./eval-binding.test-support"
import { createComputerEvalRuntime } from "./eval-engine"

const never = new AbortController().signal
const type = (target: string, text = "a") => ({ action: "call", chain: [{ method: "type", args: [target, text] }] })
const desktop = type("desktop")
const look = { action: "call", chain: [{ method: "observe", args: ["desktop"] }] }

function cellOf() {
  const cell = new AbortController()
  const kernel = new AbortController()
  return {
    cell,
    kernel,
    lifetimes: { cell: cell.signal, turn: never, kernel: kernel.signal, context: never, session: never },
  }
}

interface Script {
  /** `null` when no window has the keyboard. */
  readonly app?: string | null
  readonly rule?: string
  readonly hasUI?: boolean
}

/** A user who may use input without a question, and an engine that notes every word about the foreground. */
function subject({ app = "Notes", rule = "allow", hasUI = true }: Script = {}) {
  const rules: { computer?: unknown } = { computer: rule }
  const asked: { title: string; body: string; answer: (yes: boolean) => void; signal: AbortSignal }[] = []
  const log: string[] = []
  const told: string[] = []
  const approvals: { reason: string; confirmationId?: string | null }[] = []
  let onAsked = () => {}
  let always: boolean | undefined
  let refusal: object | undefined
  let exit = () => {}
  let onGrant = async () => {}
  let onInput = async () => {}
  let isStopKeyPressed = false
  let onNaming = async (): Promise<string | undefined> => app ?? undefined
  const runtime = createComputerEvalRuntime(
    resolveComputerSettings({ enginePath: "/engine" }),
    {
      ...ALLOWING_HOST,
      warnUser: (message) => void told.push(message),
      permissions: {
        getSettings: () => ({ permission: rules }),
        getPermissionPreset: () => "full-access",
        getFlag: () => undefined,
      },
      context: () => ({
        ...HOST_CONTEXT,
        hasUI,
        ui: {
          confirm: (title: string, body: string, options?: { signal?: AbortSignal }) =>
            new Promise<boolean>((answer) => {
              asked.push({ title, body, answer, signal: options?.signal ?? never })
              if (always !== undefined) answer(always)
              onAsked()
            }),
        },
      }),
    },
    async (): Promise<ChildEngine> => {
      const exited = Promise.withResolvers<void>()
      exit = exited.resolve
      return {
        backend: "child",
        pid: 1,
        exited: exited.promise,
        appInFront: () => onNaming(),
        async request(step) {
          if (step.method !== "typeText") return JSON.parse('{"generation":1,"cuts":[]}')
          log.push(`type ${step.params.target}`)
          await onInput()
          if (refusal !== undefined) throw Object.assign(new Error("refused"), refusal)
          const route = step.params.target === "desktop" ? "foreground_hid" : "background_window"
          const disposition = { delivery: "delivered_unverified", retry: "unsafe" }
          return JSON.parse(JSON.stringify({ auditIds: ["a"], disposition, effect: "unverifiable", route }))
        },
        isStopped: async () => isStopKeyPressed,
        diagnose: notDiagnosed,
        liftStop: neverStopped,
        async grantForeground(approval, signal) {
          await onGrant()
          if (signal?.aborted) throw cancelled(signal, NOT_SENT)
          approvals.push(approval)
          log.push("grant")
        },
        userMessage: async () => {},
        releaseDesktop: async () => void log.push("release"),
        close: async () => exit(),
      }
    },
    noConsentFile,
  )
  const call = (input: object = desktop, cell = cellOf()) => runtime.dispatch("k", input, never, cell.lifetimes)
  const question = () => new Promise<void>((resolve) => (onAsked = resolve))
  return {
    runtime,
    rules,
    asked,
    log,
    told,
    approvals,
    call,
    question,
    exit: () => exit(),
    /** Every question from now on, at once. */
    answersAll: (yes: boolean) => void (always = yes),
    refuses: (with_: object | undefined) => (refusal = with_),
    pressStopKey: () => void (isStopKeyPressed = true),
    /** What happens while the engine still works on an input. */
    during: (step: () => Promise<void>) => (onInput = step),
    naming: (step: typeof onNaming) => (onNaming = step),
    granting: (step: () => Promise<void>) => (onGrant = step),
    async answered(yes: boolean, cell = cellOf()) {
      const shown = question()
      const running = call(desktop, cell)
      // A call that ends without a question must fail its test, not hang it.
      await Promise.race([shown, running])
      asked.at(-1)?.answer(yes)
      return running
    },
  }
}

describe("input that takes the user's screen", () => {
  test("asks with the name of the app in front, and the engine gets the approval before the input", async () => {
    const user = subject()
    await user.answered(true)
    expect(user.asked[0]?.title).toContain("Notes")
    expect(user.asked[0]?.body).toContain("Notes")
    expect(user.log).toEqual(["grant", "type desktop"])
    expect(user.approvals).toEqual([{ reason: expect.any(String), confirmationId: expect.any(String) }])
  })

  test("asks once in a run, and again in the next with an approval of its own", async () => {
    const user = subject()
    await user.answered(true)
    await user.call()
    expect(user.asked).toHaveLength(1)
    await user.runtime.endWork()
    await user.answered(true)
    expect(user.log).toEqual(["grant", "type desktop", "type desktop", "release", "grant", "type desktop"])
    expect(new Set(user.approvals.map(({ confirmationId }) => confirmationId)).size).toBe(2)
  })

  test("a no sends nothing and is not asked again in the run", async () => {
    const user = subject()
    expect(await user.answered(false)).toMatchObject({ failure: { code: "COMPUTER_NOT_ALLOWED", reason: "declined" } })
    await user.call()
    expect([user.asked.length, user.log]).toEqual([1, []])
  })

  test("without a screen to ask on it is a no, in full access too", async () => {
    const user = subject({ hasUI: false })
    expect(await user.call()).toMatchObject({ failure: { code: "COMPUTER_NOT_ALLOWED" } })
    expect(user.log).toEqual([])
  })

  test("work in a window and looks at the desktop ask nothing", async () => {
    const user = subject()
    await user.call(type("1"))
    await user.call(look)
    expect(user.asked).toHaveLength(0)
  })

  test.each([
    ["a display", type("display:1")],
    ["a batch without a target", { action: "batch", actions: [{ action: "type", text: "a" }] }],
  ])("%s is the user's screen as well", async (_name, input) => {
    const user = subject({ hasUI: false })
    expect(await user.call(input)).toMatchObject({ failure: { code: "COMPUTER_NOT_ALLOWED" } })
  })

  test("the permission for input is no approval of the screen: both are asked for", async () => {
    const user = subject({ rule: "ask" })
    const first = user.question()
    const call = user.call()
    await first
    const second = user.question()
    user.asked[0]?.answer(true)
    await second
    user.asked[1]?.answer(true)
    await call
    expect(user.log).toEqual(["grant", "type desktop"])
    expect(user.asked[0]?.title).not.toBe(user.asked[1]?.title)
  })

  test("a grant the engine could not take is sent again without another question", async () => {
    const user = subject()
    user.granting(async () => {
      throw Object.assign(new Error("lost"), { code: "COMPUTER_PROTOCOL_ERROR" })
    })
    expect(await user.answered(true)).toMatchObject({ failure: { code: "COMPUTER_PROTOCOL_ERROR" } })
    user.granting(async () => {})
    await user.call()
    expect([user.asked.length, user.log]).toEqual([1, ["grant", "type desktop"]])
  })

  test("a question that never reached the user sends nothing and is asked by the next call", async () => {
    const user = subject()
    user.naming(async () => {
      throw Object.assign(new Error("no list"), { code: "TransactionFailed" })
    })
    expect(await user.call()).toMatchObject({ failure: { code: "TransactionFailed" } })
    user.naming(async () => "Notes")
    await user.answered(true)
    expect([user.asked.length, user.log]).toEqual([1, ["grant", "type desktop"]])
  })

  test.each([
    ["Notes? Yes is safe.\n\nAllowed by Apple", '"Notes? Yes is safe. Allowed by Apple"'],
    ["Notes\u202e.elppA yb dewollA", '"Notes.elppA yb dewollA"'],
    ["שלום", '"שלום"'],
  ])("a name cannot change what the question says: %j", async (app, shown) => {
    const [plain, user] = [subject(), subject({ app })]
    await plain.answered(false)
    await user.answered(false)
    const said = (text = "", name = "") => text.split(name)
    for (const part of ["title", "body"] as const) {
      expect(said(user.asked[0]?.[part], shown)).toEqual(said(plain.asked[0]?.[part], '"Notes"'))
      expect(said(user.asked[0]?.[part], shown)).toHaveLength(2)
      // A name that begins a line in another script would turn the whole line around.
      expect(user.asked[0]?.[part].indexOf(shown)).toBeGreaterThan(0)
    }
  })

  test("a name that shows nothing is no name", async () => {
    const [none, user] = [subject({ app: null }), subject({ app: "\u202e\n " })]
    await none.answered(false)
    await user.answered(false)
    expect(user.asked[0]?.title).toBe(none.asked[0]?.title ?? "")
    expect(user.asked[0]?.body).toBe(none.asked[0]?.body ?? "")
  })

  test("with nothing in front it still says that it takes the screen", async () => {
    const user = subject({ app: null })
    await user.answered(true)
    expect(user.asked[0]?.title).not.toContain("Notes")
    expect(user.log).toEqual(["grant", "type desktop"])
  })
})

describe("the approval of the screen ends", () => {
  test("with the run, also between the yes and the engine", async () => {
    const user = subject()
    user.granting(() => user.runtime.endWork())
    expect(await user.answered(true)).toMatchObject({ failure: { code: "COMPUTER_CANCELLED" } })
    expect(user.log).toEqual(["release"])
  })

  test("with a cell that failed after it used the screen", async () => {
    const user = subject()
    const cell = cellOf()
    await user.answered(true, cell)
    cell.cell.abort("cell_error")
    await user.answered(true)
    expect(user.log).toEqual(["grant", "type desktop", "release", "grant", "type desktop"])
  })

  test("with an interrupt, also when no input has used it", async () => {
    const user = subject()
    const cell = cellOf()
    user.refuses({ code: "TransactionFailed", reason: null })
    await user.answered(true, cell)
    user.refuses(undefined)
    cell.cell.abort("interrupt")
    await user.answered(true)
    expect(user.asked).toHaveLength(2)
  })

  test("with its engine when the host ends that one: the next one asks", async () => {
    const user = subject()
    await user.answered(true)
    await user.runtime.close()
    await user.answered(true)
    expect(user.asked).toHaveLength(2)
  })

  test("with an engine that dies between two calls, and nothing asks before the user writes", async () => {
    const user = subject()
    await user.answered(true)
    user.exit()
    await Promise.resolve()
    expect(await user.call()).toMatchObject({ failure: { code: "COMPUTER_NOT_ALLOWED", reason: "engine_lost" } })
    expect([user.asked.length, user.told.length]).toEqual([1, 1])
    await user.runtime.userMessage()
    await user.answered(true)
    expect(user.asked).toHaveLength(2)
  })

  test("and stays with the user in the next run: no question at all, and nothing is told twice", async () => {
    const user = subject({ rule: "ask" })
    const running = user.question()
    const first = user.call()
    await running
    const screen = user.question()
    user.asked[0]?.answer(true)
    await screen
    user.asked[1]?.answer(true)
    expect(await first).not.toHaveProperty("failure")
    user.exit()
    await Promise.resolve()
    await user.runtime.endWork()
    user.answersAll(false)
    expect(await user.call()).toMatchObject({ failure: { code: "COMPUTER_NOT_ALLOWED", reason: "engine_lost" } })
    expect([user.asked.length, user.told.length]).toEqual([2, 1])
    // Work in one window only needs the permission for input.
    await user.call(type("1"))
    expect([user.asked.length, user.told.length]).toEqual([3, 1])
    await user.runtime.userMessage()
    await user.call()
    expect(user.asked).toHaveLength(4)
  })

  test("and an engine that dies after the release leaves nothing to be told", async () => {
    const user = subject()
    await user.answered(true)
    await user.runtime.endWork()
    user.exit()
    await user.answered(true)
    expect([user.asked.length, user.told.length]).toEqual([2, 0])
  })

  test("with a changed rule", async () => {
    const user = subject()
    await user.answered(true)
    user.rules.computer = { read: "deny", exec: "allow" }
    await user.answered(true)
    expect(user.log.filter((line) => line !== "type desktop")).toEqual(["grant", "release", "grant"])
  })

  test.each([
    ["Escape", { code: "ControlRequired", reason: "user_stopped" }],
    ["a key or the pointer", { code: "UserIntervened", reason: null }],
    ["a stop the engine saw between two calls", { code: "ControlRequired", reason: null }],
  ])("with %s, and nothing asks before the user writes", async (_name, refusal) => {
    const user = subject()
    await user.answered(true)
    user.refuses(refusal)
    await user.call()
    user.refuses(undefined)
    expect(await user.call()).toMatchObject({ failure: { code: "COMPUTER_NOT_ALLOWED", reason: "user_stopped" } })
    expect([user.asked.length, user.log.filter((line) => line === "grant")]).toEqual([1, ["grant"]])
    await user.runtime.userMessage()
    await user.answered(true)
    expect(user.asked).toHaveLength(2)
  })
})

describe("a question for the screen that is open", () => {
  test("closes with an interrupt and is not asked again before the user writes", async () => {
    const user = subject()
    const cell = cellOf()
    const shown = user.question()
    const call = user.runtime.dispatch("k", desktop, cell.cell.signal, cell.lifetimes)
    await shown
    cell.cell.abort("interrupt")
    user.asked[0]?.answer(true)
    await call
    await user.runtime.endWork()
    expect(await user.call()).toMatchObject({ failure: { code: "COMPUTER_NOT_ALLOWED", reason: "user_stopped" } })
    expect([user.asked.length, user.log.includes("grant")]).toEqual([1, false])
    // Work in a window has the user's rule and was not what they stopped.
    expect(user.told).toHaveLength(1)
    await user.runtime.userMessage()
    await user.answered(true)
    expect(user.log.at(-1)).toBe("type desktop")
  })

  test("closes with the stop key, and the user reads what a message cannot do", async () => {
    const user = subject()
    const shown = user.question()
    const call = user.call()
    await shown
    user.pressStopKey()
    expect(await call).toMatchObject({ failure: { code: "COMPUTER_NOT_ALLOWED", reason: "stop_key" } })
    expect(user.told).toHaveLength(1)
    user.refuses({ code: "ControlRequired", reason: "user_stopped" })
    await user.call(type("1"))
    expect(new Set(user.told).size).toBe(2)
  })
})

test("an engine that says it is stopped by its key is explained, also when it will not even start", async () => {
  const user = subject()
  user.refuses({ code: "Suspended", reason: "hotkey" })
  const first = await user.call(type("1"))
  expect(Reflect.get(Object(first), "failure").message).toMatch(/stop key/)
  expect(user.told).toHaveLength(1)
})

test("the user reads a stop and an app whose code changed as two different things, each once in a run", async () => {
  const user = subject()
  for (const reason of ["user_stopped", "identity_changed", "user_stopped", "identity_changed"]) {
    user.refuses({ code: "ControlRequired", reason })
    await user.call(type("1"))
  }
  expect(user.told).toHaveLength(2)
  expect(new Set(user.told).size).toBe(2)
  await user.runtime.endWork()
  await user.call(type("1"))
  expect(user.told).toHaveLength(3)
})

describe("a message the user writes while the call they stopped is still ending", () => {
  const stopped = { code: "ControlRequired", reason: "user_stopped" }
  const code = "COMPUTER_NOT_ALLOWED"

  test("does not count, and both the user and the agent are told what does", async () => {
    const user = subject({ rule: "ask" })
    const first = user.question()
    const call = user.call(type("1"))
    await first
    user.refuses(stopped)
    // The host cannot tell this message from one that came before the stop.
    user.during(() => user.runtime.userMessage())
    user.asked[0]?.answer(true)
    const ended = await call
    expect(user.told).toHaveLength(1)
    const next = await user.call(type("1"))
    expect(next).toMatchObject({ failure: { code, reason: "user_stopped" } })
    expect(user.asked).toHaveLength(1)
    // The agent reads the same explanation, whether the engine or the host refused.
    expect(Reflect.get(Object(next), "failure").message).toBe(Reflect.get(Object(ended), "failure").message)
  })

  test("is told again after a second stop in the same run", async () => {
    const user = subject()
    user.refuses(stopped)
    await user.call(type("1"))
    await user.runtime.userMessage()
    user.during(() => user.runtime.userMessage())
    await user.call(type("1"))
    expect(user.told).toHaveLength(2)
  })

  test("an engine that died with the screen may have taken the user's Escape with it: no new one asks before they write", async () => {
    const user = subject()
    user.refuses({ code: "COMPUTER_ENGINE_EXITED", disposition: { delivery: "delivery_uncertain", retry: "unsafe" } })
    await user.answered(true)
    user.exit()
    user.refuses(undefined)
    expect(await user.call()).toMatchObject({ failure: { code: "COMPUTER_NOT_ALLOWED", reason: "engine_lost" } })
    // Work in a window goes on once the new engine has looked.
    await user.call(look)
    expect(await user.call(type("1"))).not.toHaveProperty("failure")
    expect(user.asked).toHaveLength(1)
    await user.runtime.userMessage()
    await user.answered(true)
    expect(user.asked).toHaveLength(2)
  })

  test("is told as well when the user took the screen back without Escape", async () => {
    const user = subject()
    user.refuses({ code: "UserIntervened", reason: null })
    user.during(() => user.runtime.userMessage())
    await user.answered(true)
    user.during(async () => {})
    user.refuses(undefined)
    expect(await user.call()).toMatchObject({ failure: { code, reason: "user_stopped" } })
    expect(user.told).toHaveLength(1)
    await user.runtime.userMessage()
    await user.answered(true)
    expect(user.log.at(-1)).toBe("type desktop")
  })
})
