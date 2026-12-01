/// <reference types="bun-types" />

// Release contract: a macOS/Windows test red is advisory (Q, 2026-12-01: a red platform test is handled after the
// release). The push proof accepts a run whose only reds are contract platform jobs failing in their test steps and the
// status jobs aggregating them; a platform setup failure and every Linux red still refuse. Publish then files one issue
// per failing test.
import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ciJobs, ciWorkflow, proofHelper } from "./fixtures/publish-ci-validation"

const { PLATFORM_ADVISORY, RELEASE_PROOF_CONTRACT, verifyPushValidation } = proofHelper
const issues: {
  failedTests(log: string): string[]
  issueTitle(job: string, test: string): string
} = await import(new URL("../.github/scripts/release-platform-advisory-issues.mjs", import.meta.url).href)
const { failedTests, issueTitle } = issues

interface Step {
  name: string
  status: string
  conclusion: string
}
interface Job {
  name: string
  status: string
  conclusion: string
  steps: Step[]
}

const PLATFORM_JOB = "test-windows-2 (a)"
const AGGREGATE = "test (windows-latest, 2/2)"

function passedRun(): Array<{ jobs: Job[] }> {
  return JSON.parse(ciJobs("passed")) as Array<{ jobs: Job[] }>
}

function jobOf(pages: Array<{ jobs: Job[] }>, name: string): Job {
  const job = pages.flatMap((page) => page.jobs).find((entry) => entry.name === name)
  if (!job) throw new Error(`the fixture run has no job ${name}`)
  return job
}

// Fails `step` of `job` the way the Jobs API reports it: the job fails and every later step is skipped.
function fail(job: Job, step: string): void {
  job.conclusion = "failure"
  let after = false
  for (const entry of job.steps) {
    if (entry.name === step) {
      entry.conclusion = "failure"
      after = true
    } else if (after && entry.name !== "Complete job") entry.conclusion = "skipped"
  }
}

const ADVISORY_JOBS: Readonly<Record<string, readonly string[]>> = PLATFORM_ADVISORY.jobs

function testStepOf(job: string): string {
  const step = ADVISORY_JOBS[job]?.[0]
  if (step === undefined) throw new Error(`platformAdvisory lists no test step for ${job}`)
  return step
}

describe("platform reds in the release push proof", () => {
  test("the advisory table names only contracted macOS/Windows jobs and their real steps", () => {
    for (const [name, steps] of [
      ...Object.entries(PLATFORM_ADVISORY.jobs),
      ...Object.entries(PLATFORM_ADVISORY.aggregates),
    ]) {
      expect(name).toMatch(/windows|macos/)
      for (const step of steps as string[]) expect(RELEASE_PROOF_CONTRACT[name], name).toContain(step)
    }
  })

  test("#given a platform job red only in a test step #then the run is accepted and the job reported advisory", () => {
    const pages = passedRun()
    fail(jobOf(pages, PLATFORM_JOB), testStepOf(PLATFORM_JOB))
    const advisory: string[] = []
    const problems = verifyPushValidation(ciWorkflow(), pages, undefined, undefined, undefined, advisory)
    expect(problems).toEqual([])
    expect(advisory).toEqual([PLATFORM_JOB])
  })

  test("#given that red and its status job failing only its summary #then both are accepted", () => {
    const pages = passedRun()
    fail(jobOf(pages, PLATFORM_JOB), testStepOf(PLATFORM_JOB))
    fail(jobOf(pages, AGGREGATE), "Write job summary")
    expect(verifyPushValidation(ciWorkflow(), pages)).toEqual([])
  })

  test("#given a platform job red outside its test steps #then the run is refused", () => {
    const pages = passedRun()
    const setup = RELEASE_PROOF_CONTRACT[PLATFORM_JOB].find(
      (step: string) => !ADVISORY_JOBS[PLATFORM_JOB]?.includes(step),
    )
    if (setup === undefined) throw new Error(`the contract lists no non-test step for ${PLATFORM_JOB}`)
    fail(jobOf(pages, PLATFORM_JOB), setup)
    expect(verifyPushValidation(ciWorkflow(), pages)).toContain(`job ${PLATFORM_JOB} is completed/failure`)
  })

  test("#given a Linux job red #then the run is refused", () => {
    const pages = passedRun()
    const linux = jobOf(pages, "senpi-eq")
    const lastStep = RELEASE_PROOF_CONTRACT["senpi-eq"]?.at(-1)
    if (lastStep === undefined) throw new Error("the contract lists no step for senpi-eq")
    fail(linux, lastStep)
    expect(verifyPushValidation(ciWorkflow(), pages)).toContain("job senpi-eq is completed/failure")
  })
})

describe("the running release CI's deciding reds", () => {
  const posix = process.platform !== "win32" && spawnSync("bash", ["-c", "exit 0"]).status === 0
  test.skipIf(!posix)("#given platform and Linux reds #then only the Linux red and a timeout decide", () => {
    const reds = [
      `${PLATFORM_JOB}=failure`,
      "test-linux (remainder-1)=failure",
      "macos-combined-1=timed_out",
      `${AGGREGATE}=failure`,
    ].join("\n")
    const script = new URL("../.github/scripts/release-push-proof.sh", import.meta.url).pathname
    const run = spawnSync("bash", ["-c", `source "${script}"\nrelease_ci_deciding_reds "$REDS"`], {
      encoding: "utf8",
      env: { ...process.env, REDS: reds },
    })
    expect(run.stdout.trim()).toBe("test-linux (remainder-1)=failure, macos-combined-1=timed_out")
  })

  test.skipIf(!posix)("#given the proof's ADVISORY lines #then the step outputs name the jobs and the run", () => {
    const dir = mkdtempSync(join(tmpdir(), "platform-advisory-"))
    try {
      const output = join(dir, "output")
      writeFileSync(output, "")
      const script = new URL("../.github/scripts/release-push-proof.sh", import.meta.url).pathname
      spawnSync(
        "bash",
        ["-c", `source "${script}"\nrecord_platform_advisory 77 "$(printf 'ADVISORY\\ta (1)\\nADVISORY\\tb\\n')"`],
        {
          encoding: "utf8",
          env: { ...process.env, GITHUB_OUTPUT: output },
        },
      )
      const written = readFileSync(output, "utf8")
      expect(written).toContain("\na (1)\nb\n")
      expect(written).toContain("platform_advisory_run=77")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("advisory issue filing", () => {
  test("#given a job log #then each failed test is named once, without the timestamp or its duration", () => {
    const log = [
      "2026-12-01T10:00:00.1Z (pass) a > b [1.00ms]",
      "2026-12-01T10:00:00.2Z (fail) config.edit > #given x #then y [40.98ms]",
      "2026-12-01T10:00:00.3Z (fail) config.edit > #given x #then y [41.00ms]",
      "2026-12-01T10:00:00.4Z (fail) suite > slow one [2.5s]",
    ].join("\n")
    expect(failedTests(log)).toEqual(["config.edit > #given x #then y", "suite > slow one"])
  })

  test("#given a job and a test #then the title names the platform and the test, capped for GitHub", () => {
    expect(issueTitle("test-windows-2 (b)", "x > y")).toBe("Platform red (Windows): x > y")
    expect(issueTitle("macos-combined-1", "x")).toBe("Platform red (macOS): x")
    expect(issueTitle("macos-combined-1", "z".repeat(400)).length).toBe(240)
  })
})
