import { type Color, rgbColor } from "@earendil-works/pi-tui"
import type { PulseTheme } from "../pulse-mark"
import { describe, expect, test } from "bun:test"

import { createMemoryFooterLive, type MemoryFooterTimers } from "./status-live"
import { MEMORY_STATUS_KEY } from "./status"
import { readUi } from "./wiring-context"

interface FakeTimers extends MemoryFooterTimers {
  readonly live: () => number
  readonly now: () => number
  readonly advance: (ticks: number) => void
}

/** Deterministic timer double: nothing here depends on the wall clock. */
function fakeTimers(): FakeTimers {
  const handles = new Map<number, () => void>()
  let nextHandle = 1
  let now = 0
  return {
    set(callback) {
      const handle = nextHandle
      nextHandle += 1
      handles.set(handle, callback)
      return handle
    },
    clear(handle) {
      handles.delete(handle as number)
    },
    live: () => handles.size,
    now: () => now,
    advance(ticks) {
      for (let tick = 0; tick < ticks; tick += 1) {
        now += 90
        for (const [handle, callback] of [...handles]) {
          if (handles.delete(handle)) callback()
        }
      }
    },
  }
}

function recorder() {
  const calls: Array<{ key: string; text: string | undefined }> = []
  return {
    calls,
    ui: {
      setStatus(key: string, text: string | undefined): void {
        calls.push({ key, text })
      },
    },
  }
}

