import { describe, expect, test } from "bun:test"
import { once } from "node:events"
import type { ChildEngine } from "@oh-my-opencode/omo-computer-sdk"
import { resolveComputerSettings } from "@oh-my-opencode/senpi-desktop-tool"

import type { ConsentDecisions } from "./consent-file"
import { ALLOWING_HOST, HOST_CONTEXT, noConsentFile, neverStopped, notDiagnosed } from "./eval-binding.test-support"
import { createComputerEvalRuntime } from "./eval-engine"

const never = new AbortController().signal

/** The signals of one cell; a turn and a kernel can span many. */
function cellOf(turn = new AbortController()) {
  const cell = new AbortController()
  return {
    cell,
    turn,
    lifetimes: { cell: cell.signal, turn: turn.signal, kernel: never, context: never, session: never },
  }
}

const type = { action: "call", chain: [{ method: "type", args: ["1", "a"] }] }
const look = { action: "call", chain: [{ method: "displays" }] }
const report = {
  auditIds: ["a"],
  disposition: { delivery: "delivered_unverified", retry: "unsafe" },
  effect: "unverifiable",
}

/** A user who answers when the test says so, and an engine that notes what it was allowed when input arrived. */
function subject(rule: string | object | undefined = undefined, preset = "full-access", hasUI = true) {
  const rules: { computer?: unknown } = rule === undefined ? {} : { computer: rule }
  const asked: { answer: (yes: boolean) => void; signal: AbortSignal; body: string }[] = []
  let onAsked = () => {}
  let allowed: ConsentDecisions["permissions"] | undefined
  const inputs: string[] = []
  let refusal: object | undefined
  let starts = 0
  let isStopKeyPressed = false
  const runtime = createComputerEvalRuntime(
    resolveComputerSettings({ enginePath: "/engine" }),
    {
      ...ALLOWING_HOST,
      permissions: {
        getSettings: () => ({ permission: rules }),
        getPermissionPreset: () => preset,
        getFlag: () => undefined,
      },
      context: () => ({
        ...HOST_CONTEXT,
        hasUI,
        ui: {
          notify: () => {},
          confirm: (_title: string, body: string, options?: { signal?: AbortSignal }) =>
            new Promise<boolean>((answer) => {
              asked.push({ answer, signal: options?.signal ?? never, body })
              onAsked()
            }),
        },
      }),
    },
    async (): Promise<ChildEngine> => {
      starts += 1
      return {
        backend: "child",
        pid: 1,
        exited: new Promise(() => {}),
        async request({ method }) {
          if (method !== "typeText") return JSON.parse("[]")
          inputs.push(allowed?.exec ?? "none")
          if (refusal !== undefined) throw Object.assign(new Error("refused"), refusal)
          return JSON.parse(JSON.stringify(report))
        },
        appInFront: async () => undefined,
        isStopped: async () => isStopKeyPressed,
        diagnose: notDiagnosed,
        liftStop: neverStopped,
        grantForeground: async () => {},
        userMessage: async () => {},
        releaseDesktop: async () => {},
        close: async () => {},
      }
    },
    async (decisions) => {
      const file = await noConsentFile(decisions)
      allowed = decisions.permissions
      return { ...file, update: async (next) => void (allowed = next.permissions) }
    },
  )
  return {
    runtime,
    rules,
    asked,
    inputs,
    starts: () => starts,
    allowed: () => allowed?.exec,
    pressStopKey: () => void (isStopKeyPressed = true),
    refuses: (with_: object) => (refusal = with_),
    /** Resolves when the next question is on the screen. */
    question: () => new Promise<void>((resolve) => (onAsked = resolve)),
    call: (input: object = type, cell = cellOf(), signal: AbortSignal = never) =>
      runtime.dispatch("k", input, signal, cell.lifetimes),
    /** A call that has to ask, and the user's answer. */
    async answered(yes: boolean, cell = cellOf()) {
      const shown = this.question()
      const call = runtime.dispatch("k", type, never, cell.lifetimes)
      // A call that ends without a question must fail its test, not hang it.
      await Promise.race([shown, call])
      asked.at(-1)?.answer(yes)
      return call
    },
  }
}

