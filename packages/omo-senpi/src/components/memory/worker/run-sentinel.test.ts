import { afterEach, describe, expect, jest, mock, spyOn, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createLedgerDeadlineReader } from "./ledger-deadline-reader"
import { unlinkRunArtifact, writeRunJsonAtomic } from "./run-artifacts"
import { waitForRunCompletion, waitForRunSentinel } from "./run-sentinel"
import { remainingTestTime } from "../../../../../../test-support/test-deadline"

const roots: string[] = []
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))))

async function tempRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

/**
 * Starts fake timers and returns how many of them run-sentinel.ts still holds. `jest.getTimerCount()` counts the whole
 * process, so a timer started meanwhile by anything else failed these tests (#16906).
 */
function useFakeSentinelTimers(): () => number {
  jest.useFakeTimers()
  const live = new Set<unknown>()
  const { setTimeout, setInterval, clearTimeout, clearInterval } = globalThis
  const track = <T>(timer: T): T => {
    if (/[\\/]run-sentinel\.ts/.test(new Error().stack ?? "")) live.add(timer)
    return timer
  }
  spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) => {
    const timer = track(
      setTimeout(() => {
        live.delete(timer)
        run()
      }, ms),
    )
    return timer
  }) as typeof setTimeout)
  spyOn(globalThis, "setInterval").mockImplementation(((run: () => void, ms?: number) =>
    track(setInterval(run, ms))) as typeof setInterval)
  spyOn(globalThis, "clearTimeout").mockImplementation(((timer: Timer | undefined) => {
    live.delete(timer)
    clearTimeout(timer)
  }) as typeof clearTimeout)
  spyOn(globalThis, "clearInterval").mockImplementation(((timer: Timer | undefined) => {
    live.delete(timer)
    clearInterval(timer)
  }) as typeof clearInterval)
  return () => live.size
}

function useRealTimers(): void {
  mock.restore()
  jest.useRealTimers()
}

