import { describe, expect, test } from "bun:test"
import { summarizeRunnerUsage } from "./ci-runner-usage.mjs"

const baseline = {
  id: 101,
  run_id: 12,
  run_attempt: 2,
  head_sha: "abc",
  name: "Windows tests",
  labels: ["windows-latest"],
  status: "completed",
  conclusion: "failure",
  runner_id: 456,
  created_at: "2026-11-30T11:00:00Z",
  started_at: "2026-11-30T11:01:00Z",
  completed_at: "2026-11-30T11:06:00Z",
}

function pages(jobs: unknown[]) {
  return jobs.map((job) => ({ total_count: jobs.length, jobs: [job] }))
}

describe("completed Actions attempt usage", () => {
  test("separates runner time, pre-start latency and elapsed job span across pages", () => {
    const result = summarizeRunnerUsage(
      pages([
        baseline,
        {
          ...baseline,
          id: 102,
          name: "Linux tests",
          labels: ["instabox"],
          conclusion: "timed_out",
          started_at: "2026-11-30T11:00:30Z",
        },
        { ...baseline, id: 103, name: "Linux cleanup", runner_id: null, conclusion: "skipped", started_at: null },
        { ...baseline, id: 104, name: "Windows release", runner_id: null, conclusion: "cancelled", started_at: null },
      ]),
    )

    expect(result).toMatchObject({
      runId: 12,
      attempt: 2,
      headSha: "abc",
      elapsedJobSpanSeconds: 360,
      runnerSeconds: 630,
      preStartSeconds: 90,
      assignedJobs: 2,
      unassignedJobs: 2,
      conclusions: { failure: 1, timed_out: 1, skipped: 1, cancelled: 1 },
    })
    expect(result.runnerJobs.map(({ name, labels }) => [name, labels])).toEqual([
      ["Linux tests", ["instabox"]],
      ["Windows tests", ["windows-latest"]],
    ])
  })

  test("counts execution time for a runner that started a cancelled job", () => {
    const result = summarizeRunnerUsage(pages([{ ...baseline, conclusion: "cancelled" }]))
    expect(result.runnerSeconds).toBe(300)
    expect(result.conclusions.cancelled).toBe(1)
  })

  test("accepts completed conclusion rows with no runner and no start time", () => {
    const result = summarizeRunnerUsage(pages([{ ...baseline, runner_id: 0, conclusion: "success", started_at: null }]))
    expect(result.runnerSeconds).toBe(0)
    expect(result.preStartSeconds).toBe(0)
    expect(result.runnerJobs).toEqual([])
  })

  test("refuses a partial page set and duplicate job IDs", () => {
    expect(() => summarizeRunnerUsage([{ total_count: 2, jobs: [baseline] }])).toThrow("listed 1 of 2 jobs")
    expect(() => summarizeRunnerUsage(pages([baseline, baseline]))).toThrow("duplicate job 101")
  })

  test("refuses mixed attempts and jobs that have not completed", () => {
    const rerun = { ...baseline, id: 102, run_attempt: 3 }
    expect(() => summarizeRunnerUsage(pages([baseline, rerun]))).toThrow("mixes runs, attempts or commits")
    expect(() => summarizeRunnerUsage(pages([{ ...baseline, status: "in_progress" }]))).toThrow(
      "job 101 is not complete",
    )
  })

  test("refuses assigned jobs whose clock order is impossible", () => {
    const job = { ...baseline, started_at: "2026-11-30T11:10:00Z" }
    expect(() => summarizeRunnerUsage(pages([job]))).toThrow("job 101 timestamps are out of order")
  })
})
