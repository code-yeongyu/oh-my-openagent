/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { ciJobs, ciWorkflow, proofHelper } from "./fixtures/publish-ci-validation"

const { ALLOWED_SKIPS, PLATFORM_WAIVERS, RELEASE_PROOF_CONTRACT, verifyPushValidation } = proofHelper
// The standalone Node module publish extracts next to the proof, loaded the same way.
const { parseJunit }: { parseJunit(xml: string): { commit: string; tests: number; failures: string[] } } = await import(
  new URL("../.github/scripts/release-platform-junit.mjs", import.meta.url).href
)

/**
 * Release contract (#15970): with a LEAD-approved waiver, the release push proof accepts a failed macOS/Windows job only
 * when its JUnit reports at the release source fail exactly the waived tests, the waiver's base run failed each of them
 * in the same job, and only its test step failed; a status job passes only if every job it aggregates passed or was
 * validly waived. Every refusal below is a way a non-pre-existing or unproven red could otherwise ship.
 */

const RELEASE = "a".repeat(40)
const BASE = "b".repeat(40)
const JOB = "test-windows-2 (a)"
const STEP = "Run root test shard 2a with Windows telemetry"
const AGGREGATE = "test (windows-latest, 2/2)"
const T1 = "script/x.test.ts > suite > #given one #then fails"
const T2 = "script/y.test.ts > #given two #then fails"

type Step = { name: string; status: string; conclusion: string }
type Job = { name: string; status: string; conclusion: string; steps: Step[] }
type Report = { name: string; commit: string; tests: number; failures: string[] }

function report(name: string, commit: string, failures: string[]): Report {
  return { name, commit, tests: 100, failures }
}

function fail(job: Job, failedStep: string): void {
  job.conclusion = "failure"
  let after = false
  for (const step of job.steps) {
    if (step.name === failedStep) {
      step.conclusion = "failure"
      after = true
    } else if (after && step.name !== "Complete job" && !step.name.startsWith("Upload") && step.name !== "Write job summary") {
      step.conclusion = "skipped"
    }
  }
}

function scenario(options: {
  pairs?: Array<{ job: string; test: string }>
  failed?: string[]
  base?: string[]
  releaseCommit?: string
  baseCommit?: string
  releaseReports?: Report[]
  failStep?: string
  alsoFail?: string
}): string[] {
  const pages = JSON.parse(ciJobs("passed")) as Array<{ jobs: Job[] }>
  const jobs = pages.flatMap((page) => page.jobs)
  const find = (name: string) => jobs.find((job) => job.name === name) as Job
  fail(find(JOB), options.failStep ?? STEP)
  fail(find(AGGREGATE), "Write job summary")
  for (const step of find(AGGREGATE).steps) if (step.name.startsWith("Download") || step.name.startsWith("Verify")) step.conclusion = "skipped"
  if (options.alsoFail) fail(find(options.alsoFail), "Run root test shard 2b with Windows telemetry")
  const failed = options.failed ?? [T1, T2]
  const releaseReports = options.releaseReports ?? [
    report("shard-2-rpc-host.junit.xml", options.releaseCommit ?? RELEASE, []),
    report("shard-2a.junit.xml", options.releaseCommit ?? RELEASE, failed),
  ]
  const evidence = {
    [JOB]: {
      release: { reports: releaseReports },
      base: {
        reports: [
          report("shard-2-rpc-host.junit.xml", options.baseCommit ?? BASE, []),
          report("shard-2a.junit.xml", options.baseCommit ?? BASE, options.base ?? [T1, T2]),
        ],
      },
    },
  }
  const pairs = options.pairs ?? [T1, T2].map((test) => ({ job: JOB, test }))
  const waiver = { releaseSha: RELEASE, baseSha: BASE, baseRun: "123", pairs }
  return verifyPushValidation(ciWorkflow(), pages, RELEASE_PROOF_CONTRACT, ALLOWED_SKIPS, { waiver, evidence })
}

