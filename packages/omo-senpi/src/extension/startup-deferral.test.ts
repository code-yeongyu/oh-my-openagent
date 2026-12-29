/// <reference types="bun-types" />

import { afterEach, describe, expect, it, jest } from "bun:test"

import {
  createFirstRequestScheduler,
  createLazyValue,
  createStartupDeferral,
  deferUntilAfterFirstPaint,
} from "./startup-deferral"

afterEach(() => jest.useRealTimers())

type Scheduled = { readonly run: () => void; cancelled: boolean }

function recordingScheduler(scheduled: Scheduled[]): (run: () => void) => () => void {
  return (run) => {
    const entry: Scheduled = { run, cancelled: false }
    scheduled.push(entry)
    return () => {
      entry.cancelled = true
    }
  }
}

describe("createLazyValue", () => {
  it("#given a lazy value #when it is never read #then the factory never runs", () => {
    // given
    let constructions = 0
    const lazy = createLazyValue(() => {
      constructions += 1
      return { id: constructions }
    })

    // then
    expect(lazy.constructed).toBe(false)
    expect(constructions).toBe(0)
  })

  it("#given a lazy value #when it is read twice #then the factory runs once and the same value comes back", () => {
    // given
    let constructions = 0
    const lazy = createLazyValue(() => {
      constructions += 1
      return { id: constructions }
    })

    // when
    const first = lazy.get()
    const second = lazy.get()

    // then
    expect(constructions).toBe(1)
    expect(lazy.constructed).toBe(true)
    expect(second).toBe(first)
  })

  it("#given a factory returning undefined #when the value is read twice #then it is still constructed once", () => {
    // given
    let constructions = 0
    const lazy = createLazyValue<undefined>(() => {
      constructions += 1
      return undefined
    })

    // when
    lazy.get()
    lazy.get()

    // then
    expect(constructions).toBe(1)
  })
})

describe("createStartupDeferral", () => {
  it("#given deferred work #when it is deferred #then nothing runs until the scheduled tick", () => {
    // given
    const scheduled: Scheduled[] = []
    const deferral = createStartupDeferral({ schedule: recordingScheduler(scheduled) })
    let ran = 0

    // when
    deferral.defer("probe", () => {
      ran += 1
    })

    // then
    expect(ran).toBe(0)
    expect(scheduled).toHaveLength(1)

    // when
    scheduled[0]?.run()

    // then
    expect(ran).toBe(1)
  })

  it("#given pending work #when the deferral retires #then the scheduled tick is cancelled and later work is refused", () => {
    // given
    const scheduled: Scheduled[] = []
    const deferral = createStartupDeferral({ schedule: recordingScheduler(scheduled) })
    let ran = 0
    deferral.defer("pending", () => {
      ran += 1
    })

    // when
    deferral.retire()
    scheduled[0]?.run()
    deferral.defer("late", () => {
      ran += 1
    })

    // then
    expect(scheduled[0]?.cancelled).toBe(true)
    expect(scheduled).toHaveLength(1)
    expect(ran).toBe(0)
  })

  it("#given work that throws #when its tick runs #then the failure is reported and never escapes the scheduler", () => {
    // given
    const scheduled: Scheduled[] = []
    const failures: Array<{ label: string; error: unknown }> = []
    const deferral = createStartupDeferral({
      schedule: recordingScheduler(scheduled),
      onError: (label, error) => failures.push({ label, error }),
    })
    deferral.defer("boom", () => {
      throw new Error("deferred boom")
    })

    // when
    scheduled[0]?.run()

    // then
    expect(failures).toHaveLength(1)
    expect(failures[0]?.label).toBe("boom")
  })

  it("#given asynchronous work that rejects #when its tick runs #then the rejection is reported", async () => {
    // given
    const scheduled: Scheduled[] = []
    const failures: Array<{ label: string; error: unknown }> = []
    const deferral = createStartupDeferral({
      schedule: recordingScheduler(scheduled),
      onError: (label, error) => failures.push({ label, error }),
    })
    deferral.defer("async-boom", async () => {
      throw new Error("deferred async boom")
    })

    // when
    scheduled[0]?.run()
    await Promise.resolve()

    // then
    expect(failures).toHaveLength(1)
    expect(failures[0]?.label).toBe("async-boom")
  })
})

