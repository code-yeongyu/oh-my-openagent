/// <reference types="bun-types" />

// Cost contract for InstaBox macOS under OMO_MACOS_RUNNER (#16412; from #16672 and #16742): at $3,000 of InstaBox macOS
// spend this month, or at the daily Mac-hour cap, ci.yml's macOS legs fall back to GitHub-hosted macOS; spend that
// cannot be read, or not to the end, also falls back. The ledger and the clock are injected, so every case is decided
// without a real API call or the real date.

import { describe, expect, test } from "bun:test"
import {
  cachedLedger,
  DAILY_MAC_HOURS_LIMIT,
  decideWithinCap,
  INSTABOX_MACOS,
  MONTHLY_LIMIT_USD,
  readLedger,
  USD_PER_MINUTE,
} from "./ci-macos-runner.mjs"

const now = new Date("2026-12-20T12:00:00Z")
const day = (date: string, minutes: number) => ({ day: date, minutes })
const minutesFor = (usd: number) => Math.ceil(usd / USD_PER_MINUTE)

describe("#given the two InstaBox macOS limits", () => {
  test("#then they are $3,000 a month at $0.04 a minute and 24 Mac-hours a UTC day", () => {
    expect(MONTHLY_LIMIT_USD).toBe(3000)
    expect(DAILY_MAC_HOURS_LIMIT).toBe(24)
    expect(USD_PER_MINUTE).toBe(0.04)
  })

  test("#when this month and today are under both #then instabox-macos stays", () => {
    const ledger = [day("2026-12-19", 600), day("2026-12-20", 60)]
    expect(decideWithinCap({ ledger, now }).withinCap).toBe(true)
  })

  test("#when this month's spend reached $3,000 on earlier days #then it falls back to hosted macOS", () => {
    const ledger = [day("2026-12-03", minutesFor(MONTHLY_LIMIT_USD)), day("2026-12-20", 1)]
    const decision = decideWithinCap({ ledger, now })
    expect(decision.withinCap).toBe(false)
    expect(decision.monthUSD).toBeGreaterThanOrEqual(MONTHLY_LIMIT_USD)
  })

  test("#when last month's spend is high but this month's is not #then instabox-macos stays", () => {
    const ledger = [day("2026-11-30", minutesFor(MONTHLY_LIMIT_USD) * 2), day("2026-12-20", 10)]
    expect(decideWithinCap({ ledger, now }).withinCap).toBe(true)
  })

  test("#when today's use reached the daily Mac-hour cap #then it falls back to hosted macOS", () => {
    const decision = decideWithinCap({ ledger: [day("2026-12-20", DAILY_MAC_HOURS_LIMIT * 60)], now })
    expect(decision.withinCap).toBe(false)
    expect(decision.dayHours).toBe(DAILY_MAC_HOURS_LIMIT)
  })

  test("#when yesterday reached the daily cap #then today starts fresh", () => {
    const ledger = [day("2026-12-19", DAILY_MAC_HOURS_LIMIT * 60 * 2)]
    expect(decideWithinCap({ ledger, now }).withinCap).toBe(true)
  })

  test("#when the daily cap changes #then the same ledger is judged by the new cap", () => {
    const ledger = [day("2026-12-20", 5 * 60)]
    expect(decideWithinCap({ ledger, now, limits: { dailyMacHours: 4 } }).withinCap).toBe(false)
    expect(decideWithinCap({ ledger, now, limits: { dailyMacHours: 6 } }).withinCap).toBe(true)
  })

  test("#when the spend could not be read #then it falls back to hosted macOS", () => {
    expect(decideWithinCap({ ledger: undefined, now }).withinCap).toBe(false)
  })
})

describe("#given GitHub's job history of ci.yml and CI platform runs", () => {
  const job = (labels: string[], startedAt: string, completedAt: string | null, runner = "instabox-1") => ({
    labels,
    started_at: startedAt,
    completed_at: completedAt,
    runner_name: runner,
    steps: runner === "" ? [] : [{ number: 1 }],
  })
  const run = (id: number, status: string, repository = "o/r") => ({
    id,
    status,
    head_repository: { full_name: repository },
  })
  const jobsOf: Record<number, ReturnType<typeof job>[]> = {
    1: [
      job([INSTABOX_MACOS], "2026-12-20T10:00:00Z", "2026-12-20T10:30:10Z"),
      job(["ubuntu-26.04"], "2026-12-20T10:00:00Z", "2026-12-20T11:00:00Z"),
      job(["macos-latest"], "2026-12-20T10:00:00Z", "2026-12-20T11:00:00Z"),
      // Cancelled before a VM took it: GitHub reports the queue time as started_at. It cost nothing.
      job([INSTABOX_MACOS], "2026-12-20T10:00:00Z", "2026-12-20T10:19:00Z", ""),
    ],
    2: [job([INSTABOX_MACOS], "2026-12-20T11:30:00Z", null)],
    3: [job([INSTABOX_MACOS], "2026-12-20T09:00:00Z", "2026-12-20T09:10:00Z")],
  }
  const calls: string[] = []
  const request = async (path: string) => {
    calls.push(path)
    if (path.includes("/workflows/ci-platform.yml/runs"))
      return { workflow_runs: [run(1, "completed"), run(2, "in_progress")] }
    // A pull request's or push's own ci.yml run, and a fork pull request's run, which never reaches a dedicated runner.
    if (path.includes("/workflows/ci.yml/runs"))
      return { workflow_runs: [run(3, "completed"), run(4, "completed", "fork/r")] }
    const id = Number(/runs\/(\d+)\/jobs/.exec(path)?.[1])
    return { jobs: jobsOf[id] ?? [] }
  }

  test("#when the ledger is read #then only started instabox-macos jobs count, whole minutes each, a running job up to now", async () => {
    calls.length = 0
    const { ledger, runsRead, complete } = await readLedger({ request, repository: "o/r", now, known: {} })
    expect(ledger).toEqual([day("2026-12-20", 10), day("2026-12-20", 31), day("2026-12-20", 30)])
    expect(Object.keys(runsRead).sort()).toEqual(["1", "3"])
    expect(complete).toBe(true)
    expect(
      calls.filter((path) => path.includes("/runs?")).every((path) => path.includes("created=%3E%3D2026-12-01")),
    ).toBe(true)
    expect(calls.filter((path) => path.includes("/runs/4/jobs"))).toEqual([])
  })

  test("#when more runs are unread than the read budget #then the ledger is marked incomplete and read on", async () => {
    const read = await readLedger({ request, repository: "o/r", now, known: {}, maxJobReads: 1 })
    expect(read.complete).toBe(false)
    expect(Object.keys(read.runsRead)).toEqual(["3"])
  })

  test("#when a completed run was read before #then its jobs are not read again, and a running one is", async () => {
    calls.length = 0
    await readLedger({ request, repository: "o/r", now, known: { 1: [day("2026-12-20", 31)] } })
    expect(calls.filter((path) => path.includes("/runs/1/jobs"))).toEqual([])
    expect(calls.filter((path) => path.includes("/runs/2/jobs")).length).toBe(1)
  })

  test("#when a run reads dev's cached ledger #then only a cache read to the end decides", () => {
    const runs = { 1: [day("2026-12-20", 31)], 3: [day("2026-12-20", 10)] }
    expect(cachedLedger({ complete: true, runs })).toEqual([day("2026-12-20", 31), day("2026-12-20", 10)])
    expect(cachedLedger({ complete: false, runs })).toBeUndefined()
    expect(cachedLedger(undefined)).toBeUndefined()
    expect(cachedLedger({ complete: true })).toBeUndefined()
  })
})
