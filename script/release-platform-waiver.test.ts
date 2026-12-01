/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { ciJobs, ciWorkflow, proofHelper } from "./fixtures/publish-ci-validation"

const { ALLOWED_SKIPS, PLATFORM_WAIVERS, RELEASE_PROOF_CONTRACT, verifyPushValidation } = proofHelper
// The standalone Node module publish extracts next to the proof, loaded the same way.
const {
  parseJunit,
  bunSummaries,
}: {
  parseJunit(xml: string): { commit: string; tests: number; failures: string[]; files: string[] }
  bunSummaries(
    log: string,
  ): Array<{ step: string; blocks: Array<{ ran: number; files: number; fail: number; errors: number }> }>
} = await import(new URL("../.github/scripts/release-platform-junit.mjs", import.meta.url).href)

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
type Report = { name: string; commit: string; tests: number; failures: string[]; files: string[] }

const FILES = ["script/x.test.ts", "script/y.test.ts"]

function report(name: string, commit: string, failures: string[], files = FILES): Report {
  return { name, commit, tests: 100, failures, files }
}

function fail(job: Job, failedStep: string): void {
  job.conclusion = "failure"
  let after = false
  for (const step of job.steps) {
    if (step.name === failedStep) {
      step.conclusion = "failure"
      after = true
    } else if (
      after &&
      step.name !== "Complete job" &&
      !step.name.startsWith("Upload") &&
      step.name !== "Write job summary"
    ) {
      step.conclusion = "skipped"
    }
  }
}

type Block = { ran: number; files: number; fail: number; errors: number }
type Log = { steps: Array<{ step: string; blocks: Block[] }> }
type Side = { reports: Report[]; log?: Log; ranSteps?: string[] } | { problem: string }
const WIN_RAN = [STEP]

// The job log section of the waived step, as bunSummaries() reads it: GitHub heads it "Run <first line of the script>".
const workflowJobs = (ciWorkflow() as { jobs: Record<string, { steps: Array<{ name?: string; run?: string }> }> }).jobs
const STEP_HEADER = `Run ${(workflowJobs["test-windows-2"]?.steps.find((step) => step.name === STEP)?.run ?? "").split("\n")[0]?.trim()}`
const block = (errors = 0): Block => ({ ran: 100, files: 2, fail: 1, errors })
const log = (...blocks: Block[]): Log => ({ steps: [{ step: STEP_HEADER, blocks }] })

