import { afterEach, describe, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"

import { adaptInProcessHandle } from "../../manager/child-handle"
import { assistant } from "../__fixtures__/in-process-fallback-session"
import { InProcessRunner } from "../in-process"
import { createBuiltinChildMachine, type BuiltinChildMachine } from "./__fixtures__/builtin-child"
import { defaultCreateChildSession } from "./create-child-session"

let machine: BuiltinChildMachine | undefined

afterEach(() => {
  machine?.cleanup()
  machine = undefined
})

/** A child that starts a command the test releases, ends its turn with a progress note, then answers through `reply`. */
async function childHeldOnCommand(reply: (lastMessage: string) => string) {
  const requests: string[] = []
  const turnEnded = Promise.withResolvers<void>()
  const held = await createBuiltinChildMachine((messages) => {
    requests.push(JSON.stringify(messages))
    if (requests.length === 1) {
      return {
        ...assistant("child-succeeds", "toolUse", ""),
        content: [
          {
            type: "toolCall",
            id: "call-1",
            name: "eval",
            arguments: {
              language: "js",
              summary: "Start the command",
              code: 'const r = await tool.bash({ command: "until [ -e go ]; do sleep 0.05; done; echo finished", run_in_background: true }); r.text',
            },
          },
        ],
      }
    }
    if (requests.length === 2) {
      return assistant("child-succeeds", "stop", "I started it and will report when it finishes")
    }
    return assistant("child-succeeds", "stop", reply(JSON.stringify(messages.at(-1))))
  })
  machine = held
  const child = adaptInProcessHandle(
    await new InProcessRunner({
      dialogs: { forward: async () => ({ kind: "value", value: "Allow once" }) },
      createSession: async (options, dialogs) => {
        const session = await defaultCreateChildSession(options, dialogs)
        session.subscribe((event) => {
          if (event.type === "agent_end") turnEnded.resolve()
        })
        return session
      },
    }).start(held.spec("background-wake", "succeeds")),
  )
  await turnEnded.promise
  return { child, requests, finishCommand: () => writeFileSync(join(held.cwd, "go"), "") }
}

describe("in-process child whose turn ends on a background command (#17774)", () => {
  test("#given a real background command still running at turn end #when it finishes #then the engine wakes the child and its answer is the outcome", async () => {
    // given
    const { child, requests, finishCommand } = await childHeldOnCommand(
      (lastMessage) => `woken: ${lastMessage.includes("finished")}`,
    )

    // when
    finishCommand()
    const outcome = await child.waitForOutcome()
    await child.dispose()

    // then
    expect(outcome).toMatchObject({ status: "completed", finalResponse: "woken: true" })
    expect(requests[0]).toContain("reply with done")
    expect(requests[0]).not.toContain("first request of the session")
  })

  test.each([
    ["steer", "agent_start"],
    ["followUp", "agent_start"],
    ["steer", "agent_end"],
    ["followUp", "agent_end"],
  ] as const)(
    "#given the command woke the child #when a %s arrives at the wake turn's %s #then the outcome is the answer to it, not the answer before it",
    async (mode, moment) => {
      // given
      const { child, requests, finishCommand } = await childHeldOnCommand((lastMessage) =>
        lastMessage.includes("one more thing") ? "answered the message" : "answered the command",
      )
      const sent = Promise.withResolvers<void>()
      const unsubscribe = child.subscribe((event) => {
        if (event.type !== moment) return
        unsubscribe()
        child[mode]("one more thing").then(sent.resolve, sent.reject)
      })

      // when
      finishCommand()
      await sent.promise
      const outcome = await child.waitForOutcome()
      await child.dispose()

      // then
      expect(outcome).toMatchObject({ status: "completed", finalResponse: "answered the message" })
      expect(requests).toHaveLength(4)
    },
  )

  test("#given the command woke the child #when two steers arrive at the wake turn's agent_end #then the child reads each once, in the order sent, and the last answer is the outcome", async () => {
    // given
    const { child, requests, finishCommand } = await childHeldOnCommand((lastMessage) =>
      lastMessage.includes("second thing") ? "answered the second" : "answered something earlier",
    )
    const sent = Promise.withResolvers<void>()
    const unsubscribe = child.subscribe((event) => {
      if (event.type !== "agent_end") return
      unsubscribe()
      Promise.all([child.steer("first thing"), child.steer("second thing")]).then(() => sent.resolve(), sent.reject)
    })

    // when
    finishCommand()
    await sent.promise
    const outcome = await child.waitForOutcome()
    await child.dispose()

    // then
    expect(outcome).toMatchObject({ status: "completed", finalResponse: "answered the second" })
    expect(requests.at(-1)?.match(/first thing|second thing/g)).toEqual(["first thing", "second thing"])
  })

  test("#given a child that finishes with its context more than half full #when it has answered #then no further model request follows", async () => {
    // given
    let requests = 0
    const settled = Promise.withResolvers<void>()
    machine = await createBuiltinChildMachine(() => {
      requests += 1
      const usage = { ...assistant("child-succeeds", "stop", "").usage, input: 120_000, totalTokens: 120_000 }
      if (requests > 1) return { ...assistant("child-succeeds", "stop", "child done"), usage }
      const work = assistant("child-succeeds", "toolUse", "a long analysis ".repeat(8_000))
      const call = { type: "toolCall", id: "call-1", name: "missing_tool", arguments: {} } as const
      return { ...work, content: [...work.content, call], usage }
    })
    const child = adaptInProcessHandle(
      await new InProcessRunner({
        createSession: async (options, dialogs) => {
          const session = await defaultCreateChildSession(options, dialogs)
          session.subscribe((event) => {
            if (event.type === "agent_idle") settled.resolve()
          })
          return session
        },
      }).start({ ...machine.spec("half-full", "succeeds"), prompt: "a long task ".repeat(12_000) }),
    )

    // when
    const outcome = await child.waitForOutcome()
    await settled.promise
    await child.dispose()

    // then
    expect(outcome).toMatchObject({ status: "completed", finalResponse: "child done" })
    expect(requests).toBe(2)
  })
})