describe("memory footer live", () => {
  test("#given an active reflection run #when frames tick at the animation cadence #then the memory key cycles reflecting frames", () => {
    const timers = fakeTimers()
    const ui = recorder()
    const options = { timers, now: timers.now }
    const live = createMemoryFooterLive(options)
    const lateUi = recorder()
    const late = createMemoryFooterLive(options)

    live.setActive("agent-test", true, ui.ui)
    timers.advance(3)
    late.setActive("agent-late", true, lateUi.ui)
    timers.advance(7)

    expect(ui.calls).toEqual(
      [..."⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⠋"].map((frame) => ({ key: MEMORY_STATUS_KEY, text: `mem:agent-test ${frame} reflecting` })),
    )
    expect(lateUi.calls[0]?.text).toBe("mem:agent-late ⠸ reflecting")
    expect(lateUi.calls.at(-1)?.text).toBe("mem:agent-late ⠋ reflecting")
    late.dispose()
    live.dispose()
  })

  test("#given a host theme #when frames tick #then the mark keeps its shape, changes only in brightness, and moves no text spinner", () => {
    const timers = fakeTimers()
    const { calls, ui } = recorder()
    const colors: Color[] = []
    const theme: PulseTheme = {
      colors: { accent: rgbColor(0, 0, 200), muted: rgbColor(100, 100, 100), selectedBg: rgbColor(0, 0, 0) },
      fg: (_color, text) => text,
      style: (text, { fg }) => {
        colors.push(fg)
        return text
      },
    }
    const live = createMemoryFooterLive({ timers, now: timers.now })

    live.setActive("agent-test", true, { ...ui, theme })
    timers.advance(4)

    expect(new Set(calls.map((call) => call.text))).toEqual(new Set(["mem:agent-test ● reflecting"]))
    expect(new Set(colors.map((color) => JSON.stringify(color))).size).toBe(5)
    live.dispose()
  })

  test("#given activation on a frame boundary #when the next repaint is scheduled #then it waits a full frame", () => {
    const delays: number[] = []
    const timers: MemoryFooterTimers = {
      set(_callback, delayMs) {
        delays.push(delayMs)
        return 1
      },
      clear() {},
    }
    const ui = recorder()
    const live = createMemoryFooterLive({ timers, now: () => 0 })

    live.setActive("agent-test", true, ui.ui)

    expect(delays).toEqual([90])
    live.dispose()
  })

  test("#given a run that settles #when the run is marked inactive #then the timer stops and the segment line is restored", async () => {
    const timers = fakeTimers()
    const ui = recorder()
    const live = createMemoryFooterLive({
      timers,
      refreshSegments: async (identity) => `mem:${identity} 2h ago* (+4)`,
    })

    live.setActive("agent-test", true, ui.ui)
    timers.advance(2)
    expect(timers.live()).toBe(1)

    live.setActive("agent-test", false, ui.ui)
    await live.settled()

    expect(timers.live()).toBe(0)
    expect(ui.calls.at(-1)).toEqual({
      key: MEMORY_STATUS_KEY,
      text: "mem:agent-test 2h ago* (+4)",
    })
    live.dispose()
  })

  test("#given an animating run #when dispose runs for a session shutdown #then no timer survives and no further status is published", () => {
    const timers = fakeTimers()
    const ui = recorder()
    const live = createMemoryFooterLive({ timers })

    live.setActive("agent-test", true, ui.ui)
    timers.advance(1)
    const before = ui.calls.length

    live.dispose()

    expect(timers.live()).toBe(0)
    timers.advance(5)
    expect(ui.calls).toHaveLength(before)
  })

  test("#given no bound identity #when activity is reported #then nothing animates and no timer starts", () => {
    const timers = fakeTimers()
    const ui = recorder()
    const live = createMemoryFooterLive({ timers })

    live.setActive(undefined, true, ui.ui)
    timers.advance(3)

    expect(timers.live()).toBe(0)
    expect(ui.calls).toEqual([])
    live.dispose()
  })

  test("#given repeated activation for the same run #when setActive is called twice #then a single timer is live", () => {
    const timers = fakeTimers()
    const ui = recorder()
    const live = createMemoryFooterLive({ timers })

    live.setActive("agent-test", true, ui.ui)
    live.setActive("agent-test", true, ui.ui)

    expect(timers.live()).toBe(1)
    live.dispose()
  })

  test("#given an unchanged fingerprint #when refresh is requested twice #then the second refresh does no recompute", async () => {
    const timers = fakeTimers()
    const ui = recorder()
    let computes = 0
    const live = createMemoryFooterLive({
      timers,
      fingerprint: async () => "sha-1|dirty|0|0",
      refreshSegments: async (identity) => {
        computes += 1
        return `mem:${identity} 1m ago`
      },
    })

    await live.refresh("agent-test", ui.ui)
    await live.refresh("agent-test", ui.ui)

    expect(computes).toBe(1)
    expect(ui.calls).toHaveLength(1)
    live.dispose()
  })

  test("#given HEAD moves after a cached refresh #when the fingerprint changes #then the stale footer is replaced", async () => {
    const timers = fakeTimers()
    const ui = recorder()
    let head = "sha-1"
    const live = createMemoryFooterLive({
      timers,
      fingerprint: async () => `${head}|clean|0|0`,
      refreshSegments: async (identity) => `mem:${identity} ${head}`,
    })

    await live.refresh("agent-test", ui.ui)
    head = "sha-2"
    await live.refresh("agent-test", ui.ui)

    expect(ui.calls.map((call) => call.text)).toEqual(["mem:agent-test sha-1", "mem:agent-test sha-2"])
    live.dispose()
  })

  test("#given a run is active #when a segment refresh is requested #then the spinner is not overwritten", async () => {
    const timers = fakeTimers()
    const ui = recorder()
    const live = createMemoryFooterLive({
      timers,
      fingerprint: async () => "sha-1|clean|0|0",
      refreshSegments: async (identity) => `mem:${identity} 1m ago`,
    })

    live.setActive("agent-test", true, ui.ui)
    const framesOnly = ui.calls.length
    await live.refresh("agent-test", ui.ui)

    expect(ui.calls).toHaveLength(framesOnly)
    live.dispose()
  })

  test("#given a refresh source that throws #when refresh runs #then the failure is swallowed and no status is published", async () => {
    const timers = fakeTimers()
    const ui = recorder()
    const live = createMemoryFooterLive({
      timers,
      fingerprint: async () => {
        throw new Error("git exploded")
      },
      refreshSegments: async () => "unused",
    })

    await live.refresh("agent-test", ui.ui)

    expect(ui.calls).toEqual([])
    live.dispose()
  })

  test("#given an animating run #when stop runs for a footer clear #then the interval dies and no further status is published", () => {
    const timers = fakeTimers()
    const ui = recorder()
    const live = createMemoryFooterLive({ timers })

    live.setActive("agent-test", true, ui.ui)
    timers.advance(2)
    const before = ui.calls.length

    live.stop()

    expect(timers.live()).toBe(0)
    timers.advance(10)
    expect(ui.calls).toHaveLength(before)
    live.dispose()
  })

  test("#given a stopped footer #when a later session activates a run #then animation resumes", () => {
    const timers = fakeTimers()
    const ui = recorder()
    const live = createMemoryFooterLive({ timers })

    live.setActive("agent-test", true, ui.ui)
    live.stop()
    const afterStop = ui.calls.length
    live.setActive("agent-test", true, ui.ui)
    timers.advance(1)

    expect(timers.live()).toBe(1)
    expect(ui.calls.length).toBeGreaterThan(afterStop)
    live.dispose()
  })

  test("#given a disposed footer #when activity or refresh arrive afterwards #then no status is published", async () => {
    const timers = fakeTimers()
    const ui = recorder()
    const live = createMemoryFooterLive({
      timers,
      fingerprint: async () => "sha|clean|0|0",
      refreshSegments: async () => "mem:agent-test 1m ago",
    })

    live.dispose()
    live.setActive("agent-test", true, ui.ui)
    await live.refresh("agent-test", ui.ui)

    expect(timers.live()).toBe(0)
    expect(ui.calls).toEqual([])
  })

  test("#given a footer refresh still reading when a run starts and ends #when it finishes after the restore began #then the restore still replaces the spinner", async () => {
    // #14825 follow-up: a refresh that started before the spinner finished after the restore had begun. It recorded
    // its fingerprint although its own line was dropped as stale, so the restore and later refreshes saw an unchanged
    // fingerprint, published nothing, and the spinner frame stayed on screen.
    const timers = fakeTimers()
    const { calls, ui: host } = recorder()
    // The production handle: spinner frames and refreshes publish through the same per-host bookkeeping.
    const ui = readUi({ ui: { ...host, notify: () => {} } })
    if (ui === undefined) throw new Error("readUi returned no handle")
    const fingerprints: Array<(value: string) => void> = []
    const live = createMemoryFooterLive({
      timers,
      fingerprint: () => new Promise<string>((resolve) => fingerprints.push(resolve)),
      refreshSegments: async () => "mem:agent just now",
    })

    // Request 1 starts reading; request 2 starts later, finishes first and publishes.
    const older = live.refresh("agent", ui)
    const newer = live.refresh("agent", ui)
    fingerprints[1]?.("head|clean")
    await newer
    // A reflection runs and ends: the restore (request 3) starts reading.
    live.setActive("agent", true, ui)
    live.setActive("agent", false, ui)
    // Request 1 finishes now; its line is stale and dropped.
    fingerprints[0]?.("head|clean")
    await older
    fingerprints[2]?.("head|clean")
    await live.settled()

    expect(calls.at(-1)).toEqual({ key: MEMORY_STATUS_KEY, text: "mem:agent just now" })
  })
})