describe("run completion sentinel", () => {
  test("#given an armed outcome watcher #when its observer cancels #then it releases without a sentinel", async () => {
    const runDir = await tempRoot("run-sentinel-abort-")
    const controller = new AbortController()
    const pending = waitForRunSentinel(join(runDir, "outcome.json"), Date.now() + 60_000, Date.now, controller.signal)
    controller.abort()
    expect(await pending).toBe("timeout")
  })

  test("#given a missing watch directory #when the watcher cannot start #then the bounded fallback reaches timeout", async () => {
    // given
    const path = join(tmpdir(), "missing-run-sentinel", "outcome.json")

    // when
    const result = await waitForRunSentinel(path, 0, () => 0)

    // then
    expect(result).toBe("timeout")
  })

  test("#given a stale prior-attempt outcome #when the current attempt publishes #then only the matching attempt completes", async () => {
    // given
    const runDir = await tempRoot("run-completion-sentinel-")
    const outcomePath = join(runDir, "outcome.json")
    const launchPath = join(runDir, "launch.json")
    await writeRunJsonAtomic(outcomePath, { version: 1, runId: "run-1", attempt: 1 })

    // when
    const completion = waitForRunCompletion(
      outcomePath,
      launchPath,
      () => (JSON.parse(readFileSync(outcomePath, "utf8")) as { attempt?: number }).attempt === 2,
      Date.now() + remainingTestTime(),
      Date.now,
    )
    await writeRunJsonAtomic(outcomePath, { version: 1, runId: "run-1", attempt: 2 })

    // then
    expect(await completion).toBe("present")
  })

  test("#given a queued run and an unchanged ledger #when the wait idles for ten seconds #then one decode and a bounded backstop cover the wait", async () => {
    jest.useFakeTimers()
    try {
      // given
      const runDir = await tempRoot("run-sentinel-idle-")
      const outcomePath = join(runDir, "outcome.json")
      const launchPath = join(runDir, "launch.json")
      await writeRunJsonAtomic(join(runDir, "ledger.json"), { queued: true, deadlineAt: 100 })
      await writeFile(launchPath, "{}")
      let ledgerReads = 0
      let deadlineCalls = 0
      const reader = createLedgerDeadlineReader(runDir, 5_000, (path) => {
        ledgerReads += 1
        return readFileSync(path, "utf8")
      })
      const controller = new AbortController()

      // when
      const pending = waitForRunCompletion(
        outcomePath,
        launchPath,
        () => false,
        () => {
          deadlineCalls += 1
          return reader()
        },
        Date.now,
        controller.signal,
      )
      jest.advanceTimersByTime(10_000)
      controller.abort()

      // then
      expect(await pending).toBe("timeout")
      expect(ledgerReads).toBe(1)
      expect(deadlineCalls).toBeLessThanOrEqual(11)
    } finally {
      jest.useRealTimers()
    }
  })

  test("#given a queued run admitted mid-wait #when the admitted deadline arrives #then the wait times out at that deadline", async () => {
    const sentinelTimers = useFakeSentinelTimers()
    try {
      // given
      const runDir = await tempRoot("run-sentinel-admitted-")
      const controller = new AbortController()
      let clock = 10_000
      let deadline: number | undefined
      let settled: string | undefined
      const pending = waitForRunCompletion(
        join(runDir, "outcome.json"),
        join(runDir, "launch.json"),
        () => false,
        () => deadline,
        () => clock,
        controller.signal,
      ).then((result) => {
        settled = result
        return result
      })

      // when
      jest.advanceTimersByTime(5_000)
      expect(settled).toBeUndefined()
      deadline = 60_000
      clock = 20_000
      jest.advanceTimersByTime(1_000)
      expect(settled).toBeUndefined()
      jest.advanceTimersByTime(39_999)
      expect(settled).toBeUndefined()
      clock = 60_000
      jest.advanceTimersByTime(1)

      // then
      expect(await pending).toBe("timeout")
      expect(sentinelTimers()).toBe(0)
    } finally {
      useRealTimers()
    }
  })

  test("#given a queued wait with an armed deadline #when it is cancelled #then no timer or callback survives settlement", async () => {
    const sentinelTimers = useFakeSentinelTimers()
    try {
      // given
      const runDir = await tempRoot("run-sentinel-cancel-")
      const controller = new AbortController()
      const deadline = Date.now() + 60_000
      let deadlineCalls = 0
      const pending = waitForRunCompletion(
        join(runDir, "outcome.json"),
        join(runDir, "launch.json"),
        () => false,
        () => {
          deadlineCalls += 1
          return deadline
        },
        Date.now,
        controller.signal,
      )
      jest.advanceTimersByTime(1_000)
      expect(sentinelTimers()).toBeGreaterThan(0)

      // when
      controller.abort()

      // then
      expect(await pending).toBe("timeout")
      const callsAtSettlement = deadlineCalls
      expect(sentinelTimers()).toBe(0)
      jest.advanceTimersByTime(60_000)
      expect(deadlineCalls).toBe(callsAtSettlement)
    } finally {
      useRealTimers()
    }
  })

  test("#given a fixed deadline #when it expires #then the wait times out once and releases its timers", async () => {
    const sentinelTimers = useFakeSentinelTimers()
    try {
      // given
      const runDir = await tempRoot("run-sentinel-deadline-")
      let clock = 0
      let settled: string | undefined
      const pending = waitForRunSentinel(join(runDir, "outcome.json"), 10_000, () => clock).then((result) => {
        settled = result
        return result
      })
      jest.advanceTimersByTime(9_999)
      await Promise.resolve()
      expect(settled).toBeUndefined()

      // when
      clock = 10_000
      jest.advanceTimersByTime(1)

      // then
      expect(await pending).toBe("timeout")
      expect(sentinelTimers()).toBe(0)
    } finally {
      useRealTimers()
    }
  })

  test("#given a queued wait #when the matching outcome publishes and launch cleanup lands #then the wait completes on the publication", async () => {
    // given
    const runDir = await tempRoot("run-sentinel-publish-")
    const outcomePath = join(runDir, "outcome.json")
    const launchPath = join(runDir, "launch.json")
    await writeFile(launchPath, "{}")
    const controller = new AbortController()

    // when
    const completion = waitForRunCompletion(
      outcomePath,
      launchPath,
      () => existsSync(outcomePath),
      () => undefined,
      Date.now,
      controller.signal,
    )
    await writeRunJsonAtomic(outcomePath, { version: 1, runId: "run-1", attempt: 1 })
    await unlinkRunArtifact(launchPath)

    // then
    expect(await completion).toBe("present")
  })

  test("#given the watch directory is absent at start #when the outcome publishes before the backstop #then the bounded backstop completes the wait", async () => {
    const sentinelTimers = useFakeSentinelTimers()
    try {
      // given
      const root = await tempRoot("run-sentinel-missing-dir-")
      const runDir = join(root, "run")
      const outcomePath = join(runDir, "outcome.json")
      const launchPath = join(runDir, "launch.json")
      const controller = new AbortController()
      let settled: string | undefined
      const pending = waitForRunCompletion(
        outcomePath,
        launchPath,
        () => existsSync(outcomePath),
        () => undefined,
        Date.now,
        controller.signal,
      ).then((result) => {
        settled = result
        return result
      })
      jest.advanceTimersByTime(500)
      expect(settled).toBeUndefined()

      // when
      await mkdir(runDir, { recursive: true })
      await writeRunJsonAtomic(outcomePath, { version: 1, runId: "run-1", attempt: 1 })
      jest.advanceTimersByTime(1_000)

      // then
      expect(await pending).toBe("present")
      expect(sentinelTimers()).toBe(0)
    } finally {
      useRealTimers()
    }
  })
})
