/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { load } from "js-yaml"
import { z } from "zod"

import {
  hasStarted,
  INSTABOX_MACOS_LABEL,
  INSTABOX_START_TIMEOUT_MINUTES,
  judgeStarts,
  watch,
} from "../.github/scripts/instabox-start-watch.mjs"

// #16569 / #16412: an instabox-macos job that has not started within the deadline fails the release loudly (or, on dev,
// falls back to hosted) instead of hanging the run. The loop runs on a virtual clock against a fake jobs API.

const MINUTE = 60_000
const T0 = Date.parse("2026-12-13T08:00:00Z")
const at = (ms: number) => new Date(ms).toISOString()

type Job = {
  name: string
  status: string
  created_at: string
  runner_name: string | null
  steps: unknown[]
  labels: string[]
}
const queued = (name: string, since: number, label: string = INSTABOX_MACOS_LABEL): Job => ({
  name,
  status: "queued",
  created_at: at(since),
  runner_name: null,
  steps: [],
  labels: [label],
})
const running = (name: string, since: number, label: string = INSTABOX_MACOS_LABEL): Job => ({
  name,
  status: "in_progress",
  created_at: at(since),
  runner_name: `runner-${name}`,
  steps: [{ name: "Set up job" }],
  labels: [label],
})
const finished = (job: Job): Job => ({ ...job, status: "completed" })

/** Drives watch() on a virtual clock: `timeline(nowMs)` answers the jobs API; sleep only advances the clock. */
async function runWatch(mode: "fail" | "fallback", expectCount: number, timeline: (nowMs: number) => Job[]) {
  let clock = T0
  const lines: string[] = []
  const outputs: string[] = []
  let cancelled = 0
  const code = await watch({
    mode,
    expect: expectCount,
    self: "watcher-runner",
    now: () => clock,
    sleep: async (ms: number) => {
      clock += ms
      if (clock - T0 > 24 * 60 * MINUTE) throw new Error("the watcher did not decide within 24 virtual hours")
    },
    listJobs: async () => timeline(clock),
    cancelRun: async () => {
      cancelled += 1
    },
    log: (line: string) => lines.push(line),
    writeOutput: (line: string) => outputs.push(line),
  })
  return { code, lines, outputs, cancelled, elapsedMinutes: (clock - T0) / MINUTE }
}

describe("judgeStarts (#16569)", () => {
  const timeout = INSTABOX_START_TIMEOUT_MINUTES * MINUTE

  test("#given a job queued one second past the deadline #then it is expired; one second before, it is not", () => {
    const jobs = [queued("build (darwin-arm64)", T0)]
    expect(judgeStarts(jobs, T0 + timeout + 1000, timeout, { expect: 1, self: "" }).expired).toEqual([
      "build (darwin-arm64)",
    ])
    expect(judgeStarts(jobs, T0 + timeout - 1000, timeout, { expect: 1, self: "" }).expired).toEqual([])
  })

  test("#given a job that got a runner and a step #then it is started and never expired", () => {
    const verdict = judgeStarts([running("keychain-helper", T0)], T0 + 5 * timeout, timeout, { expect: 1, self: "" })
    expect(verdict).toEqual({ expired: [], started: 1, done: true })
  })

  test("#given a job with a runner name but no step yet #then it has not started", () => {
    const job = { ...queued("keychain-helper", T0), status: "in_progress", runner_name: "runner-x" }
    expect(hasStarted(job)).toBe(false)
    expect(hasStarted({ ...job, steps: [{ name: "Set up job" }] })).toBe(true)
    expect(judgeStarts([job], T0 + timeout + 1000, timeout, { expect: 1, self: "" }).expired).toEqual([
      "keychain-helper",
    ])
  })

  test("#then the watcher's own job and non-instabox jobs are never watched", () => {
    const self = { ...queued("watch", T0, "instabox-small"), runner_name: "watcher-runner" }
    const linux = queued("build (linux-x64)", T0, "instabox-large")
    expect(
      judgeStarts([self, linux], T0 + 2 * timeout, timeout, { expect: 1, self: "watcher-runner" }).expired,
    ).toEqual([])
  })
})

