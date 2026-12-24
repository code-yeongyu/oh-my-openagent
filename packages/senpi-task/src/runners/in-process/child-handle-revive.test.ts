import { describe, expect, test } from "bun:test"

import { createChildHandle, type ChildSession, type ChildSessionListener } from "./child-handle"

type FakeSessionControls = {
  readonly session: ChildSession
  readonly followUpCalls: string[]
  readonly steerCalls: string[]
  readonly engineRun: { active: boolean }
  readonly lastText: { value: string | undefined }
  readonly promptCalls: () => number
  resolvePrompt: () => void
}

// Minimal controllable ChildSession: prompt() resolves on demand (a turn), followUp() records only.
function createFakeSession(sessionId = "child-session-1"): FakeSessionControls {
  const followUpCalls: string[] = []
  const steerCalls: string[] = []
  const engineRun = { active: false }
  const lastText = { value: undefined as string | undefined }
  const counters = { promptCalls: 0 }
  let settle: (() => void) | undefined
  const session: ChildSession = {
    sessionId,
    get isStreaming() {
      return engineRun.active
    },
    async prompt(text, options) {
      if (options?.streamingBehavior !== undefined) {
        await session[options.streamingBehavior](text)
        options.preflightResult?.(true)
        return
      }
      counters.promptCalls += 1
      return new Promise<void>((resolve) => {
        settle = resolve
      })
    },
    async steer(text: string) {
      steerCalls.push(text)
      return "handled"
    },
    async followUp(text: string) {
      followUpCalls.push(text)
      return "handled"
    },
    async abort() {},
    subscribe(_listener: ChildSessionListener) {
      return () => {}
    },
    getLastAssistantText() {
      return lastText.value
    },
    dispose() {},
  }
  return {
    session,
    followUpCalls,
    steerCalls,
    engineRun,
    lastText,
    promptCalls: () => counters.promptCalls,
    resolvePrompt: () => settle?.(),
  }
}

describe("createChildHandle revive", () => {
  test("#given a running child #when followed up mid-turn #then it queues via followUp without starting a new turn", async () => {
    // given a first turn still in flight
    const fake = createFakeSession()
    const handle = createChildHandle({ taskId: "task-1", session: fake.session, promptText: "do the work" })

    // when a follow-up arrives while the agent is busy
    await handle.followUp("more context")

    // then it is queued, not started as a fresh prompt turn
    expect(fake.followUpCalls).toEqual(["more context"])
    expect(fake.promptCalls()).toBe(1)
    fake.lastText.value = "done"
    fake.resolvePrompt()
    expect(await handle.waitForIdle()).toEqual({ status: "completed", finalResponse: "done" })
  })

  test("#given a completed resident child #when revived with a follow-up #then a fresh turn is tracked and waitForIdle reflects the new outcome", async () => {
    // given the first turn has completed and the child is idle/resident
    const fake = createFakeSession()
    const handle = createChildHandle({ taskId: "task-1", session: fake.session, promptText: "do the work" })
    fake.lastText.value = "first"
    fake.resolvePrompt()
    expect(await handle.waitForIdle()).toEqual({ status: "completed", finalResponse: "first" })
    expect(fake.promptCalls()).toBe(1)

    // when a follow-up revives the idle child and the new turn produces fresh output
    await handle.followUp("again")
    fake.lastText.value = "second"

    // then a fresh turn is driven and waitForIdle re-arms to the SECOND turn's outcome
    expect(fake.promptCalls()).toBe(2)
    fake.resolvePrompt()
    expect(await handle.waitForIdle()).toEqual({ status: "completed", finalResponse: "second" })
  })

  test("#given a run the engine started and has not announced yet #when two steers arrive #then both join that run in the order sent", async () => {
    // given
    const fake = createFakeSession()
    const handle = createChildHandle({ taskId: "task-1", session: fake.session, promptText: "do the work" })
    fake.lastText.value = "first"
    fake.resolvePrompt()
    await handle.waitForIdle()
    fake.engineRun.active = true

    // when
    await Promise.all([handle.steer("one"), handle.steer("two")])

    // then
    expect(fake.steerCalls).toEqual(["one", "two"])
    expect(fake.promptCalls()).toBe(1)
  })
})
