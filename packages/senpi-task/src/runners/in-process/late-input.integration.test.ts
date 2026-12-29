import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"

import type { AgentSession } from "@code-yeongyu/senpi"

import { assistant } from "../__fixtures__/in-process-fallback-session"
import { InProcessRunner } from "../in-process"
import { createBuiltinChildMachine, type BuiltinChildMachine } from "./__fixtures__/builtin-child"
import type { ChildHandle } from "./child-handle"
import { defaultCreateChildSession } from "./create-child-session"

const WAIT_MS = 10_000
setDefaultTimeout(3 * WAIT_MS)

let machine: BuiltinChildMachine | undefined

afterEach(() => {
  machine?.cleanup()
  machine = undefined
})

function within<T>(promise: Promise<T>, what: string): Promise<T> {
  const expired = Promise.withResolvers<never>()
  const timer = setTimeout(() => expired.reject(new Error(`no ${what} within ${WAIT_MS} ms`)), WAIT_MS)
  return Promise.race([promise, expired.promise]).finally(() => clearTimeout(timer))
}

const START_COMMAND = `const r = await tool.bash({ command: "until [ -e go ]; do sleep 0.05; done; echo finished", run_in_background: true }); r.text`

/**
 * A child that is sent `text` during a run: its prompted turn, or the turn its own background command wakes. The engine
 * runs its input handlers before it queues a message; there this one waits for `release`, which the test calls once the
 * run it was sent to has settled.
 */
async function childSentDuringRun(mode: "steer" | "followUp", text: string, turn: "prompted" | "woken" = "prompted") {
  const target = turn === "prompted" ? 1 : 2
  const promptedIdle = Promise.withResolvers<void>()
  const started = Promise.withResolvers<ChildHandle>()
  const settled = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  const answered = Promise.withResolvers<void>()
  const sent = Promise.withResolvers<{ readonly accepted: Promise<void> }>()
  let requests = 0
  const held = await createBuiltinChildMachine((messages) => {
    requests += 1
    const read = JSON.stringify(messages).includes(text)
    if (read) answered.resolve()
    if (turn === "woken" && requests === 1)
      return {
        ...assistant("child-succeeds", "toolUse", ""),
        content: [
          {
            type: "toolCall",
            id: "call-1",
            name: "eval",
            arguments: { language: "js", summary: "Start", code: START_COMMAND },
          },
        ],
      }
    return assistant("child-succeeds", "stop", read ? "answered the message" : "first answer")
  })
  machine = held
  const runner = new InProcessRunner({
    dialogs: { forward: async () => ({ kind: "value", value: "Allow once" }) },
    createSession: async (options, dialogs) => {
      const session = (await defaultCreateChildSession(options, dialogs)) as AgentSession
      const emitInput = session.extensionRunner.emitInput.bind(session.extensionRunner)
      session.extensionRunner.emitInput = async (...input) => {
        if (input[0] === text) await released.promise
        return emitInput(...input)
      }
      let runs = 0
      session.subscribe((event) => {
        if (event.type === "agent_idle") promptedIdle.resolve()
        if (event.type === "agent_settled" && runs === target) settled.resolve()
        if (event.type !== "agent_start") return
        runs += 1
        if (runs === target) void started.promise.then((child) => sent.resolve({ accepted: child[mode](text) }))
      })
      return session
    },
  })
  const child = await runner.start(held.spec("late-input", "succeeds"))
  started.resolve(child)
  if (turn === "woken") {
    await within(promptedIdle.promise, "idle session after the prompted turn")
    writeFileSync(join(held.cwd, "go"), "")
  }
  const { accepted } = await within(sent.promise, "message sent during the run")
  await within(settled.promise, "settled run")
  return { child, accepted, answered: answered.promise, release: () => released.resolve(), requests: () => requests }
}

describe("input that reaches the engine's queue after the run it was sent to", () => {
  test.each([
    ["steer", "one more thing"],
    ["followUp", "one more thing"],
    ["steer", "/etc/hosts is the file I meant"],
    ["steer", "/goal pause"],
  ] as const)(
    "#given a %s of %j sent while the child runs #when the engine queues it only after that run settled #then the child answers it and that is the outcome",
    async (mode, text) => {
      // given
      const late = await childSentDuringRun(mode, text)

      // when
      late.release()

      // then
      await within(late.accepted, "accepted message")
      await within(late.answered, "answer to the message")
      expect(await within(late.child.waitForIdle(), "outcome")).toMatchObject({ finalResponse: "answered the message" })
      expect(late.requests()).toBe(2)
      await late.child.dispose()
    },
  )

  test("#given a steer sent during the turn that the child's own command woke #when the engine queues it only after that run settled #then its answer is the outcome", async () => {
    // given
    const late = await childSentDuringRun("steer", "one more thing", "woken")

    // when
    late.release()

    // then
    await within(late.accepted, "accepted message")
    expect(await within(late.child.waitForIdle(), "outcome")).toMatchObject({ finalResponse: "answered the message" })
    await late.child.dispose()
  })

  test("#given a message held by an input handler that hangs #when the child is aborted #then the abort ends the child without waiting for the handler", async () => {
    // given
    const late = await childSentDuringRun("steer", "one more thing")
    late.accepted.catch(() => undefined)

    // when
    await within(late.child.abort(), "abort")

    // then
    expect(await within(late.child.waitForIdle(), "outcome while the handler hangs")).toMatchObject({
      status: "cancelled",
    })
    late.release()
    await late.child.dispose()
    expect(late.requests()).toBe(1)
  })

  test.each(["abort", "dispose"] as const)(
    "#given a message held by an input handler that hangs #when the child gets %s #then its sender is told at once that it was not read",
    async (end) => {
      // given
      const late = await childSentDuringRun("steer", "one more thing")
      const refusal = late.accepted.then(
        () => "accepted",
        (error: Error) => `${error.name}: ${error.message}`,
      )

      // when
      const ended = Promise.resolve(late.child[end]())

      // then
      expect(await within(refusal, "answer to the sender while the handler hangs")).toBe(
        "AbortError: The task was stopped before it read this message.",
      )
      late.release()
      await within(ended, end)
      await late.child.dispose()
      expect(late.requests()).toBe(1)
    },
  )

  test("#given a message still on its way into the engine #when the child is aborted first #then the message starts no turn", async () => {
    // given
    const late = await childSentDuringRun("steer", "one more thing")
    const refused = late.accepted.then(
      () => "accepted",
      () => "refused",
    )

    // when
    await late.child.abort()
    late.release()

    // then
    expect(await within(refused, "decision on the message")).toBe("refused")
    await late.child.dispose()
    expect(late.requests()).toBe(1)
  })
})
