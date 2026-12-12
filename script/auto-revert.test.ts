/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import {
  type CiRun,
  type Commit,
  isRevert,
  judgedWorkflow,
  requiredLegsRan,
  selectCulprit,
} from "./auto-revert-culprit.ts"
import { type GitHubPort, type GitPort, runAutoRevert } from "./auto-revert.ts"

// dev's first-parent chain, newest first. m<n> are PR merges, d<n> direct pushes.
const sha = (name: string) => name.padEnd(40, "0")
const merge = (
  name: string,
  pr: number,
  branch = `code-yeongyu/feature-${pr}`,
  prTitle = `feat: change ${pr}`,
): Commit => ({
  sha: sha(name),
  parents: [sha(`${name}p`), sha(`${name}s`)],
  message: `Merge pull request #${pr} from ${branch}\n\n${prTitle}`,
})
const direct = (name: string): Commit => ({ sha: sha(name), parents: [sha(`${name}p`)], message: `chore: ${name}` })
let runIds = 0
const run = (name: string, conclusion: string, matrix = true): CiRun => ({
  id: matrix ? ++runIds : -++runIds,
  headSha: sha(name),
  conclusion,
})
// A run with a negative id stands for one whose macOS/Windows legs did not run.
const legsRan = (candidate: CiRun) => candidate.id > 0

describe("#given a red push run on dev", () => {
  test("#when exactly one merge landed since the last green head #then that merge is the culprit", () => {
    const history = [merge("a1", 11), merge("a2", 12), direct("a3")]
    const verdict = selectCulprit({
      redHead: sha("a1"),
      runs: [run("a1", "failure"), run("a2", "success")],
      history,
      legsRan,
    })
    expect(verdict).toMatchObject({
      kind: "culprit",
      commit: { sha: sha("a1") },
      lastGreen: sha("a2"),
      firstRed: sha("a1"),
    })
    if (verdict.kind === "culprit") expect(verdict.reason).toStartWith("the only merge")
  })

  test("#when several merges landed in the red range (runs collapsed) #then the newest is picked and the reason names all", () => {
    const history = [merge("b1", 21), merge("b2", 22), merge("b3", 23), merge("b4", 24)]
    const verdict = selectCulprit({
      redHead: sha("b1"),
      // b2 and b3 never got a run of their own (GitHub keeps only the newest pending push run).
      runs: [run("b1", "failure"), run("b4", "success")],
      history,
      legsRan,
    })
    expect(verdict).toMatchObject({ kind: "culprit", commit: { sha: sha("b1") } })
    if (verdict.kind !== "culprit") throw new Error("expected a culprit")
    expect(verdict.candidates.map((commit) => commit.sha)).toEqual([sha("b1"), sha("b2"), sha("b3")])
    expect(verdict.reason).toContain("the newest of 3 merges")
    expect(verdict.reason).toContain("#21, #22, #23")
  })

  test("#when dev has stayed red across later merges #then the culprit is the merge at the FIRST red head, not the trigger", () => {
    const history = [merge("c1", 31), merge("c2", 32), merge("c3", 33), merge("c4", 34)]
    const verdict = selectCulprit({
      redHead: sha("c1"),
      runs: [run("c1", "failure"), run("c2", "failure"), run("c3", "failure"), run("c4", "success")],
      history,
      legsRan,
    })
    expect(verdict).toMatchObject({ kind: "culprit", commit: { sha: sha("c3") }, firstRed: sha("c3") })
    if (verdict.kind === "culprit") expect(verdict.candidates).toHaveLength(1)
  })

  test("#when cancelled and skipped runs sit in the range #then they count as neither green nor red", () => {
    const history = [merge("d1", 41), merge("d2", 42), merge("d3", 43)]
    const verdict = selectCulprit({
      redHead: sha("d1"),
      runs: [run("d1", "failure"), run("d2", "cancelled"), run("d3", "success")],
      history,
      legsRan,
    })
    expect(verdict).toMatchObject({ kind: "culprit", commit: { sha: sha("d1") } })
    if (verdict.kind === "culprit")
      expect(verdict.candidates.map((commit) => commit.sha)).toEqual([sha("d1"), sha("d2")])
  })

  test("#when the newer green runs skipped macOS/Windows #then the range reaches back to the last full-matrix green", () => {
    const history = [merge("k1", 91), merge("k2", 92), merge("k3", 93)]
    const verdict = selectCulprit({
      redHead: sha("k1"),
      runs: [run("k1", "failure"), run("k2", "success", false), run("k3", "success")],
      history,
      legsRan,
    })
    expect(verdict).toMatchObject({ kind: "culprit", commit: { sha: sha("k1") }, lastGreen: sha("k3") })
    if (verdict.kind === "culprit")
      expect(verdict.candidates.map((commit) => commit.sha)).toEqual([sha("k1"), sha("k2")])
  })

  test.each([
    {
      name: "every earlier green run skipped macOS/Windows (the first full-matrix push after the switch)",
      runs: [run("e1", "failure"), run("e2", "success", false)],
      history: [merge("e1", 51), merge("e2", 52)],
      reason: "no green full-matrix push run",
    },
    {
      name: "a rerun of the red head went green",
      runs: [run("e1", "failure"), run("e1", "success"), run("e2", "success")],
      history: [merge("e1", 51), merge("e2", 52)],
      reason: "not reproducible",
    },
    {
      name: "no green head in the window",
      runs: [run("e1", "failure"), run("e2", "failure")],
      history: [merge("e1", 51), merge("e2", 52)],
      reason: "no green full-matrix push run",
    },
    {
      name: "only direct pushes in the range",
      runs: [run("e1", "failure"), run("e3", "success")],
      history: [direct("e1"), direct("e2"), merge("e3", 53)],
      reason: "no merge commit",
    },
    {
      name: "the history does not start at the red head",
      runs: [run("e1", "failure")],
      history: [merge("e2", 52)],
      reason: "does not start at the red head",
    },
  ])("#when $name #then no culprit is chosen", ({ runs, history, reason }) => {
    const verdict = selectCulprit({ redHead: sha("e1"), runs, history, legsRan })
    expect(verdict.kind).toBe("none")
    expect(verdict.reason).toContain(reason)
  })
})