const refused = (reason: string) => ({
  failure: { code: "COMPUTER_NOT_ALLOWED", reason, disposition: { retry: "after_user" } },
})

describe("input without a rule that allows it", () => {
  test("is asked for once in a run, and again in the next", async () => {
    const user = subject()
    await user.answered(true)
    await user.call()
    expect([user.asked.length, user.inputs]).toEqual([1, ["allow", "allow"]])
    await user.runtime.endWork()
    expect(user.allowed()).toBe("ask")
    await user.answered(true)
    expect([user.asked.length, user.inputs.length]).toEqual([2, 3])
  })

  test("calls that come together share the question", async () => {
    const user = subject()
    const shown = user.question()
    const calls = [user.call(), user.call()]
    await shown
    user.asked[0]?.answer(true)
    await Promise.all(calls)
    expect([user.asked.length, user.inputs]).toEqual([1, ["allow", "allow"]])
  })

  test("a no counts for the run and starts no engine; the user's next message opens the question again", async () => {
    const user = subject()
    expect(await user.answered(false)).toMatchObject(refused("declined"))
    expect(await user.call()).toMatchObject(refused("declined"))
    expect([user.asked.length, user.starts()]).toEqual([1, 0])
    await user.runtime.userMessage()
    await user.answered(true)
    expect(user.inputs).toEqual(["allow"])
  })

  test("without a screen to ask on nothing is sent", async () => {
    const user = subject(undefined, "full-access", false)
    expect(await user.call()).toMatchObject(refused("declined"))
    expect([user.asked.length, user.starts()]).toEqual([0, 0])
  })

  test("what the user writes during the run takes no approval back", async () => {
    const user = subject()
    await user.answered(true)
    await user.runtime.userMessage()
    await user.call()
    expect([user.asked.length, user.inputs]).toEqual([1, ["allow", "allow"]])
  })

  test("looking needs no question", async () => {
    const user = subject()
    await user.call(look)
    await user.call({ action: "picture", frameId: "f" })
    expect(user.asked).toHaveLength(0)
    expect(user.allowed()).toBe("ask")
  })

  test("a call that is malformed asks nothing", async () => {
    const user = subject()
    expect(await user.call({ action: "call", chain: [{ method: "type" }] })).toMatchObject({
      failure: { code: "COMPUTER_INVALID_ARGUMENTS" },
    })
    expect(user.asked).toHaveLength(0)
  })
})

describe("the approval of a run ends", () => {
  test.each([
    ["the user interrupts the turn", "turn", "interrupt", 2],
    ["the cell is stopped", "cell", new Error("stopped"), 2],
    ["the cell fails", "cell", "cell_error", 1],
    ["the cell is over", "cell", "cell_end", 1],
    ["the model takes its next step", "turn", "turn_end", 1],
  ] as const)("%s: asked %#", async (_name, which, reason, questions) => {
    const user = subject()
    const cell = cellOf()
    await user.answered(true, cell)
    cell[which].abort(reason)
    const shown = user.question()
    const call = user.call()
    await Promise.race([shown, call])
    user.asked.at(-1)?.answer(true)
    await call
    expect(user.asked).toHaveLength(questions)
  })

  test("with the run, also while the question is still open", async () => {
    const user = subject()
    const shown = user.question()
    const call = user.call()
    await shown
    await user.runtime.endWork()
    expect(user.asked[0]?.signal.aborted).toBe(true)
    user.asked[0]?.answer(true)
    expect(await call).toMatchObject({ failure: { code: "COMPUTER_CANCELLED" } })
    expect(user.starts()).toBe(0)
    await user.answered(true)
    expect(user.asked).toHaveLength(2)
  })

  test("with the user's stop, and then nothing asks until the user writes", async () => {
    const user = subject()
    await user.answered(true)
    user.refuses({ code: "ControlRequired", reason: "user_stopped" })
    await user.call()
    expect(user.allowed()).toBe("ask")
    expect(await user.call()).toMatchObject(refused("user_stopped"))
    expect([user.asked.length, user.inputs.length]).toEqual([1, 2])
    await user.runtime.userMessage()
    await user.answered(true)
    expect(user.asked).toHaveLength(2)
  })

  test("with a rule the user changed", async () => {
    const user = subject({ read: "allow" })
    await user.answered(true)
    user.rules.computer = { read: "deny" }
    await user.answered(true)
    expect(user.asked).toHaveLength(2)
    user.rules.computer = "deny"
    expect(await user.call()).toMatchObject(refused("denied_by_rule"))
    expect([user.asked.length, user.inputs.length, user.allowed()]).toEqual([2, 2, "deny"])
  })

  test("with the session's engine", async () => {
    const user = subject()
    await user.answered(true)
    await user.runtime.close()
    await user.answered(true)
    expect(user.asked).toHaveLength(2)
  })
})

