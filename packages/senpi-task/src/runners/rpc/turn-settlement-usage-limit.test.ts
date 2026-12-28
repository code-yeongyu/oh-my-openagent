import { describe, expect, test } from "bun:test"

import type { RunnerOutcome } from "../in-process/child-handle"
import { createTurnSettlement, type TurnSettlementProbe } from "./turn-settlement"
import { createTurnWakeSources } from "./turn-wake-sources"
import { createManualSettlementScheduler, flushSettlement } from "./turn-settlement.test-support"

// senpi's own rewrite of a limit whose body names no model (omo#9711, omo#11383).
const ACCOUNT_LIMIT =
  "The anthropic account usage limit has been reached (resets at 2026-10-27T11:03:15Z). Switch to another provider with /model, or configure another provider in retry.fallbackChains."
const PROVIDER_TIMEOUT = "Provider stream start timed out after 300000ms"

function agentEnd(errorMessage: string, willRetry: boolean): unknown {
  return {
    type: "agent_end",
    willRetry,
    messages: [{ role: "assistant", content: [], stopReason: "error", errorMessage }],
  }
}

function completedEnd(): unknown {
  return {
    type: "agent_end",
    willRetry: false,
    messages: [{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }],
  }
}

const idle = (): Promise<TurnSettlementProbe> =>
  Promise.resolve({ isStreaming: false, isCompacting: false, steering: [], followUp: [], pendingMessageCount: 0 })

function createFixture(options: { readonly monitorLive: boolean }) {
  const wakes = createTurnWakeSources()
  if (options.monitorLive) {
    wakes.observe({
      type: "extension_event",
      name: "terminal_monitor_state",
      data: { activeCount: 1, monitors: [{ id: "mon_1" }] },
    })
  }
  const scheduler = createManualSettlementScheduler()
  const settled: RunnerOutcome[] = []
  const settlement = createTurnSettlement({
    settle: (outcome) => {
      settled.push(outcome)
    },
    abortedByUser: () => false,
    baseline: () => undefined,
    finalText: () => undefined,
    probe: idle,
    settleConfirmMs: 10_000,
    wakeSourcesLive: () => wakes.hasLiveWakeSources(),
    scheduleConfirmation: scheduler.scheduler,
  })
  return { settlement, scheduler, settled }
}

describe("a usage-limit error settles within one confirmation interval (omo#9711)", () => {
  test.each([
    { type: "auto_retry_start", delayMs: 45_000 },
    { type: "agent_end", delayMs: 45_000 },
  ])("an announced delayed retry retains its full backoff and completes: %p", (delayEvent) => {
    const fixture = createFixture({ monitorLive: false })
    fixture.settlement.observe({
      ...(agentEnd(ACCOUNT_LIMIT, true) as object),
      ...(delayEvent.type === "agent_end" ? delayEvent : {}),
    } as never)
    if (delayEvent.type !== "agent_end") fixture.settlement.observe(delayEvent as never)
    expect(fixture.scheduler.nextDelay()).toBe(55_000)
    expect(fixture.settled).toEqual([])
    fixture.settlement.observe({ type: "agent_start" } as never)
    fixture.settlement.observe(completedEnd() as never)
    fixture.settlement.observe({ type: "agent_idle" } as never)
    expect(fixture.settled).toEqual([{ status: "completed", finalResponse: "done" }])
    expect(fixture.scheduler.pending()).toBe(0)
  })

  test("a usage limit with Retry-After seconds honors the stated delay", () => {
    const fixture = createFixture({ monitorLive: false })
    fixture.settlement.observe(agentEnd(`${ACCOUNT_LIMIT} Retry-After: 45`, true) as never)
    expect(fixture.scheduler.nextDelay()).toBe(55_000)
  })

  test.each([false, true])(
    "#given a terminal usage-limit end (monitor live: %p) #when the confirmation fires #then the turn settles failed with the provider's reason",
    async (monitorLive) => {
      // given
      const fixture = createFixture({ monitorLive })

      // when
      fixture.settlement.observe(agentEnd(ACCOUNT_LIMIT, false) as never)
      fixture.scheduler.runNext()
      await flushSettlement()

      // then
      expect(fixture.settled).toEqual([
        { status: "error", failure: { kind: "child-turn-failed", message: ACCOUNT_LIMIT } },
      ])
      expect(fixture.scheduler.pending()).toBe(0)
    },
  )

  test("#given the engine announces a retry on a usage limit #when no run starts before the confirmation #then the turn settles failed", async () => {
    // given
    const fixture = createFixture({ monitorLive: false })

    // when - one agent_end { willRetry: true }, then nothing
    fixture.settlement.observe(agentEnd(ACCOUNT_LIMIT, true) as never)
    expect(fixture.scheduler.pending()).toBe(1)
    fixture.scheduler.runNext()
    await flushSettlement()

    // then
    expect(fixture.settled).toEqual([
      { status: "error", failure: { kind: "child-turn-failed", message: ACCOUNT_LIMIT } },
    ])
  })

  test("#given the engine announces a retry on a usage limit #when the retry run starts and completes #then the completed outcome is the turn's", () => {
    // given
    const fixture = createFixture({ monitorLive: false })

    // when
    fixture.settlement.observe(agentEnd(ACCOUNT_LIMIT, true) as never)
    fixture.settlement.observe({ type: "agent_start" } as never)
    fixture.settlement.observe(completedEnd() as never)
    fixture.settlement.observe({ type: "agent_idle" } as never)

    // then
    expect(fixture.scheduler.pending()).toBe(0)
    expect(fixture.settled).toEqual([{ status: "completed", finalResponse: "done" }])
  })

  test("#given a held usage-limit error #when a monitor wake starts a run that hits the spent account again #then that end settles failed at once", () => {
    // given
    const fixture = createFixture({ monitorLive: true })
    fixture.settlement.observe(agentEnd(ACCOUNT_LIMIT, false) as never)

    // when
    fixture.settlement.observe({ type: "agent_start" } as never)
    fixture.settlement.observe(agentEnd(ACCOUNT_LIMIT, false) as never)

    // then - no second wait, nothing left armed
    expect(fixture.settled).toHaveLength(1)
    expect(fixture.settled[0]?.status).toBe("error")
    expect(fixture.scheduler.pending()).toBe(0)
  })

  test("#given a non-limit error held by a live monitor #when the confirmation fires #then it re-arms instead of giving up", async () => {
    // given
    const fixture = createFixture({ monitorLive: true })
    fixture.settlement.observe(agentEnd(PROVIDER_TIMEOUT, false) as never)

    // when
    fixture.scheduler.runNext()
    await flushSettlement()

    // then
    expect(fixture.settled).toEqual([])
    expect(fixture.scheduler.pending()).toBe(1)
  })
})

