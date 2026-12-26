/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"

import { MAX_FAILED_REQUESTS, watch } from "../.github/scripts/instabox-start-watch.mjs"

// #17721: the watchdog asks GitHub every 30 seconds for up to three hours. One refused or broken answer used to end it,
// and then nothing ended a run whose macOS leg never starts.
const MINUTE = 60_000
const T0 = Date.parse("2026-12-24T07:00:00Z")
const leg = (started: boolean) => ({
  name: "macos-combined-1",
  status: started ? "in_progress" : "queued",
  created_at: new Date(T0).toISOString(),
  runner_name: started ? "hosted-1" : null,
  steps: started ? [{ name: "Set up job" }] : [],
  labels: ["macos-latest"],
})

/** Runs the watch on a virtual clock; request number n fails when the matching predicate says so. */
async function run(options: {
  readonly started: boolean
  readonly listFails?: (request: number) => boolean
  readonly cancelFails?: (request: number) => boolean
}) {
  let clock = T0
  let listed = 0
  let cancelRequests = 0
  let cancelled = 0
  const code = await watch({
    mode: "fail",
    expect: 1,
    labels: ["macos-latest"],
    self: "watcher",
    now: () => clock,
    sleep: async (ms: number) => {
      clock += ms
      if (clock - T0 > 24 * 60 * MINUTE) throw new Error("the watch did not decide within 24 virtual hours")
    },
    listJobs: async () => {
      listed += 1
      if (options.listFails?.(listed)) throw new Error("HTTP 403")
      return [leg(options.started)]
    },
    cancelRun: async () => {
      cancelRequests += 1
      if (options.cancelFails?.(cancelRequests)) throw new Error("socket closed")
      cancelled += 1
    },
    log: () => {},
    writeOutput: () => {},
  })
  return { code, cancelled, minutes: (clock - T0) / MINUTE }
}

describe("requests GitHub does not answer (#17721)", () => {
  test("#given failed requests with answers between them #then a leg that never starts is still cancelled at its deadline", async () => {
    const result = await run({ started: false, listFails: (request) => request % MAX_FAILED_REQUESTS !== 0 })
    expect({ code: result.code, cancelled: result.cancelled }).toEqual({ code: 1, cancelled: 1 })
    expect(result.minutes).toBeGreaterThan(60)
    expect(result.minutes).toBeLessThan(66)
  })

  test("#given a short outage and a leg that starts #then the run is not cancelled", async () => {
    const result = await run({ started: true, listFails: (request) => request < MAX_FAILED_REQUESTS })
    expect({ code: result.code, cancelled: result.cancelled }).toEqual({ code: 0, cancelled: 0 })
  })

  test("#given GitHub never answers #then the watch gives up and cancels the run", async () => {
    const result = await run({ started: false, listFails: () => true })
    expect({ code: result.code, cancelled: result.cancelled }).toEqual({ code: 1, cancelled: 1 })
    expect(result.minutes).toBeLessThan(10)
  })

  test("#given the cancel itself is refused at first #then it is sent again", async () => {
    const result = await run({ started: false, cancelFails: (request) => request < 3 })
    expect({ code: result.code, cancelled: result.cancelled }).toEqual({ code: 1, cancelled: 1 })
  })
})
