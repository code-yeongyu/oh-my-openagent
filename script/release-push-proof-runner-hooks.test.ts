/// <reference types="bun-types" />

// A runner with job-started and job-completed hooks reports them as the steps "Set up runner" and "Complete runner". On
// 2026-12-26 InstaBox added such hooks to its Linux runners, and the proof refused a release whose 39 checks had passed.

import { describe, expect, test } from "bun:test"
import { ciJobs, ciWorkflow, proofHelper } from "./fixtures/publish-ci-validation"

type Step = { name: string; status: string; conclusion: string }
type Job = { name: string; labels?: string[]; status: string; conclusion: string; steps: Step[] }
type Page = { total_count: number; jobs: Job[] }

const step = (name: string, conclusion = "success"): Step => ({ name, status: "completed", conclusion })
const STARTED = "Set up runner"
const COMPLETED = "Complete runner"

function judge(change: (steps: Step[]) => Step[], label = "instabox-large"): string[] {
  const pages: Page[] = JSON.parse(ciJobs("passed"))
  for (const page of pages)
    page.jobs = page.jobs.map((job) =>
      job.name === "build" ? { ...job, labels: [label], steps: change(job.steps) } : job,
    )
  return proofHelper.verifyPushValidation(ciWorkflow(), pages)
}

const around = (started: Step[], completed: Step[]) => (steps: Step[]) => [
  ...steps.slice(0, 1),
  ...started,
  ...steps.slice(1, -1),
  ...completed,
  ...steps.slice(-1),
]

describe("#given a job on a runner with start and end hooks", () => {
  test.each([
    ["both hooks", [step(STARTED)], [step(COMPLETED)]],
    ["the start hook alone", [step(STARTED)], []],
    ["the end hook alone", [], [step(COMPLETED)]],
  ])("#when it reports %s in their places #then the proof accepts it", (_name, started, completed) => {
    expect(judge(around(started, completed))).toEqual([])
  })

  test.each([
    ["the start hook failed", around([step(STARTED, "failure")], [step(COMPLETED)]), "is completed/failure"],
    ["the end hook was skipped", around([step(STARTED)], [step(COMPLETED, "skipped")]), "is completed/skipped"],
    ["the start hook comes twice", around([step(STARTED), step(STARTED)], []), "unknown steps"],
    ["a hook sits at the other's place", around([step(COMPLETED)], []), "unknown steps"],
    ["another step comes with them", around([step(STARTED), step("Do something else")], []), "unknown steps"],
    [
      "a declared step is missing",
      (steps: Step[]) => around([step(STARTED)], [step(COMPLETED)])(steps.filter((_, index) => index !== 2)),
      "lacks steps",
    ],
  ])("#when %s #then the proof refuses it", (_name, change, reason) => {
    const problems = judge(change)
    expect(
      problems.some((problem) => problem.includes(reason)),
      problems.join("\n"),
    ).toBe(true)
  })

  test("#when a hosted runner reports the same names #then they stay unknown steps", () => {
    const problems = judge(around([step(STARTED)], [step(COMPLETED)]), "ubuntu-26.04")
    expect(problems.some((problem) => problem.includes("unknown steps"))).toBe(true)
  })
})
