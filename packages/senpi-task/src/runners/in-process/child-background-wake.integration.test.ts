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

describe("in-process child whose turn ends on a background command (#17774)", () => {
  test("#given a real background command still running at turn end #when it finishes #then the engine wakes the child and its answer is the outcome", async () => {
    // given - a child that starts a command the test releases, and ends its turn with a progress note
    let requests = 0
    let firstRequest = ""
    const turnEnded = Promise.withResolvers<void>()
    machine = await createBuiltinChildMachine((messages) => {
      requests += 1
      if (requests === 1) {
        firstRequest = JSON.stringify(messages)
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
      if (requests === 2) return assistant("child-succeeds", "stop", "I started it and will report when it finishes")
      return assistant("child-succeeds", "stop", `woken: ${JSON.stringify(messages.at(-1)).includes("finished")}`)
    })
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
      }).start(machine.spec("background-wake", "succeeds")),
    )

    // when
    await turnEnded.promise
    writeFileSync(join(machine.cwd, "go"), "")
    const outcome = await child.waitForOutcome()
    await child.dispose()

    // then
    expect(outcome).toMatchObject({ status: "completed", finalResponse: "woken: true" })
    expect(firstRequest).toContain("reply with done")
    expect(firstRequest).not.toContain("first request of the session")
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