function scenario(options: {
  pairs?: Array<{ job: string; test: string }>
  failed?: string[]
  base?: string[]
  releaseCommit?: string
  baseCommit?: string
  releaseReports?: Report[]
  releaseSide?: Side
  releaseLog?: Log
  baseLog?: Log
  failStep?: string
  alsoFail?: string
  conclusion?: string
}): string[] {
  const pages = JSON.parse(ciJobs("passed")) as Array<{ jobs: Job[] }>
  const jobs = pages.flatMap((page) => page.jobs)
  const find = (name: string) => jobs.find((job) => job.name === name) as Job
  fail(find(JOB), options.failStep ?? STEP)
  if (options.conclusion) find(JOB).conclusion = options.conclusion
  fail(find(AGGREGATE), "Write job summary")
  for (const step of find(AGGREGATE).steps)
    if (step.name.startsWith("Download") || step.name.startsWith("Verify")) step.conclusion = "skipped"
  if (options.alsoFail) fail(find(options.alsoFail), "Run root test shard 2b with Windows telemetry")
  const failed = options.failed ?? [T1, T2]
  const releaseReports = options.releaseReports ?? [
    report("shard-2-rpc-host.junit.xml", options.releaseCommit ?? RELEASE, []),
    report("shard-2a.junit.xml", options.releaseCommit ?? RELEASE, failed),
  ]
  const evidence = {
    [JOB]: {
      release: options.releaseSide ?? {
        reports: releaseReports,
        log: options.releaseLog ?? log(block(), block()),
        ranSteps: WIN_RAN,
      },
      base: {
        log: options.baseLog ?? log(block(), block()),
        ranSteps: WIN_RAN,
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

  test("a printed group header cannot move bun's own error block out of the failed step's count (raw log)", () => {
    const at = "2026-12-01T00:21:06.4151270Z "
    const raw = [
      `${at}##[group]${STEP_HEADER}`,
      ...[1, 2].flatMap(() => [`${at} 50 pass`, `${at} 0 fail`, `${at}Ran 50 tests across 1 file.`]),
      `${at}##[group]Run echo spoof`,
      `${at} 98 pass`,
      `${at} 1 fail`,
      `${at} 2 errors`,
      `${at}Ran 100 tests across 2 files. [1.00s]`,
    ].join("\n")
    const problems = scenario({ releaseLog: { steps: bunSummaries(raw) } })
    expect(
      problems.some((problem) => problem.includes("bun reported 2 error(s)")),
      problems.join("\n"),
    ).toBe(true)
  })

  test("a log with another number of sections for a header than steps that ran with it is refused", () => {
    const doubled = { steps: [...log(block(), block()).steps, ...log(block(), block()).steps] }
    const problems = scenario({ releaseLog: doubled })
    expect(
      problems.some((problem) => problem.includes("2 log sections headed")),
      problems.join("\n"),
    ).toBe(true)
  })

  test("a test file that moved from one report to another between the runs still counts as covered", () => {
    const moved = [
      report("shard-2-rpc-host.junit.xml", RELEASE, [], ["script/y.test.ts"]),
      report("shard-2a.junit.xml", RELEASE, [T1, T2], ["script/x.test.ts"]),
    ]
    expect(scenario({ releaseReports: moved })).toEqual([])
  })

  test("without the waiver the same run is refused", () => {
    const pages = JSON.parse(ciJobs("passed")) as Array<{ jobs: Job[] }>
    const job = pages.flatMap((page) => page.jobs).find((entry) => entry.name === JOB) as Job
    fail(job, STEP)
    expect(verifyPushValidation(ciWorkflow(), pages)).toContain(`job ${JOB} failed at ${JSON.stringify(STEP)}`)
  })

  test.each([
    [
      "a failing test the waiver does not name",
      { pairs: [{ job: JOB, test: T1 }] },
      `fails ${T2}, which the waiver does not name`,
    ],
    ["a waived test that now passes (stale waiver)", { failed: [T1] }, `stale waiver: ${JOB} :: ${T2} no longer fails`],
    ["a waived test that passed at the base", { base: [T1] }, `${T2} did not fail in base run 123`],
    ["reports at another commit than the release source", { releaseCommit: "c".repeat(40) }, "not " + RELEASE],
    ["base reports at another commit than the base sha", { baseCommit: "c".repeat(40) }, "not " + BASE],
    [
      "a step that stopped before writing its report",
      { releaseReports: [report("shard-2a.junit.xml", RELEASE, [T1, T2])] },
      "has no JUnit report shard-2-rpc-host.junit.xml",
    ],
    [
      "a failure outside the test step",
      { failStep: "Install dependencies" },
      "failed outside its test steps (Install dependencies)",
    ],
    [
      "a waiver pair for a Linux job",
      { pairs: [{ job: "test-linux (remainder-1)", test: T1 }] },
      "not a waivable macOS/Windows job",
    ],
    ["a waived job that was cancelled", { conclusion: "cancelled" }, `stale waiver: job ${JOB} is completed/cancelled`],
    ["a waived job that timed out", { conclusion: "timed_out" }, `stale waiver: job ${JOB} is completed/timed_out`],
    [
      "reports that ran no test",
      {
        releaseReports: ["shard-2-rpc-host.junit.xml", "shard-2a.junit.xml"].map((name) => ({
          ...report(name, RELEASE, []),
          tests: 0,
        })),
      },
      "ran no test",
    ],
    ["a failed step whose reports record no failed test", { failed: [] }, "record no failed test"],
    ["a pair named twice", { pairs: [T1, T1, T2].map((test) => ({ job: JOB, test })) }, `names ${JOB} :: ${T1} twice`],
    [
      "a missing or expired artifact",
      {
        releaseSide: {
          problem: "artifact windows-root-test-telemetry-9-1-shard-2a for test-windows-2 (a) expired at 2026-12-14",
        },
      },
      "expired at 2026-12-14",
    ],
    [
      "a file-level failure where the base failed only one of its tests",
      { failed: ["script/x.test.ts > (file)"], pairs: [{ job: JOB, test: "script/x.test.ts > (file)" }] },
      "script/x.test.ts > (file) did not fail in base run 123",
    ],
    [
      "a test file the base reported that has no suite now (it threw while loading)",
      {
        releaseReports: [
          report("shard-2-rpc-host.junit.xml", RELEASE, [], []),
          report("shard-2a.junit.xml", RELEASE, [T1, T2], ["script/x.test.ts"]),
        ],
      },
      "file script/y.test.ts produced no JUnit suite",
    ],
    [
      "bun errors outside any test case in the release job's log (a file or describe that threw while loading)",
      { releaseLog: log(block(), block(1)) },
      "bun reported 1 error(s) outside any test case in test-windows-2 (a)",
    ],
    ["bun errors in the base run's log", { baseLog: log(block(2), block()) }, "base run 123: bun reported 2 error(s)"],
    [
      "a load error, whose summary count differs from the JUnit count, beside a clean zero-error block",
      { releaseLog: log({ ran: 100, files: 2, fail: 1, errors: 0 }, { ran: 4, files: 3, fail: 1, errors: 2 }) },
      "bun reported 2 error(s)",
    ],
    [
      "fewer bun summaries than the step's reports (bun stopped before summarising)",
      { releaseLog: log(block()) },
      "1 bun summaries for 2 reports",
    ],
    [
      "summaries only in another step's log section",
      { releaseLog: { steps: [{ step: "Run npm test", blocks: [block(), block()] }] } },
      "0 log sections headed",
    ],
    [
      "an unreadable job log",
      { releaseSide: { problem: "cannot read the job log of job 9: HTTP 410" } },
      "cannot read the job log of job 9: HTTP 410",
    ],
    [
      "more than 30 pairs",
      { pairs: Array.from({ length: 31 }, (_, index) => ({ job: JOB, test: `t${index}` })) },
      "at most 30 are accepted",
    ],
  ])("refuses %s", (_, options, expected) => {
    const problems = scenario(options)
    expect(
      problems.some((problem) => problem.includes(expected)),
      problems.join("\n"),
    ).toBe(true)
  })

  test("a macOS job with two failed test steps needs both steps' reports at both runs", () => {
    const pages = JSON.parse(ciJobs("passed")) as Array<{ jobs: Job[] }>
    const jobs = pages.flatMap((page) => page.jobs)
    const mac = jobs.find((job) => job.name === "macos-combined-1") as Job
    mac.conclusion = "failure"
    for (const step of mac.steps)
      if (step.name === "Run root test shard 1 rest" || step.name === "Run root test shard 2 light")
        step.conclusion = "failure"
    const status = jobs.find((job) => job.name === "test (macos-latest, 1/2)") as Job
    fail(status, "Write job summary")
    const header = (name: string) =>
      `Run ${(workflowJobs["macos-combined-1"]?.steps.find((step) => step.name === name)?.run ?? "").split("\n")[0]?.trim()}`
    // The two shard 1 steps share a first line, so the log has two sections with one header: the failed "rest" step is
    // the second; an error in the first (passing) step's section is not this step's.
    const MAC_RAN = [
      "Run root test shard 1 memory-core sync",
      "Run root test shard 1 rest",
      "Run root test shard 2 light",
    ]
    const macLog: Log = {
      steps: [
        { step: header("Run root test shard 1 memory-core sync"), blocks: [block(1)] },
        { step: header("Run root test shard 1 rest"), blocks: [block()] },
        { step: header("Run root test shard 2 light"), blocks: [block()] },
      ],
    }
    const both = (commit: string) => [
      report("root-1a.xml", commit, []),
      report("root-1b.xml", commit, [T1]),
      report("root-2-rest.xml", commit, [T2]),
    ]
    const judge = (release: Report[]) =>
      verifyPushValidation(ciWorkflow(), pages, RELEASE_PROOF_CONTRACT, ALLOWED_SKIPS, {
        waiver: {
          releaseSha: RELEASE,
          baseSha: BASE,
          baseRun: "123",
          pairs: [T1, T2].map((test) => ({ job: "macos-combined-1", test })),
        },
        evidence: {
          "macos-combined-1": {
            release: { reports: release, log: macLog, ranSteps: MAC_RAN },
            base: { reports: both(BASE), log: macLog, ranSteps: MAC_RAN },
          },
        },
      })
    expect(
      judge(both(RELEASE)).filter((problem) => problem.includes("macos")),
      "both reports present",
    ).toEqual([])
    expect(header("Run root test shard 1 memory-core sync")).toBe(header("Run root test shard 1 rest"))
    const swapped = { steps: [macLog.steps[1], macLog.steps[0], macLog.steps[2]] as Log["steps"] }
    expect(
      verifyPushValidation(ciWorkflow(), pages, RELEASE_PROOF_CONTRACT, ALLOWED_SKIPS, {
        waiver: {
          releaseSha: RELEASE,
          baseSha: BASE,
          baseRun: "123",
          pairs: [T1, T2].map((test) => ({ job: "macos-combined-1", test })),
        },
        evidence: {
          "macos-combined-1": {
            release: { reports: both(RELEASE), log: swapped, ranSteps: MAC_RAN },
            base: { reports: both(BASE), log: macLog, ranSteps: MAC_RAN },
          },
        },
      }).some((problem) =>
        problem.includes(
          "bun reported 1 error(s) outside any test case in macos-combined-1 (Run root test shard 1 rest on)",
        ),
      ),
    ).toBe(true)
    expect(judge(both(RELEASE).filter((entry) => entry.name !== "root-1b.xml"))).toContain(
      "release CI run under judgement has no JUnit report root-1b.xml for macos-combined-1",
    )
  })

  test("a status job stays refused while another job it aggregates failed unwaived", () => {
    const problems = scenario({ alsoFail: "test-windows-2 (b)" })
    expect(problems[0]).toBe('job test-windows-2 (b) failed at "Run root test shard 2b with Windows telemetry"')
    expect(problems).toContain(`job ${AGGREGATE} failed at "Write job summary"`)
    expect(problems.some((problem) => problem.startsWith(`job ${JOB} failed`))).toBe(false)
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

  test("keys each failure by file, describe chain and name; a failure outside any test case as (file)", () => {
    expect(parseJunit(xml)).toEqual({
      commit: RELEASE,
      tests: 3,
      failures: ["script/a.test.ts > outer & more > #given z", "script/b.test.ts > (file)"],
      files: ["script/a.test.ts", "script/b.test.ts"],
    })
  })

  test("a failed hook, which bun reports as a test case named (unnamed), keys as that test case", () => {
    const hook = xml.replace(
      '<failure message="top-level threw" />',
      '<testcase name="(unnamed)" file="script\\b.test.ts"><failure message="hook" /></testcase>',
    )
    expect(parseJunit(hook).failures).toContain("script/b.test.ts > (unnamed)")
  })

  test("strips colour codes from names so a coloured and a plain report key the same test", () => {
    const coloured = xml.replace("#given z", "\u001b[31m#given z\u001b[0m")
    expect(parseJunit(coloured).failures).toEqual(parseJunit(xml).failures)
  })

  test("refuses a report whose failure count differs from the failures it lists (an unhandled error between tests)", () => {
    expect(() => parseJunit(xml.replace('failures="2"', 'failures="3"'))).toThrow("counts 3 failures but lists 2")
  })

  test("refuses text that is not a JUnit report", () => {
    expect(() => parseJunit("<html></html>")).toThrow("not a JUnit report")
  })
})

describe("bun summaries in a GitHub job log", () => {
  test("reads each step's blocks, counting errors, past timestamps, colour codes and the expect() line", () => {
    const at = "2026-12-01T00:21:06.4151270Z "
    const log = [
      `${at}##[group]Run bun test`,
      `${at}##[endgroup]`,
      `${at}(pass) a test that prints a summary of its own`,
      `${at} 9 pass`,
      `${at}Ran 9 tests across 1 file.`,
      `${at}\u001b[32m 1 pass\u001b[0m`,
      `${at} 2 fail`,
      `${at} 1 error`,
      `${at} 1 expect() calls`,
      `${at}Ran 3 tests across 2 files. [7.00ms]`,
      `${at}##[group]Run npm test`,
      `${at} 5 errors`,
    ].join("\r\n")
    expect(bunSummaries(log)).toEqual([
      {
        step: "Run bun test",
        blocks: [
          { ran: 9, files: 1, fail: 0, errors: 0 },
          { ran: 3, files: 2, fail: 2, errors: 1 },
        ],
      },
      { step: "Run npm test", blocks: [] },
    ])
  })
})