test("a call that gives up leaves the question to one that still waits, and the last one takes it off the screen", async () => {
  const user = subject()
  const first = new AbortController()
  const second = new AbortController()
  const shown = user.question()
  const calls = [user.call(type, cellOf(), first.signal), user.call(type, cellOf(), second.signal)]
  await shown
  first.abort("cell_error")
  expect(await calls[0]).toMatchObject({ failure: { code: "COMPUTER_CANCELLED" } })
  expect(user.asked[0]?.signal.aborted).toBe(false)
  second.abort("cell_error")
  await calls[1]
  expect(user.asked[0]?.signal.aborted).toBe(true)
  expect(user.inputs).toEqual([])
})

describe("a question that is open", () => {
  test.each([
    ["the run is interrupted", "turn", "interrupt"],
    ["the cell is stopped", "cell", "interrupt"],
  ] as const)(
    "closes when %s, and nothing asks before the user writes, not even in the next run",
    async (_name, which, reason) => {
      const user = subject()
      const cell = cellOf()
      const shown = user.question()
      const call = user.call(type, cell, cell.lifetimes[which])
      await shown
      cell[which].abort(reason)
      expect(user.asked[0]?.signal.aborted).toBe(true)
      user.asked[0]?.answer(true)
      expect(await call).toMatchObject({ failure: { code: "COMPUTER_CANCELLED" } })
      expect(await user.call()).toMatchObject(refused("user_stopped"))
      await user.runtime.endWork()
      expect(await user.call()).toMatchObject(refused("user_stopped"))
      expect([user.asked.length, user.starts()]).toEqual([1, 0])
      await user.runtime.userMessage()
      await user.answered(true)
      expect(user.inputs).toEqual(["allow"])
    },
  )

  test("closes when the user presses the stop key, which a message does not undo", async () => {
    const user = subject()
    await user.call(look)
    const shown = user.question()
    const call = user.call()
    await shown
    const closed = once(user.asked[0]?.signal ?? never, "abort")
    user.pressStopKey()
    await closed
    expect(await call).toMatchObject(refused("stop_key"))
    await user.runtime.userMessage()
    // The engine still says that it is stopped, so there is nothing to ask for.
    expect(await user.call()).toMatchObject(refused("stop_key"))
    expect([user.asked.length, user.inputs]).toEqual([1, []])
  })

  test("closes with the cell that failed, and the next call may ask", async () => {
    const user = subject()
    const cell = cellOf()
    const shown = user.question()
    const call = user.call(type, cell, cell.lifetimes.cell)
    await shown
    cell.cell.abort("cell_error")
    await call
    await user.answered(true)
    expect(user.asked).toHaveLength(2)
  })
})

