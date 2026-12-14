/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import type { CiRun, Commit } from "./auto-revert-culprit.ts"
import { reconcileAutoRevert } from "./auto-revert-reconcile.ts"
import { fakes } from "./fixtures/auto-revert-fakes.ts"

const sha = (name: string) => name.padEnd(40, "0")
const merge = (name: string, pr: number): Commit => ({
  sha: sha(name),
  parents: [sha(`${name}p`), sha(`${name}s`)],
  message: `Merge pull request #${pr} from code-yeongyu/feature-${pr}\n\nfeat: change ${pr}`,
})
let ids = 100
const run = (name: string, conclusion: string): CiRun => ({ id: ++ids, headSha: sha(name), conclusion })

// dev, newest first: B (whose Linux run failed) on A on the baseline G (#16565 review, P1 on auto-revert.yml:30).
const history = [merge("b", 1), merge("a", 2), merge("g", 3)]
const platformGreenOfG = {
  id: 90,
  headSha: sha("g"),
  url: "https://example.test/runs/90",
  conclusion: "success" as const,
}

describe("#given B's Linux failure deferred while its ancestor A was running", () => {
  test("#when A's green ci.yml completion was replaced and G's green ci-platform.yml completion survives #then the survivor still names B", () => {
    // A finished green after B's red was deferred; the invocation A's completion queued was replaced in the shared
    // concurrency group by the completion of G's long platform run, the only invocation that runs.
    const { git, github, calls } = fakes({
      history,
      runs: [run("b", "failure"), run("a", "success"), run("g", "success")],
      platformRuns: [run("g", "success")],
    })
    const outcomes = reconcileAutoRevert({ trigger: platformGreenOfG, baseHead: "HEAD", git, github })
    expect(outcomes).toContainEqual(expect.objectContaining({ action: "opened", culprit: sha("b") }))
    expect(calls.opened).toEqual([`auto-revert/${sha("b")}|Revert "feat: change 1"`])
  })

  test("#when A is still running as the survivor runs #then B stays deferred and nothing is reverted", () => {
    const { git, github, calls } = fakes({
      history,
      runs: [run("b", "failure"), run("a", "pending"), run("g", "success")],
      platformRuns: [run("g", "success")],
    })
    const outcomes = reconcileAutoRevert({ trigger: platformGreenOfG, baseHead: "HEAD", git, github })
    expect(outcomes.map((outcome) => outcome.action)).toEqual(["deferred"])
    expect([calls.reverted, calls.opened, calls.comments]).toEqual([[], [], []])
  })

  test("#when two red heads share one culprit #then one revert is opened", () => {
    const { git, github, calls } = fakes({
      history: [{ sha: sha("c"), parents: [sha("b")], message: "chore: c" }, ...history],
      runs: [run("c", "failure"), run("b", "failure"), run("a", "success"), run("g", "success")],
    })
    reconcileAutoRevert({ trigger: platformGreenOfG, baseHead: "HEAD", git, github })
    expect(calls.pushed).toEqual([`auto-revert/${sha("b")}`])
  })

  test("#when the culprit's revert does not apply and two invocations judge it #then its PR gets one note", () => {
    const options = {
      history,
      runs: [run("b", "failure"), run("a", "success"), run("g", "success")],
      revertApplies: false,
    }
    const { git, github, calls } = fakes(options)
    reconcileAutoRevert({ trigger: platformGreenOfG, baseHead: "HEAD", git, github })
    reconcileAutoRevert({ trigger: platformGreenOfG, baseHead: "HEAD", git, github })
    expect(calls.comments.map(([pr]) => pr)).toEqual([1])
  })

  test("#when a superseded commit has only a light ci.yml success #then the platform chain does not treat it as green", () => {
    // dev newest first: C (platform red), B (light ci.yml green, platform superseded), G (platform green)
    const { git, github, calls } = fakes({
      history: [merge("c", 3), merge("b", 2), merge("g", 1)],
      runs: [run("c", "success"), run("b", "success"), run("g", "success")],
      platformRuns: [run("c", "failure"), run("b", "cancelled"), run("g", "success")],
    })
    const outcomes = reconcileAutoRevert({ trigger: platformGreenOfG, baseHead: "HEAD", git, github })
    // The platform range runs from G to C and holds B: the newest merge, C, is named, and B is listed as not tested alone.
    expect(outcomes).toContainEqual(expect.objectContaining({ action: "opened", culprit: sha("c") }))
    expect(calls.comments[0]?.[1]).toContain("#2")
  })

  test("#when the ci.yml chain names a culprit #then the revert says green there means the light set, not tests", () => {
    const { git, github, calls } = fakes({
      history,
      runs: [run("b", "failure"), run("a", "success"), run("g", "success")],
    })
    reconcileAutoRevert({ trigger: platformGreenOfG, baseHead: "HEAD", git, github })
    const note = calls.comments[0]?.[1] ?? ""
    expect(note).toContain("ci.yml's light set (Lint ratchet, typecheck, build)")
    expect(note).toContain("no Linux tests ran")
  })

  test("#when the platform chain names a culprit #then the revert says green there means every leg", () => {
    const { git, github, calls } = fakes({
      history,
      runs: [run("b", "success"), run("a", "success"), run("g", "success")],
      platformRuns: [run("b", "failure"), run("g", "success")],
    })
    reconcileAutoRevert({ trigger: platformGreenOfG, baseHead: "HEAD", git, github })
    expect(calls.comments[0]?.[1]).toContain("ci-platform.yml's full run (every leg, Linux tests, macOS and Windows)")
  })

  // #16672: C's platform run was cancelled by the start watcher, and its rerun was superseded in the CI platform group by
  // the newer push D (both attempts read as cancelled). C has a light ci.yml green and no platform verdict of its own.
  describe("#given C's start-watcher rerun superseded by the newer push D", () => {
    const chain = [merge("d", 4), merge("c", 3), merge("g", 1)]
    const light = [run("d", "success"), run("c", "success"), run("g", "success")]

    test("#when D's platform run is still pending #then nothing is judged red and nothing is reverted", () => {
      const { git, github, calls } = fakes({
        history: chain,
        runs: light,
        platformRuns: [run("d", "pending"), run("c", "cancelled"), run("g", "success")],
      })
      expect(
        reconcileAutoRevert({ trigger: platformGreenOfG, baseHead: "HEAD", git, github }).map((o) => o.action),
      ).toEqual(["skipped"])
      expect(calls.reverted).toEqual([])
    })

    test("#when D's platform run is red #then the range from G to D holds C and the newest merge D is named", () => {
      const { git, github, calls } = fakes({
        history: chain,
        runs: light,
        platformRuns: [run("d", "failure"), run("c", "cancelled"), run("g", "success")],
      })
      const outcomes = reconcileAutoRevert({ trigger: platformGreenOfG, baseHead: "HEAD", git, github })
      expect(outcomes).toContainEqual(expect.objectContaining({ action: "opened", culprit: sha("d") }))
      expect(calls.comments[0]?.[1]).toContain("#3")
    })

    test("#when D's platform run is green #then it covers C and nothing is reverted", () => {
      const { git, github, calls } = fakes({
        history: chain,
        runs: light,
        platformRuns: [run("d", "success"), run("c", "cancelled"), run("g", "success")],
      })
      expect(
        reconcileAutoRevert({ trigger: platformGreenOfG, baseHead: "HEAD", git, github }).map((o) => o.action),
      ).toEqual(["skipped"])
      expect(calls.reverted).toEqual([])
    })
  })

  test("#when no dev head is red #then it touches nothing", () => {
    const { git, github, calls } = fakes({ history, runs: [run("b", "success"), run("a", "success")] })
    expect(
      reconcileAutoRevert({ trigger: platformGreenOfG, baseHead: "HEAD", git, github }).map((o) => o.action),
    ).toEqual(["skipped"])
    expect([calls.reverted, calls.comments]).toEqual([[], []])
  })
})
