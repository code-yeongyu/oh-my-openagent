/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import type { CiRun, Commit } from "./auto-revert-culprit.ts"
import { reconcileAutoRevert } from "./auto-revert-reconcile.ts"
import { type FailedJob, failedTests, repeatedFailure } from "./auto-revert-repeat.ts"
import { fakes } from "./fixtures/auto-revert-fakes.ts"

const sha = (name: string) => name.padEnd(40, "0")
const merge = (name: string, pr: number): Commit => ({
  sha: sha(name),
  parents: [sha(`${name}p`), sha(`${name}s`)],
  message: `Merge pull request #${pr} from code-yeongyu/feature-${pr}\n\nfeat: change ${pr}`,
})
const history = [merge("b", 1), merge("a", 2)]
const green: CiRun = { id: 1, headSha: sha("a"), conclusion: "success", attempt: 1 }
const red = (attempt: number, conclusion = "failure"): CiRun => ({ id: 7, headSha: sha("b"), conclusion, attempt })

function judge(
  runs: readonly CiRun[],
  attempts: Readonly<Record<number, readonly FailedJob[]>> = {},
  options: { readonly commits?: readonly Commit[]; readonly rerunStarts?: boolean; readonly repeats?: number } = {},
) {
  const { git, github, calls } = fakes({
    history: options.commits ?? history,
    runs,
    platformRuns: [green],
    failedJobs: (run, attempt) =>
      run === options.repeats ? [{ job: "test-linux", tests: ["a real defect"] }] : (attempts[attempt] ?? []),
    rerunStarts: options.rerunStarts,
  })
  const trigger = { id: 7, headSha: sha("b"), url: "https://example.test/runs/7", conclusion: "failure" as const }
  const outcomes = reconcileAutoRevert({ trigger, baseHead: "HEAD", git, github })
  return { outcomes, calls }
}

describe("#given a red dev head whose failure was seen once", () => {
  test("#when it is judged #then its failed jobs run once more and nothing is reverted", () => {
    const { outcomes, calls } = judge([red(1), green])
    expect(calls.rerun).toEqual([7])
    expect(outcomes.map((outcome) => outcome.action)).toEqual(["deferred"])
    expect(calls.opened).toEqual([])
  })

  test("#when the second attempt runs #then the verdict waits and no third attempt starts", () => {
    const { calls } = judge([red(2, "pending"), green])
    expect([calls.rerun, calls.opened]).toEqual([[], []])
  })

  test("#when a queued invocation reads the first attempt although the second one started #then the verdict waits", () => {
    const { outcomes, calls } = judge([red(1), green], {}, { rerunStarts: false })
    expect(outcomes.map((outcome) => outcome.action)).toEqual(["deferred"])
    expect(calls.opened).toEqual([])
  })

  test("#when a later head is red too #then only the first red head runs again", () => {
    const { calls } = judge(
      [{ ...red(1), id: 9, headSha: sha("c") }, red(1), green],
      {},
      {
        commits: [merge("c", 3), ...history],
      },
    )
    expect(calls.rerun).toEqual([7])
    expect(calls.opened).toEqual([])
  })
})

describe("#given a red dev head whose failed jobs ran a second time", () => {
  const linux = (...tests: string[]): readonly FailedJob[] => [{ job: "test-linux", tests }]

  test("#when the second attempt is green #then nothing is reverted and the flake is named", () => {
    const { outcomes, calls } = judge([red(2, "success"), green], { 1: linux("a slow test") })
    expect(calls.opened).toEqual([])
    expect(outcomes).toEqual([
      expect.objectContaining({ action: "cleared", reason: expect.stringContaining("a slow test") }),
    ])
  })

  test("#when the second attempt fails a different test #then nothing is reverted and both are named", () => {
    const { outcomes, calls } = judge([red(2), green], { 1: linux("a slow test"), 2: linux("another slow test") })
    expect(calls.opened).toEqual([])
    expect(outcomes).toEqual([
      expect.objectContaining({ action: "cleared", reason: expect.stringMatching(/a slow test.*another slow test/s) }),
    ])
  })

  test("#when the second attempt fails the same test #then the culprit is reverted", () => {
    const { outcomes, calls } = judge([red(2), green], {
      1: linux("a slow test", "a real defect"),
      2: linux("a real defect"),
    })
    expect(outcomes).toEqual([expect.objectContaining({ action: "opened", culprit: sha("b") })])
    expect(calls.rerun).toEqual([])
  })

  test("#when a job without tests fails again #then the culprit is reverted", () => {
    const build = [{ job: "typecheck", tests: [] }]
    const { outcomes } = judge([red(2), green], { 1: build, 2: build })
    expect(outcomes).toEqual([expect.objectContaining({ action: "opened", culprit: sha("b") })])
  })

  test("#when its second attempt got further than its first and the next head fails there too #then the older merge is reverted", () => {
    const { git, github, calls } = fakes({
      history: [merge("c", 3), ...history],
      runs: [{ ...red(2), id: 9, headSha: sha("c") }, red(2), green],
      platformRuns: [green],
      failedJobs: (run, attempt) => (run === 7 && attempt === 1 ? linux() : linux("a real defect")),
    })
    const trigger = { id: 9, headSha: sha("c"), url: "https://example.test/runs/9", conclusion: "failure" as const }
    reconcileAutoRevert({ trigger, baseHead: "HEAD", git, github })
    expect(calls.opened).toEqual([`auto-revert/${sha("b")}|Revert "feat: change 1"`])
  })

  test("#when a test passed in the cleared head's second attempt and the next head keeps failing it #then the later merge is reverted", () => {
    const { calls } = judge(
      [{ ...red(2), id: 9, headSha: sha("c") }, red(2), green],
      { 1: linux("a real defect"), 2: linux("a slow test") },
      { commits: [merge("c", 3), ...history], repeats: 9 },
    )
    expect(calls.opened).toEqual([`auto-revert/${sha("c")}|Revert "feat: change 3"`])
  })

  test("#when a later head really breaks after a cleared one #then the later merge is reverted", () => {
    const later: CiRun = { ...red(2), id: 9, headSha: sha("c") }
    const { calls } = judge(
      [later, red(2), green],
      { 1: linux("a slow test"), 2: linux("another slow test") },
      {
        commits: [merge("c", 3), ...history],
        repeats: 9,
      },
    )
    expect(calls.opened).toEqual([`auto-revert/${sha("c")}|Revert "feat: change 3"`])
  })
})