describe("the RPC model limit clock belongs to one assistant turn (#17374)", () => {
  const identity = { role: "assistant", provider: "gateway", model: "opus", timestamp: 123, stopReason: "error" }
  const projected = "gateway/opus hit its usage limit"
  const raw = "Usage limit reached. Your limit resets 9:35pm. Private detail."

  function failure(input: {
    raw?: string
    final?: object
    boundary?: "agent_start" | "turn_start" | "agent_idle"
    aborted?: boolean
  }) {
    const { settlement, settled } = createFixture({ monitorLive: false })
    settlement.observe({ type: "turn_end", message: { ...identity, errorMessage: input.raw ?? raw } } as never)
    if (input.boundary) settlement.observe({ type: input.boundary } as never)
    const errorCause = { type: "usage_limit", scope: "model" }
    settlement.observe({
      type: "agent_end",
      willRetry: false,
      aborted: input.aborted,
      messages: [{ ...identity, errorMessage: projected, errorCause, ...input.final }],
    } as never)
    settlement.observe({ type: "agent_idle" } as never)
    const [outcome] = settled
    return outcome?.status === "error" ? outcome.failure.message : undefined
  }

  test("#given a matching model limit #when projected #then only the clock crosses the boundary", () => {
    expect(failure({})).toBe(`${projected} (resets 9:35pm)`)
    expect(failure({ raw: "Usage limit reached. Resets at 23:50." })).toBe(`${projected} (resets 23:50)`)
    expect(failure({ raw: "Resets at 9pm." })).toBe(projected)
    for (const errorMessage of [ACCOUNT_LIMIT, `${projected} (resets 7pm)`, "The account is out of credit."]) {
      expect(failure({ final: { errorMessage } })).toBe(errorMessage)
    }
  })

  test("#given a stale or unusable hint #when the turn ends #then the projection stands", () => {
    for (const final of [
      { provider: "other" },
      { model: "other" },
      { timestamp: 456 },
      { errorCause: { type: "usage_limit", scope: "account" } },
    ]) {
      expect(failure({ final })).toBe(projected)
    }
    expect(failure({ aborted: true })).toBe(projected)
    for (const boundary of ["agent_start", "turn_start", "agent_idle"] as const) {
      expect(failure({ boundary })).toBe(projected)
    }
    for (const text of ["", "resets 29:85pm", "resets private detail", "resets 9:12pmX", "resets 3:20pm UTC"]) {
      expect(failure({ raw: `Usage limit reached. ${text}` })).toBe(projected)
    }
  })
})
