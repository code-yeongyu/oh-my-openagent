/// <reference types="bun-types" />

// The unpinned release route judges dev's full matrix through ci-platform.yml (#10362, #16565 review): a dev push runs
// ci.yml's Linux legs on every commit, and ci-platform.yml calls ci.yml with every leg on the newest one. The release
// proof judges that called run's jobs, reported as "platform / <job>", against the same contract, and a SHA whose only
// green run is the Linux-only ci.yml push run is still refused.

import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { ciJobs, ciWorkflow, proofHelper } from "./fixtures/publish-ci-validation"

const { verifyPushValidation } = proofHelper
const CALLER = "platform / "
const PROOF_SH = fileURLToPath(new URL("../.github/scripts/release-push-proof.sh", import.meta.url))

type Job = { name: string; status: string; conclusion: string; steps: unknown[] }
type Page = { total_count: number; jobs: Job[] }

const passedPages = (): Page[] => JSON.parse(ciJobs("passed"))

// The names the Jobs API reports for ci.yml's jobs when ci-platform.yml calls it: "<caller> / <job>". Only the job's own
// name is cut to 100 characters, the caller comes on top: run 51951659900 reports names of 102 and 111 characters.
const calledName = (own: string): string => CALLER + own

function asPlatformRun(pages: Page[]): Page[] {
  return pages.map((page) => ({ ...page, jobs: page.jobs.map((job) => ({ ...job, name: calledName(job.name) })) }))
}

// A dev push run of ci.yml after #10362: every macOS and Windows leg skipped by the full-matrix flag.
function linuxOnlyDevPush(pages: Page[]): Page[] {
  const platform = /macos|windows|darwin/
  return pages.map((page) => ({
    ...page,
    jobs: page.jobs.map((job) => (platform.test(job.name) ? { ...job, conclusion: "skipped", steps: [] } : job)),
  }))
}

const judge = (pages: Page[], caller = "") =>
  verifyPushValidation(ciWorkflow(), pages, undefined, undefined, undefined, [], undefined, caller)

describe("#given the unpinned release route after per-commit dev CI", () => {
  test("#when the SHA has a green ci-platform.yml run #then its called jobs prove the contract", () => {
    const problems = judge(asPlatformRun(passedPages()), CALLER)
    expect(problems, problems.join("\n")).toEqual([])
  })

  test("#when the SHA's only green run is the Linux-only ci.yml push run #then the proof refuses it", () => {
    const problems = judge(linuxOnlyDevPush(passedPages()))
    expect(problems.length).toBeGreaterThan(0)
    expect(problems.some((problem) => /^job .*(macos|windows|darwin).* is completed\/skipped$/.test(problem))).toBe(
      true,
    )
  })

  // The two names exactly as run 51951659900 reported them: the job's own name is cut to 100 characters, not the whole.
  test("#when GitHub reports a long job name under its caller #then exactly that name is expected", () => {
    const reported = [
      "platform / native-binary-parity (macos-15, darwin-arm64, aarch64-apple-darwin, omo-darwin-arm64, true)",
      "platform / native-binary-parity (windows-latest, windows-x64, x86_64-pc-windows-msvc, omo-windows-x64.exe, f...",
    ]
    const pages = asPlatformRun(passedPages())
    const names = pages.flatMap((page) => page.jobs.map((job) => job.name))
    for (const name of reported) expect(names).toContain(name)
    expect(judge(pages, CALLER)).toEqual([])
    for (const page of pages)
      for (const job of page.jobs) if (job.name === reported[0]) job.name = `${job.name.slice(0, 97)}...`
    expect(judge(pages, CALLER).length).toBeGreaterThan(0)
  })

  test("#when a ci-platform.yml run reports a job it did not call #then the proof refuses it", () => {
    const pages = asPlatformRun(passedPages())
    const first = pages[0]
    if (first === undefined) throw new Error("empty fixture")
    first.jobs.push({ name: "build", status: "completed", conclusion: "success", steps: [] })
    for (const page of pages) page.total_count += 1
    expect(judge(pages, CALLER)).toContain("the platform run reports job build, which is not a ci.yml job it calls")
  })

  test("#when a ci-platform.yml run is judged without its caller prefix #then every called job reads as unknown", () => {
    expect(
      judge(asPlatformRun(passedPages())).some((problem) =>
        problem.startsWith("the run reports unknown job platform / "),
      ),
    ).toBe(true)
  })
})

// The selector is bash in publish.yml's Linux release job; Windows runs no release step.
describe("#given a light dev push's ci.yml run (#16412)", () => {
  // A dev push's ci.yml run is the light set: its Linux test jobs are skipped whole. select_green_push falls back to a
  // ci.yml run when a SHA lists no platform run, so the push proof that always follows it must refuse that run.
  const SKIPPED_ON_LIGHT = /^(test-linux|senpi-tests-linux|senpi-eq)\b|macos|windows|darwin/
  const lightRun = (pages: Page[]): Page[] =>
    pages.map((page) => ({
      ...page,
      jobs: page.jobs.map((job) =>
        SKIPPED_ON_LIGHT.test(job.name) ? { ...job, conclusion: "skipped", steps: [] } : job,
      ),
    }))

  test("#when the proof judges it #then it refuses, naming each skipped Linux test job", () => {
    const problems = judge(lightRun(passedPages()))
    for (const job of ["test-linux (remainder-1)", "senpi-tests-linux (one)", "senpi-eq"]) {
      expect(problems).toContain(`job ${job} is completed/skipped`)
    }
  })
})

describe.skipIf(process.platform === "win32")(
  "#given select_green_push over ci.yml and ci-platform.yml runs of one SHA",
  () => {
    const sha = "a".repeat(40)
    const run = (id: number, path: string, status: string, conclusion: string | null) => ({
      id,
      run_attempt: 1,
      head_sha: sha,
      event: "push",
      status,
      conclusion,
      created_at: `2026-12-12T00:00:${String(id).padStart(2, "0")}Z`,
      path,
    })
    const ci = ".github/workflows/ci.yml"
    const platform = ".github/workflows/ci-platform.yml"
    const select = (runs: unknown[]) =>
      spawnSync("bash", ["-c", `source "${PROOF_SH}" && select_green_push "${sha}"`], {
        input: JSON.stringify({ workflow_runs: runs }),
        encoding: "utf8",
        timeout: 15_000,
      })

    test.each([
      [
        "a green platform run beside a green ci.yml run",
        [run(1, ci, "completed", "success"), run(2, platform, "completed", "success")],
        `2\t1\t${sha}\t${platform}`,
      ],
      [
        "a platform run still going beside a green ci.yml run (wait)",
        [run(1, ci, "completed", "success"), run(2, platform, "in_progress", null)],
        "",
      ],
      [
        "a cancelled platform run beside a green ci.yml run (no full-matrix verdict)",
        [run(1, ci, "completed", "success"), run(2, platform, "completed", "cancelled")],
        "",
      ],
      [
        "no platform run at all (a master push, an older commit)",
        [run(1, ci, "completed", "success")],
        `1\t1\t${sha}\t${ci}`,
      ],
    ] as const)("#when %s #then it selects %p", (_name, runs, expected) => {
      const result = select([...runs])
      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout.trim()).toBe(expected)
    })
  },
)