describe("release push proof with a platform waiver", () => {
  test("lists only contracted macOS/Windows jobs and their real steps, never a Linux leg", () => {
    const named = [...Object.keys(PLATFORM_WAIVERS.jobs), ...Object.keys(PLATFORM_WAIVERS.aggregates)]
    for (const name of named) {
      expect(RELEASE_PROOF_CONTRACT[name], name).toBeDefined()
      expect(name).toMatch(/windows|macos/)
    }
    for (const [name, entry] of Object.entries(PLATFORM_WAIVERS.jobs)) {
      for (const step of Object.keys(entry.steps)) expect(RELEASE_PROOF_CONTRACT[name]).toContain(step)
    }
  })

  test("accepts a failed Windows leg and its status job when every failure is waived and was red at the base", () => {
    expect(scenario({})).toEqual([])
  })

  test("without the waiver the same run is refused", () => {
    const pages = JSON.parse(ciJobs("passed")) as Array<{ jobs: Job[] }>
    const job = pages.flatMap((page) => page.jobs).find((entry) => entry.name === JOB) as Job
    fail(job, STEP)
    expect(verifyPushValidation(ciWorkflow(), pages)).toContain(`job ${JOB} is completed/failure`)
  })

  test.each([
    ["a failing test the waiver does not name", { pairs: [{ job: JOB, test: T1 }] }, `fails ${T2}, which the waiver does not name`],
    ["a waived test that now passes (stale waiver)", { failed: [T1] }, `stale waiver: ${JOB} :: ${T2} no longer fails`],
    ["a waived test that passed at the base", { base: [T1] }, `${T2} did not fail in base run 123`],
    ["reports at another commit than the release source", { releaseCommit: "c".repeat(40) }, "not " + RELEASE],
    ["base reports at another commit than the base sha", { baseCommit: "c".repeat(40) }, "not " + BASE],
    [
      "a step that stopped before writing its report",
      { releaseReports: [report("shard-2a.junit.xml", RELEASE, [T1, T2])] },
      "has no JUnit report shard-2-rpc-host.junit.xml",
    ],
    ["a failure outside the test step", { failStep: "Install dependencies" }, "failed outside its test steps (Install dependencies)"],
    ["a waiver pair for a Linux job", { pairs: [{ job: "test-linux (remainder-1)", test: T1 }] }, "not a waivable macOS/Windows job"],
    [
      "more than 30 pairs",
      { pairs: Array.from({ length: 31 }, (_, index) => ({ job: JOB, test: `t${index}` })) },
      "at most 30 are accepted",
    ],
  ])("refuses %s", (_, options, expected) => {
    const problems = scenario(options)
    expect(problems.some((problem) => problem.includes(expected)), problems.join("\n")).toBe(true)
  })

  test("a status job stays refused while another job it aggregates failed unwaived", () => {
    expect(scenario({ alsoFail: "test-windows-2 (b)" })).toContain(`job ${AGGREGATE} is completed/failure`)
  })
})

describe("bun JUnit reports", () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="3" failures="2">
  <testsuite name="script\\a.test.ts" file="script\\a.test.ts" tests="2">
    <properties><property name="commit" value="${RELEASE}" /></properties>
    <testsuite name="outer &amp; more" file="script\\a.test.ts">
      <testcase name="#given x #then &quot;y&quot;" file="script\\a.test.ts" />
      <testcase name="#given z" file="script\\a.test.ts"><failure type="AssertionError" message="m" /></testcase>
    </testsuite>
  </testsuite>
  <testsuite name="script\\b.test.ts" file="script\\b.test.ts" tests="1">
    <failure message="top-level threw" />
  </testsuite>
</testsuites>`

  test("keys each failure by file, describe chain and name, and a file-level failure as (file)", () => {
    expect(parseJunit(xml)).toEqual({
      commit: RELEASE,
      tests: 3,
      failures: ["script/a.test.ts > outer & more > #given z", "script/b.test.ts > (file)"],
    })
  })

  test("refuses text that is not a JUnit report", () => {
    expect(() => parseJunit("<html></html>")).toThrow("not a JUnit report")
  })
})