describe("#given a candidate culprit that is itself a revert", () => {
  test.each([
    ["this workflow's own branch", merge("f1", 61, `code-yeongyu/auto-revert/${sha("x")}`)],
    ["GitHub's Revert button branch", merge("f2", 62, "code-yeongyu/revert-60-feature")],
    ["a revert title on any branch", merge("f3", 63, "someone/fix", 'Revert "feat: thing"')],
    [
      "a plain git revert commit",
      { sha: sha("f4"), parents: [sha("f4p")], message: 'Revert "feat: thing"\n\nThis reverts commit abc.' },
    ],
  ])("#when it comes from %s #then it is recognized", (_name, commit) => {
    expect(isRevert(commit)).toBe(true)
  })

  test("#when it is an ordinary feature merge #then it is not a revert", () => {
    expect(isRevert(merge("f5", 65))).toBe(false)
  })
})

type Calls = {
  comments: [number, string][]
  opened: string[]
  autoMerged: number[]
  pushed: string[]
  reverted: string[]
}

function fakes(options: {
  readonly history: readonly Commit[]
  readonly runs: readonly CiRun[]
  readonly existingPr?: boolean
  readonly existingBranch?: boolean
  readonly alreadyReverted?: boolean
  readonly revertApplies?: boolean
}): { git: GitPort; github: GitHubPort; calls: Calls } {
  const calls: Calls = { comments: [], opened: [], autoMerged: [], pushed: [], reverted: [] }
  const git: GitPort = {
    firstParentHistory: () => options.history,
    alreadyReverted: () => options.alreadyReverted ?? false,
    createRevert: (target, branch) => {
      calls.reverted.push(`${target}->${branch}`)
      return options.revertApplies ?? true
    },
    push: (branch) => {
      calls.pushed.push(branch)
    },
  }
  const github: GitHubPort = {
    pushRuns: () => options.runs,
    legsRan,
    branchExists: () => options.existingBranch ?? false,
    pullRequestsFrom: (branch) =>
      options.existingPr ? [{ number: 900, url: `https://example.test/pull/900#${branch}` }] : [],
    openPullRequest: ({ head, title }) => {
      calls.opened.push(`${head}|${title}`)
      return { number: 901, url: "https://example.test/pull/901" }
    },
    enableAutoMerge: (pr) => {
      calls.autoMerged.push(pr)
    },
    comment: (pr, body) => {
      calls.comments.push([pr, body])
    },
  }
  return { git, github, calls }
}