describe("watch (#16569)", () => {
  test("#given the darwin build legs are queued only after desktop-engine finishes #then the watcher keeps going and fails when they do not start", async () => {
    const engine = running("desktop-engine (darwin-arm64)", T0)
    const linux = running("build (linux-x64)", T0, "instabox-large")
    const legsQueuedAt = T0 + 30 * MINUTE
    const timeline = (now: number): Job[] =>
      now < legsQueuedAt
        ? [engine, running("keychain-helper", T0), linux]
        : [
            finished(engine),
            finished(running("keychain-helper", T0)),
            linux,
            queued("build (darwin-arm64)", legsQueuedAt),
            queued("build (darwin-x64)", legsQueuedAt),
          ]

    const result = await runWatch("fail", 5, timeline)

    expect(result.code).toBe(1)
    expect(result.cancelled).toBe(1)
    expect(result.lines).toContain(
      "::error::InstaBox macOS did not start within 10 minutes: build (darwin-arm64), build (darwin-x64)",
    )
    expect(result.elapsedMinutes).toBeGreaterThan(30 + INSTABOX_START_TIMEOUT_MINUTES)
  })

  test("#given every expected job starts in time #then it exits 0 and cancels nothing", async () => {
    const result = await runWatch("fail", 2, (now) =>
      now < T0 + 3 * MINUTE ? [queued("a", T0), queued("b", T0)] : [running("a", T0), running("b", T0)],
    )
    expect({ code: result.code, cancelled: result.cancelled }).toEqual({ code: 0, cancelled: 0 })
  })

  test("#given an upstream failure leaves every other job completed #then it stops without waiting for legs that will never queue", async () => {
    const result = await runWatch("fail", 6, () => [finished(running("desktop-engine (darwin-arm64)", T0))])
    expect({ code: result.code, cancelled: result.cancelled }).toEqual({ code: 0, cancelled: 0 })
  })

  test("#given the fallback mode and a job that never starts #then it reports the job in the output and cancels nothing", async () => {
    const result = await runWatch("fallback", 1, () => [queued("macos-combined-1", T0)])
    expect(result.code).toBe(0)
    expect(result.cancelled).toBe(0)
    expect(result.outputs).toEqual(["expired=macos-combined-1"])
  })
})

describe("publish-platform.yml wiring (#16569)", () => {
  const Job = z.object({
    if: z.string().optional(),
    needs: z.unknown().optional(),
    "runs-on": z.string().optional(),
    permissions: z.record(z.string(), z.string()).optional(),
    steps: z.array(z.object({ run: z.string().optional() }).passthrough()).default([]),
  })
  const text = readFileSync(new URL("../.github/workflows/publish-platform.yml", import.meta.url), "utf8")
  const jobs = z.object({ jobs: z.record(z.string(), Job.passthrough()) }).parse(load(text)).jobs
  const watcher = jobs["instabox-start-watch"]

  test("#then a watcher on the dedicated Linux runner fails the release when a darwin leg does not start", () => {
    expect(watcher?.["runs-on"]).toBe("instabox-small")
    expect(watcher?.needs).toBeUndefined()
    expect(watcher?.if ?? "").toContain("inputs.operator_darwin_artifacts == ''")
    expect(watcher?.permissions).toEqual({ contents: "read", actions: "write" })
    const run = (watcher?.steps ?? []).map((step) => step.run ?? "").join("\n")
    expect(run).toContain("node .github/scripts/instabox-start-watch.mjs --on-expire=fail")
    expect(JSON.stringify(watcher)).not.toContain("secrets.")
  })

  test("#then it expects exactly the instabox-macos jobs this workflow starts", () => {
    // The darwin chain's macOS jobs have no matrix: each is one instabox-macos job, started one after another.
    const macosJobs = Object.entries(jobs).filter(([, job]) => job["runs-on"] === "instabox-macos")
    expect(macosJobs.map(([name]) => name).sort()).toEqual(["darwin-helpers", "darwin-smoke", "desktop-engine-darwin"])
    expect(JSON.stringify(jobs)).not.toMatch(/"runner":"instabox-macos"/)
    const run = (watcher?.steps ?? []).map((step) => step.run ?? "").join("\n")
    expect(run).toContain(`--expect=${macosJobs.length}`)
  })
})