describe("createFirstRequestScheduler", () => {
  function gate(maxWaitMs = 5_000): {
    schedule: ReturnType<typeof createFirstRequestScheduler>
    fire: (event: string) => void
  } {
    const handlers = new Map<string, Array<() => void>>()
    const schedule = createFirstRequestScheduler({
      on: (event, handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
      backstopMs: 60_000,
      maxWaitMs,
    })
    return {
      schedule,
      fire: (event) => {
        for (const handler of handlers.get(event) ?? []) handler()
      },
    }
  }

  it("#given queued work #when no request has left #then nothing runs before the gate opens", () => {
    // given
    jest.useFakeTimers()
    const { schedule, fire } = gate()
    let ran = 0

    // when
    schedule(() => {
      ran += 1
    })

    // then
    expect(ran).toBe(0)

    // when the first provider request has left
    fire("before_provider_request")
    jest.advanceTimersByTime(1)

    // then
    expect(ran).toBe(1)
  })

  it("#given queued work #when the user submits an input #then the gate stays shut until that request has left", () => {
    // given
    jest.useFakeTimers()
    const { schedule, fire } = gate()
    let ran = 0
    schedule(() => {
      ran += 1
    })

    // when
    fire("input")
    jest.advanceTimersByTime(1)

    // then
    expect(ran).toBe(0)

    // when
    fire("before_provider_request")
    jest.advanceTimersByTime(1)

    // then
    expect(ran).toBe(1)
  })

  it("#given an opened gate #when more work arrives #then it is scheduled on the next tick", async () => {
    // given
    const { schedule, fire } = gate()
    fire("before_provider_request")
    await new Promise((resolve) => setTimeout(resolve, 1))
    let ran = 0
    let finished: (() => void) | undefined
    const nextTick = new Promise<void>((resolve) => {
      finished = resolve
    })

    // when
    schedule(() => {
      ran += 1
      finished?.()
    })

    // then
    expect(ran).toBe(0)

    // when
    await nextTick

    // then
    expect(ran).toBe(1)
  })

  it("#given queued work #when it is cancelled before the gate opens #then opening the gate runs nothing", () => {
    // given
    jest.useFakeTimers()
    const { schedule, fire } = gate()
    let ran = 0
    const cancel = schedule(() => {
      ran += 1
    })

    // when
    cancel()
    fire("before_provider_request")
    fire("input")
    jest.advanceTimersByTime(10_000)

    // then
    expect(ran).toBe(0)
  })

  it("#given the gate #when it subscribes to its edges #then each edge is declared for the loop side", () => {
    // given
    const subscriptions: Array<{ event: string; options: unknown }> = []

    // when
    createFirstRequestScheduler({
      on: (event, _handler, options) => subscriptions.push({ event, options }),
      backstopMs: 60_000,
    })

    // then
    expect(subscriptions).toEqual([
      { event: "before_provider_request", options: { runs: "brain" } },
      { event: "input", options: { runs: "brain" } },
    ])
  })

  it("#given a hand placement #when work is queued #then it runs on the next tick without waiting for an edge or the backstop", async () => {
    // given
    const subscriptions: string[] = []
    const schedule = createFirstRequestScheduler({
      on: (event) => subscriptions.push(event),
      backstopMs: 60_000,
      placement: "hand",
    })
    let ran = 0

    // when
    schedule(() => {
      ran += 1
    })

    // then
    expect(subscriptions).toEqual([])
    expect(ran).toBe(0)

    // when
    await new Promise((resolve) => setTimeout(resolve, 1))

    // then
    expect(ran).toBe(1)
  })

  it("#given a session in which nobody submitted anything #when the quiet backstop elapses #then the work still runs once", async () => {
    // given
    const schedule = createFirstRequestScheduler({ on: () => undefined, backstopMs: 1 })
    let ran = 0

    // when
    schedule(() => {
      ran += 1
    })
    await new Promise((resolve) => setTimeout(resolve, 20))

    // then
    expect(ran).toBe(1)
  })
})

describe("createFirstRequestScheduler backstop and late edges", () => {
  function gate(
    backstopMs = 750,
    maxWaitMs = 5_000,
  ): {
    schedule: ReturnType<typeof createFirstRequestScheduler>
    fire: (event: string) => void
  } {
    const handlers = new Map<string, Array<() => void>>()
    const schedule = createFirstRequestScheduler({
      on: (event, handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
      backstopMs,
      maxWaitMs,
    })
    return {
      schedule,
      fire: (event) => {
        for (const handler of handlers.get(event) ?? []) handler()
      },
    }
  }

  it("#given a user input #when the quiet wait would have elapsed #then the wait restarts and the work stays queued", () => {
    // given
    jest.useFakeTimers()
    const { schedule, fire } = gate(40)
    let ran = 0
    schedule(() => {
      ran += 1
    })

    // when
    jest.advanceTimersByTime(25)
    fire("input")
    jest.advanceTimersByTime(25)

    // then
    expect(ran).toBe(0)

    // when
    jest.advanceTimersByTime(20)

    // then
    expect(ran).toBe(1)
  })

  it("#given a provider that never answers #when the request has left #then the gate opens once and later work takes the open path", () => {
    // given
    jest.useFakeTimers()
    const { schedule, fire } = gate()
    const runs: string[] = []
    schedule(() => runs.push("first"))

    // when the request has left and the provider stays silent
    fire("before_provider_request")
    jest.advanceTimersByTime(1)

    // then the gate opened once
    expect(runs).toEqual(["first"])

    // and later work takes the already-open path, not a quiet wait
    schedule(() => runs.push("second"))
    jest.advanceTimersByTime(1)
    expect(runs).toEqual(["first", "second"])

    // and an answer much later or another input cannot run anything again
    fire("after_provider_response")
    fire("input")
    jest.advanceTimersByTime(60_000)
    expect(runs).toEqual(["first", "second"])
  })

  it("#given a model that answers after 60 s #when the request has left #then the gate opens at request time and the late answer adds nothing", () => {
    // given
    jest.useFakeTimers()
    const { schedule, fire } = gate(750)
    const runs: string[] = []
    schedule(() => runs.push("deferred"))

    // when the prompt's request has left and the provider does not answer for 60 s
    fire("before_provider_request")
    jest.advanceTimersByTime(1)
    expect(runs).toEqual(["deferred"])

    // and work is deferred between the request leaving and the late answer
    schedule(() => runs.push("late-work"))
    jest.advanceTimersByTime(1)
    expect(runs).toEqual(["deferred", "late-work"])

    // then the response 60 s later finds an open gate and runs nothing a second time
    jest.advanceTimersByTime(60_000)
    fire("after_provider_response")
    expect(runs).toEqual(["deferred", "late-work"])
  })

  it("#given an answer #when no request has left #then the answer does not open the gate and the quiet wait opens it", () => {
    // given
    jest.useFakeTimers()
    const { schedule, fire } = gate(750)
    const runs: string[] = []
    schedule(() => runs.push("deferred"))

    // when an answer edge arrives though no request was ever seen
    fire("after_provider_response")
    jest.advanceTimersByTime(749)

    // then the answer did not open the gate
    expect(runs).toEqual([])

    // when the quiet wait elapses, the gate opens once
    jest.advanceTimersByTime(1)
    expect(runs).toEqual(["deferred"])
  })

  it("#given a person who types for 5 minutes without sending #when no input or request event fires #then the quiet backstop opens the gate once", () => {
    // given
    jest.useFakeTimers()
    const { schedule, fire } = gate(750)
    const runs: string[] = []
    schedule(() => runs.push("deferred"))

    // when five minutes pass with no submitted input and no provider request
    jest.advanceTimersByTime(300_000)
    expect(runs).toEqual(["deferred"])

    // and more work is deferred after the backstop
    schedule(() => runs.push("after-quiet"))
    jest.advanceTimersByTime(1)
    expect(runs).toEqual(["deferred", "after-quiet"])

    // then a later input or request cannot reopen or run the gate again
    fire("input")
    fire("before_provider_request")
    jest.advanceTimersByTime(300_000)
    expect(runs).toEqual(["deferred", "after-quiet"])
  })

  it("#given repeated inputs that keep restarting the quiet wait #when the hard ceiling elapses #then the gate still opens once", () => {
    // given
    jest.useFakeTimers()
    const { schedule, fire } = gate(750, 2_000)
    const runs: string[] = []
    schedule(() => runs.push("deferred"))

    // when a submitted input arrives every 500 ms without any request leaving
    for (let elapsed = 0; elapsed < 2_000; elapsed += 500) {
      fire("input")
      jest.advanceTimersByTime(500)
      if (elapsed + 500 < 2_000) expect(runs).toEqual([])
    }

    // then the hard ceiling opened the gate at 2000 ms regardless of the quiet timer resets
    expect(runs).toEqual(["deferred"])

    // and later work, input or a late request cannot run it again
    schedule(() => runs.push("late-work"))
    fire("input")
    fire("before_provider_request")
    jest.advanceTimersByTime(1)
    expect(runs).toEqual(["deferred", "late-work"])
  })
})

describe("deferUntilAfterFirstPaint", () => {
  it("#given a context without the seam #when work is deferred #then it runs inline so isolated hosts keep today's behaviour", () => {
    // given
    let ran = 0

    // when
    deferUntilAfterFirstPaint({}, "inline", () => {
      ran += 1
    })

    // then
    expect(ran).toBe(1)
  })

  it("#given a context carrying the seam #when work is deferred #then the seam owns it", () => {
    // given
    const deferred: string[] = []

    // when
    deferUntilAfterFirstPaint({ deferStartupWork: (label) => deferred.push(label) }, "seam", () => undefined)

    // then
    expect(deferred).toEqual(["seam"])
  })
})
