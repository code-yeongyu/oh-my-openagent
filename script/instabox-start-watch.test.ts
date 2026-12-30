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
  releasePool,
  parseArgs,
  watch,
  github,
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
async function runWatch(
  mode: "fail" | "fallback",
  expectCount: number,
  timeline: (nowMs: number) => Job[],
  labels?: string[],
) {
  let clock = T0
  const lines: string[] = []
  const outputs: string[] = []
  const summaries: string[] = []
  let cancelled = 0
  const code = await watch({
    mode,
    expect: expectCount,
    ...(labels === undefined ? {} : { labels }),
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
    writeSummary: (markdown: string) => summaries.push(markdown),
  })
  return { code, lines, outputs, summaries, cancelled, elapsedMinutes: (clock - T0) / MINUTE }
}

describe("github retry (#17318)", () => {
  test("retries transient 5xx responses before returning JSON", async () => {
    let attempts = 0
    const sleeps: number[] = []
    const result = await github(
      "/repos/example/jobs",
      {},
      {
        fetchImpl: (async () => {
          attempts += 1
          if (attempts < 3) return new Response("temporary", { status: 502 })
          return new Response(JSON.stringify({ jobs: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        }) as unknown as typeof fetch,
        sleep: async (ms) => sleeps.push(ms),
      },
    )
    expect(result).toEqual({ jobs: [] })
    expect(attempts).toBe(3)
    expect(sleeps).toEqual([250, 500])
  })

  test("does not retry non-transient errors", async () => {
    let attempts = 0
    await expect(
      github(
        "/repos/example/jobs",
        {},
        {
          fetchImpl: (async () => {
            attempts += 1
            return new Response("forbidden", { status: 403 })
          }) as unknown as typeof fetch,
          sleep: async () => {},
        },
      ),
    ).rejects.toThrow("HTTP 403")
    expect(attempts).toBe(1)
  })

  test("fails after exhausting all transient retries", async () => {
    let attempts = 0
    await expect(
      github(
        "/repos/example/jobs",
        {},
        {
          fetchImpl: (async () => {
            attempts += 1
            return new Response("upstream unavailable", { status: 503 })
          }) as unknown as typeof fetch,
          sleep: async () => {},
        },
      ),
    ).rejects.toThrow("HTTP 503")
    expect(attempts).toBe(3)
  })

  test("does not retry transport exceptions", async () => {
    let attempts = 0
    await expect(
      github(
        "/repos/example/jobs",
        {},
        {
          fetchImpl: (async () => {
            attempts += 1
            throw new Error("socket closed")
          }) as unknown as typeof fetch,
          sleep: async () => {},
        },
      ),
    ).rejects.toThrow("socket closed")
    expect(attempts).toBe(1)
  })
})

describe("judgeStarts (#16569)", () => {
  const timeout = INSTABOX_START_TIMEOUT_MINUTES * MINUTE

  test("#given a job queued one second past the deadline #then it is expired; one second before, it is not", () => {
    const jobs = [queued("build (darwin-arm64)", T0)]
    expect(judgeStarts(jobs, T0 + timeout + 1000, { expect: 1, self: "" }).expired).toEqual([
      { name: "build (darwin-arm64)", label: INSTABOX_MACOS_LABEL },
    ])
    expect(judgeStarts(jobs, T0 + timeout - 1000, { expect: 1, self: "" }).expired).toEqual([])
  })

  test("#given a job that got a runner and a step #then it is started and never expired", () => {
    const verdict = judgeStarts([running("keychain-helper", T0)], T0 + 5 * timeout, { expect: 1, self: "" })
    expect(verdict).toEqual({ expired: [], started: 1, done: true })
  })

  test("#given a job with a runner name but no step yet #then it has not started", () => {
    const job = { ...queued("keychain-helper", T0), status: "in_progress", runner_name: "runner-x" }
    expect(hasStarted(job)).toBe(false)
    expect(hasStarted({ ...job, steps: [{ name: "Set up job" }] })).toBe(true)
    expect(judgeStarts([job], T0 + timeout + 1000, { expect: 1, self: "" }).expired).toEqual([
      { name: "keychain-helper", label: INSTABOX_MACOS_LABEL },
    ])
  })

  test("#then the watcher's own job and non-instabox jobs are never watched", () => {
    const self = { ...queued("watch", T0, "instabox-small"), runner_name: "watcher-runner" }
    const linux = queued("build (linux-x64)", T0, "instabox-large")
    expect(judgeStarts([self, linux], T0 + 2 * timeout, { expect: 1, self: "watcher-runner" }).expired).toEqual([])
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

// #16806: ci.yml's watchdog also watches hosted macOS legs. A hosted leg waits for the account's shared macOS runners,
// so its start deadline is longer than InstaBox's; the instabox-macos deadline and the default label do not change.
describe("caller-named labels (#16806)", () => {
  const HOSTED = ["macos-latest", "macos-15"]
  const HOSTED_DEADLINE_MINUTES = 60

  test("#given a macos-latest leg still queued past the hosted deadline #then the run is cancelled and the log and summary name the leg and its label", async () => {
    const result = await runWatch(
      "fail",
      4,
      () => [
        running("macos-combined-1", T0, "macos-latest"),
        queued("macos-combined-2", T0, "macos-latest"),
        queued("macos-combined-3", T0, "macos-latest"),
        running("native-binary-parity (darwin-arm64)", T0, "macos-15"),
      ],
      HOSTED,
    )

    expect({ code: result.code, cancelled: result.cancelled }).toEqual({ code: 1, cancelled: 1 })
    expect(result.lines).toContain(
      `::error::macOS runner macos-latest did not start within ${HOSTED_DEADLINE_MINUTES} minutes: macos-combined-2, macos-combined-3`,
    )
    expect(result.elapsedMinutes).toBeGreaterThan(HOSTED_DEADLINE_MINUTES)
    expect(result.elapsedMinutes).toBeLessThan(HOSTED_DEADLINE_MINUTES + 1)
    const summaryLines = result.summaries.join("\n").split("\n")
    for (const name of ["macos-combined-2", "macos-combined-3"])
      expect(
        summaryLines.some((line) => line.includes(name) && line.includes("macos-latest")),
        name,
      ).toBe(true)
    expect(summaryLines.some((line) => line.includes("macos-combined-1"))).toBe(false)
  })

  test("#given a macos-latest leg that gets a runner inside the hosted deadline #then nothing is cancelled", async () => {
    const startsAt = T0 + (HOSTED_DEADLINE_MINUTES - 5) * MINUTE
    const result = await runWatch(
      "fail",
      1,
      (now) => [
        now < startsAt
          ? queued("macos-combined-1", T0, "macos-latest")
          : running("macos-combined-1", T0, "macos-latest"),
      ],
      HOSTED,
    )
    expect({ code: result.code, cancelled: result.cancelled }).toEqual({ code: 0, cancelled: 0 })
    expect(result.elapsedMinutes).toBeGreaterThanOrEqual(HOSTED_DEADLINE_MINUTES - 5)
  })

  test("#given an instabox-macos leg among hosted labels #then it still expires at the InstaBox deadline", async () => {
    const result = await runWatch(
      "fail",
      2,
      () => [queued("macos-combined-1", T0), queued("native-binary-parity (darwin-arm64)", T0, "macos-15")],
      [INSTABOX_MACOS_LABEL, "macos-15"],
    )
    expect({ code: result.code, cancelled: result.cancelled }).toEqual({ code: 1, cancelled: 1 })
    expect(result.lines).toContain(
      `::error::InstaBox macOS did not start within ${INSTABOX_START_TIMEOUT_MINUTES} minutes: macos-combined-1`,
    )
    expect(result.elapsedMinutes).toBeLessThan(INSTABOX_START_TIMEOUT_MINUTES + 1)
  })

  test("#given no --labels #then only instabox-macos is watched, as publish-platform.yml relies on", async () => {
    expect(parseArgs(["--on-expire=fail", "--expect=3"]).labels).toEqual([INSTABOX_MACOS_LABEL])
    expect(parseArgs(["--on-expire=fail", "--expect=4", "--labels=macos-latest,macos-15"]).labels).toEqual(HOSTED)
    const hostedOnly = [queued("macos-combined-1", T0, "macos-latest")]
    expect(judgeStarts(hostedOnly, T0 + 24 * 60 * MINUTE, { expect: 1, self: "" }).expired).toEqual([])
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

  test("#then a watcher on the selected Linux runner fails the release when a darwin leg does not start", () => {
    expect(watcher?.["runs-on"]).toBe(`\${{ needs.release-pool.outputs.small }}`)
    expect(watcher?.needs).toEqual(["release-pool"])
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

describe("release Linux pool", () => {
  async function choose(start: number, selector = T0, inherited = "") {
    let clock = selector
    let reads = 0
    const outputs: string[] = []
    const summaries: string[] = []
    await releasePool({
      inherited,
      now: () => clock,
      sleep: async (ms: number) => {
        clock += ms
      },
      listJobs: async () => {
        reads++
        if (Number.isNaN(start)) throw new Error("jobs unavailable")
        const probe = queued("release-probe", T0, "instabox-small")
        if (clock < start) return [{ ...probe, started_at: at(T0) }]
        return [{ ...probe, runner_name: "probe", steps: [{ started_at: at(start) }] }]
      },
      writeOutput: (line: string) => outputs.push(line),
      writeSummary: (line: string) => summaries.push(line),
    })
    expect(summaries).toHaveLength(1)
    expect(summaries[0]).toContain(outputs[0].slice(5))
    return { reads, outputs, clock }
  }

  test("#when no runner arrives #then the selector emits one hosted route at three minutes", async () => {
    const result = await choose(Infinity)
    expect(result.clock).toBe(T0 + 3 * MINUTE)
    expect(result.outputs).toEqual(["pool=hosted", "small=ubuntu-24.04", "large=ubuntu-24.04"])
  })

  test("#when both pools answer late #then the first step time determines admission", async () => {
    for (const offset of [-1, 0, 1]) {
      const result = await choose(T0 + 3 * MINUTE + offset, T0 + 20 * MINUTE)
      expect(result.reads).toBe(1)
      expect(result.outputs[0]).toBe(offset > 0 ? "pool=hosted" : "pool=instabox")
    }
  })

  test("#when the reusable workflow inherits a pool #then it makes no second decision", async () => {
    const result = await choose(Infinity, T0, "instabox")
    expect(result.reads).toBe(0)
    expect(result.outputs).toEqual(["pool=instabox", "small=instabox-small", "large=instabox-large"])
    expect((await choose(T0, T0, "hosted")).outputs[0]).toBe("pool=hosted")
    await expect(choose(T0, T0, "untrusted")).rejects.toThrow("Invalid release pool")
  })

  test("#when the jobs API fails #then no release job is left waiting on it", async () => {
    expect((await choose(NaN)).outputs[0]).toBe("pool=hosted")
  })
})
