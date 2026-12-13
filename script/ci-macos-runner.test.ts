/// <reference types="bun-types" />

// Cost contract for dev's platform run on InstaBox macOS (#16412): above $3,000 of InstaBox macOS spend this month, or
// past the daily Mac-hour cap, the run falls back to GitHub-hosted macOS; spend that cannot be read also falls back.
// The ledger and the clock are injected, so every case is decided without a real API call or the real date.

import { describe, expect, test } from "bun:test"
import {
  DAILY_MAC_HOURS_LIMIT,
  decideMacosRunner,
  HOSTED_MACOS,
  INSTABOX_MACOS,
  MONTHLY_LIMIT_USD,
  readLedger,
  USD_PER_MINUTE,
} from "./ci-macos-runner.mjs"

const now = new Date("2026-12-20T12:00:00Z")
const day = (date: string, minutes: number) => ({ day: date, minutes })
const minutesFor = (usd: number) => Math.ceil(usd / USD_PER_MINUTE)

describe("#given the two InstaBox macOS limits", () => {
  test("#then they are $3,000 a month and the daily cap is one named constant of 24 Mac-hours", () => {
    expect(MONTHLY_LIMIT_USD).toBe(3000)
    expect(DAILY_MAC_HOURS_LIMIT).toBe(24)
    expect(USD_PER_MINUTE).toBe(0.04)
  })

  test("#when this month and today are under both #then the run goes to instabox-macos", () => {
    const ledger = [day("2026-12-19", 600), day("2026-12-20", 60)]
    expect(decideMacosRunner({ ledger, now }).runner).toBe(INSTABOX_MACOS)
  })

  test("#when this month's spend reached $3,000 on earlier days #then it falls back to hosted macOS", () => {
    const ledger = [day("2026-12-03", minutesFor(MONTHLY_LIMIT_USD)), day("2026-12-20", 1)]
    const decision = decideMacosRunner({ ledger, now })
    expect(decision.runner).toBe(HOSTED_MACOS)
    expect(decision.monthUSD).toBeGreaterThanOrEqual(MONTHLY_LIMIT_USD)
  })

  test("#when last month's spend is high but this month's is not #then it stays on instabox-macos", () => {
    const ledger = [day("2026-11-30", minutesFor(MONTHLY_LIMIT_USD) * 2), day("2026-12-20", 10)]
    expect(decideMacosRunner({ ledger, now }).runner).toBe(INSTABOX_MACOS)
  })

  test("#when today's use reached the daily Mac-hour cap #then it falls back to hosted macOS", () => {
    const ledger = [day("2026-12-20", DAILY_MAC_HOURS_LIMIT * 60)]
    const decision = decideMacosRunner({ ledger, now })
    expect(decision.runner).toBe(HOSTED_MACOS)
    expect(decision.dayHours).toBe(DAILY_MAC_HOURS_LIMIT)
  })

  test("#when yesterday reached the daily cap #then today starts fresh on instabox-macos", () => {
    const ledger = [day("2026-12-19", DAILY_MAC_HOURS_LIMIT * 60 * 2)]
    expect(decideMacosRunner({ ledger, now }).runner).toBe(INSTABOX_MACOS)
  })

  test("#when the LEAD changes the daily cap #then the same ledger is judged by the new cap", () => {
    const ledger = [day("2026-12-20", 5 * 60)]
    expect(decideMacosRunner({ ledger, now, limits: { dailyMacHours: 4 } }).runner).toBe(HOSTED_MACOS)
    expect(decideMacosRunner({ ledger, now, limits: { dailyMacHours: 6 } }).runner).toBe(INSTABOX_MACOS)
  })

  test("#when the spend could not be read #then it falls back to hosted macOS", () => {
    expect(decideMacosRunner({ ledger: undefined, now }).runner).toBe(HOSTED_MACOS)
  })
})

describe("#given GitHub's job history of CI platform runs", () => {
  const job = (labels: string[], startedAt: string, completedAt: string | null) => ({
    labels,
    started_at: startedAt,
    completed_at: completedAt,
  })
  const runsPage = (runs: { id: number; status: string }[]) => ({ workflow_runs: runs })
  const jobsOf: Record<number, ReturnType<typeof job>[]> = {
    1: [
      job([INSTABOX_MACOS], "2026-12-20T10:00:00Z", "2026-12-20T10:30:10Z"),
      job(["ubuntu-26.04"], "2026-12-20T10:00:00Z", "2026-12-20T11:00:00Z"),
      job([HOSTED_MACOS], "2026-12-20T10:00:00Z", "2026-12-20T11:00:00Z"),
    ],
    2: [job([INSTABOX_MACOS], "2026-12-20T11:30:00Z", null)],
  }
  const calls: string[] = []
  const request = async (path: string) => {
    calls.push(path)
    if (path.includes("/workflows/ci-platform.yml/runs"))
      return runsPage([
        { id: 1, status: "completed" },
        { id: 2, status: "in_progress" },
      ])
    const id = Number(/runs\/(\d+)\/jobs/.exec(path)?.[1])
    return { jobs: jobsOf[id] ?? [] }
  }

  test("#when the ledger is read #then only instabox-macos jobs count, whole minutes each, a running job up to now", async () => {
    calls.length = 0
    const { ledger, runsRead } = await readLedger({ request, repository: "o/r", now, known: {} })
    expect(ledger).toEqual([day("2026-12-20", 31), day("2026-12-20", 30)])
    expect(Object.keys(runsRead)).toEqual(["1"])
    expect(calls[0]).toContain("created=%3E%3D2026-12-01")
  })

  test("#when a completed run was read before #then its jobs are not read again", async () => {
    calls.length = 0
    await readLedger({ request, repository: "o/r", now, known: { 1: [day("2026-12-20", 31)] } })
    expect(calls.filter((path) => path.includes("/runs/1/jobs"))).toEqual([])
    expect(calls.filter((path) => path.includes("/runs/2/jobs")).length).toBe(1)
  })
})
