import { describe, expect, it } from "bun:test"

import { InFlightReads } from "@oh-my-opencode/memory-core"

import type { ComponentLogger } from "../../extension/types"

import { createShutdownDrain, shutdownDeadlineAt, type ShutdownDrain } from "./shutdown-drain"
import { gate, gatedStep } from "./shutdown-work.test-support"
import { type MemorySessionShutdownParts, runMemorySessionShutdown } from "./wiring-shutdown"

const SETTLED = { settled: async () => {} }

function shutdownParts(shutdownDrain: ShutdownDrain, work = new InFlightReads()): MemorySessionShutdownParts {
  return {
    shutdownDrain,
    maintenance: { ...SETTLED, dispose: () => {} },
    reflectionLive: { ...SETTLED, shutdown: () => {} },
    corpusCache: SETTLED,
    promptCache: SETTLED,
    launches: SETTLED,
    work,
    sessions: new Map(),
    kibitzerRef: {},
    resolveContext: () => undefined,
    factsWiringFor: () => ({}),
    resetSession: () => {},
    retireReconcile: () => undefined,
  }
}

describe("memory session shutdown budget", () => {
  it(
    "#given tracked memory work that never settles #when the session quits #then the drain's own steps run before that work spends the shared budget",
    async () => {
      // given
      const ran: string[] = []
      const drain = createShutdownDrain({
        steps: {
          flushJournal: async () => {
            ran.push("journal-flush")
          },
          enqueueFinalDelta: async () => {
            ran.push("facts-enqueue")
          },
          flushSkillsUsage: async () => {
            ran.push("skills-usage-flush")
          },
        },
      })
      drain.registerEvaluator(async () => {
        ran.push("shutdown-evaluator")
      })
      const work = new InFlightReads()
      const held = gate()
      const { step, finished } = gatedStep(held)
      void work.track(step)
      await held.entered

      // when
      await runMemorySessionShutdown(shutdownParts(drain, work), {
        reason: "quit",
        sessionId: "session-quit",
        deadlineAt: shutdownDeadlineAt(Date.now),
      })
      held.open()
      await finished

      // then
      expect(ran).toEqual(["journal-flush", "facts-enqueue", "skills-usage-flush", "shutdown-evaluator"])
    },
    process.platform === "win32" ? 20_000 : 5_000,
  )

  it("#given a quit whose steps all completed #when a later settle of the same session hits the budget #then its warning carries no step of the finished shutdown", async () => {
    // given
    const warningCalls: { message: string; details?: unknown }[] = []
    const logger: ComponentLogger = {
      info: () => {},
      warn: (message, details) => {
        warningCalls.push({ message, details })
      },
      error: () => {},
    }
    let clock = 0
    const input = { reason: "quit", sessionId: "session-quit", deadlineAt: 1_000, now: () => clock } as const
    const drain = createShutdownDrain({
      logger,
      steps: { flushJournal: async () => {}, enqueueFinalDelta: async () => {}, flushSkillsUsage: async () => {} },
    })

    // when: the handler runs to its end, then something races another settle for the same session
    await runMemorySessionShutdown(shutdownParts(drain), input)
    clock = 2_000
    const settled = await drain.raceDetached(input, "late-settle", () => new Promise<void>(() => {}))

    // then: the handler released the session's detached-step record, so nothing of it is left (#11696)
    expect(settled).toBe(false)
    expect(warningCalls.at(-1)?.details).toMatchObject({ step: "late-settle", completedSteps: [] })
  })
})