const redRun = { id: 7, headSha: sha("g1"), url: "https://example.test/runs/7", conclusion: "failure" as const }
const redHistory = [merge("g1", 71), merge("g2", 72)]
const redRuns = [run("g1", "failure"), run("g2", "success")]

describe("#given the auto-revert driver", () => {
  test("#when a culprit is found #then it opens one revert PR, enables auto-merge and comments on the culprit PR", () => {
    const { git, github, calls } = fakes({ history: redHistory, runs: redRuns })
    const outcome = runAutoRevert({ baseHead: "HEAD", trigger: redRun, git, github })
    expect(outcome).toMatchObject({ action: "opened", culprit: sha("g1"), pr: 901 })
    expect(calls.reverted).toEqual([`${sha("g1")}->auto-revert/${sha("g1")}`])
    expect(calls.pushed).toEqual([`auto-revert/${sha("g1")}`])
    expect(calls.opened).toEqual([`auto-revert/${sha("g1")}|Revert "feat: change 71"`])
    expect(calls.autoMerged).toEqual([901])
    expect(calls.comments).toHaveLength(1)
    expect(calls.comments[0]?.[0]).toBe(71)
    expect(calls.comments[0]?.[1]).toContain("https://example.test/pull/901")
    expect(calls.comments[0]?.[1]).toContain("https://example.test/runs/7")
  })

  test.each([
    ["a revert PR already exists for the culprit", { existingPr: true }, "already has the revert PR"],
    ["the revert branch already exists", { existingBranch: true }, "already exists"],
    ["dev already carries a revert of the culprit", { alreadyReverted: true }, "already reverted"],
  ])("#when %s #then it does nothing (idempotent)", (_name, extra, reason) => {
    const { git, github, calls } = fakes({ history: redHistory, runs: redRuns, ...extra })
    const outcome = runAutoRevert({ baseHead: "HEAD", trigger: redRun, git, github })
    expect(outcome.action).toBe("skipped")
    expect(outcome.reason).toContain(reason)
    expect([calls.reverted, calls.pushed, calls.opened, calls.autoMerged, calls.comments]).toEqual([[], [], [], [], []])
  })

  test("#when the culprit is a revert #then it is never reverted", () => {
    const history = [
      merge("h1", 81, `code-yeongyu/auto-revert/${sha("g1")}`, 'Revert "feat: change 71"'),
      merge("h2", 82),
    ]
    const { git, github, calls } = fakes({ history, runs: [run("h1", "failure"), run("h2", "success")] })
    const outcome = runAutoRevert({ baseHead: "HEAD", trigger: { ...redRun, headSha: sha("h1") }, git, github })
    expect(outcome.action).toBe("skipped")
    expect(outcome.reason).toContain("never reverted")
    expect(calls.reverted).toEqual([])
  })

  test("#when the revert does not apply cleanly #then it pushes nothing and tells the culprit PR", () => {
    const { git, github, calls } = fakes({ history: redHistory, runs: redRuns, revertApplies: false })
    const outcome = runAutoRevert({ baseHead: "HEAD", trigger: redRun, git, github })
    expect(outcome.action).toBe("conflict")
    expect(calls.pushed).toEqual([])
    expect(calls.opened).toEqual([])
    expect(calls.comments.map(([pr]) => pr)).toEqual([71])
    expect(calls.comments[0]?.[1]).toContain("does not apply cleanly")
  })

  test("#when no culprit can be chosen #then it touches nothing", () => {
    const { git, github, calls } = fakes({ history: redHistory, runs: [run("g1", "failure")] })
    expect(runAutoRevert({ baseHead: "HEAD", trigger: redRun, git, github }).action).toBe("skipped")
    expect(calls.comments).toEqual([])
  })
})