describe("#given a red dev head whose first attempt was cancelled before a job failed", () => {
  const defect: readonly FailedJob[] = [{ job: "macos-1", tests: ["a real defect"] }]

  test("#when the second attempt fails a test #then that was the first sight of it, and it runs once more", () => {
    const { outcomes, calls } = judge([red(2), green], { 1: [], 2: defect })
    expect(outcomes.map((outcome) => outcome.action)).toEqual(["deferred"])
    expect([calls.rerun, calls.opened]).toEqual([[7], []])
  })

  test("#when the third attempt fails the same test #then the culprit is reverted", () => {
    const { outcomes, calls } = judge([red(3), green], { 1: [], 2: defect, 3: defect })
    expect(outcomes).toEqual([expect.objectContaining({ action: "opened", culprit: sha("b") })])
    expect(calls.rerun).toEqual([])
  })

  test("#when no attempt names a failed job #then it is not repeated for ever", () => {
    const { outcomes, calls } = judge([red(2), green])
    expect(outcomes.map((outcome) => outcome.action)).toEqual(["cleared"])
    expect(calls.rerun).toEqual([])
  })

  test("#when the second attempt is green #then no flake is reported", () => {
    const { outcomes } = judge([red(2, "success"), green])
    expect(outcomes.map((outcome) => outcome.action)).toEqual(["skipped"])
  })

  test("#when the second attempt fails and the third is green #then the second one's flake is named", () => {
    const { outcomes } = judge([red(3, "success"), green], { 1: [], 2: defect })
    expect(outcomes).toEqual([
      expect.objectContaining({
        action: "cleared",
        reason: expect.stringMatching(/attempt 2 failed in .*a real defect/),
      }),
    ])
  })
})

describe("repeatedFailure", () => {
  const job = (name: string, ...tests: string[]): FailedJob => ({ job: name, tests })

  test.each([
    ["the same test on another machine", [job("linux", "t")], [job("macos", "t")], "t"],
    ["the same job, once with and once without a failed test", [job("linux", "t")], [job("linux")], undefined],
    ["an unnamed failure in the same job", [job("linux", "(unnamed)")], [job("linux", "(unnamed)")], "linux"],
    ["unnamed failures in different jobs", [job("linux", "(unnamed)")], [job("macos", "(unnamed)")], undefined],
    ["no job that failed by itself", [], [], undefined],
  ])("#given %s #then it is judged by the test, else by the job", (_, first, second, expected) => {
    expect(repeatedFailure(first, second)).toBe(expected)
  })
})

test("failedTests reads bun's failure lines once each, without their duration", () => {
  const log = [
    "2026-12-25T12:43:47.1234567Z (pass) a > b [1.00ms]",
    "2026-12-25T12:47:14.1234567Z \u001b[0m\u001b[31m(fail)\u001b[0m a > c \u001b[2m[133212.37ms]\u001b[0m",
    "2026-12-25T12:58:57.1234567Z (fail) a > c [133212.37ms]",
    "2026-12-25T12:58:57.1234567Z (fail) (unnamed)",
  ].join("\n")
  expect(failedTests(log)).toEqual(["a > c", "(unnamed)"])
})