test("a stop outlives the run it was made in", async () => {
  const user = subject()
  await user.answered(true)
  user.refuses({ code: "ControlRequired", reason: "user_stopped" })
  await user.call()
  await user.runtime.endWork()
  expect(await user.call()).toMatchObject(refused("user_stopped"))
  expect(user.asked).toHaveLength(1)
})

describe("where looking and input both ask", () => {
  const both = { read: "ask", exec: "ask" }

  test("the answer for input covers the looking it needs", async () => {
    const user = subject(both)
    await user.answered(true)
    expect(await user.call(look)).toMatchObject({ value: [] })
    expect(user.asked).toHaveLength(1)
  })

  test("a look that comes while the question for input is open waits for that answer", async () => {
    const user = subject(both)
    const shown = user.question()
    const calls = [user.call(), user.call(look)]
    await shown
    user.asked[0]?.answer(true)
    expect(await Promise.all(calls)).toMatchObject([{ reports: [{}] }, { value: [] }])
    expect(user.asked).toHaveLength(1)
  })

  test("input that comes while the question for looking is open is asked about after that answer", async () => {
    const user = subject(both)
    const looking = user.question()
    const calls = [user.call(look), user.call()]
    await looking
    const typing = user.question()
    expect(user.asked).toHaveLength(1)
    user.asked[0]?.answer(true)
    await typing
    user.asked[1]?.answer(true)
    expect(await Promise.all(calls)).toMatchObject([{ value: [] }, { reports: [{}] }])
    expect(user.asked).toHaveLength(2)
  })

  test("a yes to looking is none to input", async () => {
    const user = subject(both)
    const shown = user.question()
    const looking = user.call(look)
    await shown
    user.asked[0]?.answer(true)
    await looking
    expect(user.allowed()).toBe("ask")
    await user.answered(true)
    expect(user.asked).toHaveLength(2)
  })

  test("a yes to input does not lift a rule that denies looking", async () => {
    const user = subject({ read: "deny", exec: "ask" })
    await user.answered(true)
    expect(await user.call(look)).toMatchObject(refused("denied_by_rule"))
  })
})

describe("what a question says", () => {
  /** The question for looking or for input under these rules, and what the engine may do once the user said yes. */
  async function underRules(rule: object, input: object) {
    const user = subject(rule)
    const shown = user.question()
    const call = user.call(input)
    await shown
    user.asked[0]?.answer(true)
    await call
    return { body: user.asked[0]?.body ?? "", exec: user.allowed() }
  }

  test("the question for looking denies clicks only where the rules deny them", async () => {
    const answers = []
    for (const exec of ["allow", "ask", "deny"]) answers.push(await underRules({ read: "ask", exec }, look))
    expect(answers.map(({ exec }) => exec)).toEqual(["allow", "ask", "deny"])
    expect(answers.map(({ body }) => body.includes("cannot click"))).toEqual([false, false, true])
    expect(new Set(answers.map(({ body }) => body)).size).toBe(3)
  })

  test("the question for input promises a look only where the rules allow one", async () => {
    const bodies = []
    for (const read of ["allow", "ask", "deny"]) bodies.push((await underRules({ read, exec: "ask" }, type)).body)
    expect(bodies.map((body) => body.includes("cannot look"))).toEqual([false, false, true])
  })
})

describe("a rule", () => {
  test("that allows input asks nothing", async () => {
    const user = subject("allow")
    await user.call()
    expect([user.asked.length, user.inputs]).toEqual([0, ["allow"]])
  })

  test("that denies looking refuses before an engine starts, and one that asks asks", async () => {
    const denied = subject({ read: "deny", exec: "allow" })
    expect(await denied.call(look)).toMatchObject(refused("denied_by_rule"))
    expect(denied.starts()).toBe(0)
    const asks = subject({ read: "ask" })
    const shown = asks.question()
    const call = asks.call(look)
    await shown
    asks.asked[0]?.answer(true)
    expect(await call).toMatchObject({ value: [] })
    await asks.call(look)
    expect([asks.asked.length, asks.allowed()]).toEqual([1, "ask"])
  })
})