// First-parent B -> A -> G (#16565 review): per-commit runs finish out of order, so B can go red while A, whose change
// B inherits, is still running. A's run is unknown, not absent: blaming B then would revert an innocent merge.
describe("#given a red descendant whose ancestor's run has not finished", () => {
  const history = [merge("p1", 91), merge("p2", 92), merge("p3", 93)]
  const B = { id: 61, headSha: sha("p1"), url: "https://example.test/runs/61" }

  test("#when culprit selection runs #then it defers, naming the unfinished ancestor", () => {
    const verdict = selectCulprit({
      redHead: sha("p1"),
      runs: [run("p1", "failure"), run("p2", "pending"), run("p3", "success")],
      history,
      legsRan,
    })
    expect(verdict).toMatchObject({ kind: "deferred", pending: sha("p2") })
  })

  test("#when the red B triggers the driver while A is still running #then nothing is reverted, opened or commented", () => {
    const { git, github, calls } = fakes({
      history,
      runs: [run("p1", "failure"), run("p2", "pending"), run("p3", "success")],
    })
    const outcome = runAutoRevert({ baseHead: "HEAD", trigger: { ...B, conclusion: "failure" }, git, github })
    expect(outcome.action).toBe("deferred")
    expect([calls.reverted, calls.pushed, calls.opened, calls.autoMerged, calls.comments]).toEqual([[], [], [], [], []])
  })

  test("#when A later finishes red #then its own trigger names A, not B", () => {
    const { git, github } = fakes({
      history: history.slice(1),
      runs: [run("p1", "failure"), run("p2", "failure"), run("p3", "success")],
    })
    const outcome = runAutoRevert({
      baseHead: "HEAD",
      trigger: { id: 62, headSha: sha("p2"), url: "https://example.test/runs/62", conclusion: "failure" },
      git,
      github,
    })
    expect(outcome).toMatchObject({ action: "opened", culprit: sha("p2") })
  })

  test("#when A later finishes green #then its trigger re-judges B and names B", () => {
    const { git, github, calls } = fakes({
      history,
      runs: [run("p1", "failure"), run("p2", "success"), run("p3", "success")],
    })
    const outcome = runAutoRevert({
      baseHead: "HEAD",
      trigger: { id: 62, headSha: sha("p2"), url: "https://example.test/runs/62", conclusion: "success" },
      git,
      github,
    })
    expect(outcome).toMatchObject({ action: "opened", culprit: sha("p1") })
    expect(calls.comments[0]?.[1]).toContain(`run ${github.pushRuns()[0]?.id}`)
  })

  test("#when a green run has no red head after it #then it touches nothing", () => {
    const { git, github, calls } = fakes({ history, runs: [run("p1", "success"), run("p2", "success")] })
    const outcome = runAutoRevert({
      baseHead: "HEAD",
      trigger: { id: 62, headSha: sha("p2"), url: "https://example.test/runs/62", conclusion: "success" },
      git,
      github,
    })
    expect(outcome.action).toBe("skipped")
    expect([calls.reverted, calls.opened, calls.comments]).toEqual([[], [], []])
  })
})

describe("#given the workflow of a red dev run (#10362)", () => {
  const linux = { name: "test-linux (root 1/2)", labels: ["ubuntu-26.04"] }
  const macos = { name: "platform / macos-combined-1", labels: ["macos-latest"] }
  const windows = { name: "platform / test-windows-1 (root)", labels: ["windows-latest"] }

  test("#when it is ci.yml #then a head is judged once its Linux test legs succeeded", () => {
    expect(requiredLegsRan("ci.yml", [linux])).toBe(true)
    expect(requiredLegsRan("ci.yml", [{ name: "typecheck", labels: ["ubuntu-26.04"] }])).toBe(false)
  })

  test("#when it is ci-platform.yml #then a head is judged only once macOS and Windows both succeeded", () => {
    expect(requiredLegsRan("ci-platform.yml", [linux, macos, windows])).toBe(true)
    expect(requiredLegsRan("ci-platform.yml", [linux, macos])).toBe(false)
  })

  test("#when the run path names another workflow #then auto-revert does not judge it", () => {
    expect(judgedWorkflow(".github/workflows/ci-platform.yml")).toBe("ci-platform.yml")
    expect(judgedWorkflow(".github/workflows/ci.yml")).toBe("ci.yml")
    expect(judgedWorkflow(".github/workflows/publish.yml")).toBeUndefined()
  })
})
