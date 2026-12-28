// The auto-revert driver's git and GitHub ports as recording fakes, shared by its driver and reconciliation tests.
import type { CiRun, Commit, JudgedWorkflow } from "../auto-revert-culprit.ts"
import type { FailedJob } from "../auto-revert-repeat.ts"
import type { GitHubPort, GitPort } from "../auto-revert.ts"

export type Calls = {
  comments: [number, string][]
  opened: string[]
  autoMerged: number[]
  pushed: string[]
  reverted: string[]
  rerun: number[]
}

export function fakes(options: {
  readonly history: readonly Commit[]
  /** ci.yml push runs on dev. */
  readonly runs: readonly CiRun[]
  /** ci-platform.yml push runs on dev. */
  readonly platformRuns?: readonly CiRun[]
  readonly legsRan?: (run: CiRun, workflow: JudgedWorkflow) => boolean
  readonly existingPr?: boolean
  readonly existingBranch?: boolean
  readonly alreadyReverted?: boolean
  readonly landedReleaseTags?: Readonly<Record<string, readonly string[]>>
  readonly revertApplies?: boolean
  /** The failed jobs of a run's attempt; by default the same test fails in every attempt. */
  readonly failedJobs?: (run: number, attempt: number) => readonly FailedJob[]
  /** False when GitHub already runs, or ran, the run's second attempt. */
  readonly rerunStarts?: boolean
}): { git: GitPort; github: GitHubPort; calls: Calls } {
  const calls: Calls = { comments: [], opened: [], autoMerged: [], pushed: [], reverted: [], rerun: [] }
  const git: GitPort = {
    firstParentHistory: () => options.history,
    alreadyReverted: () => options.alreadyReverted ?? false,
    landedReleaseTags: (target) => options.landedReleaseTags?.[target] ?? [],
    createRevert: (target, branch) => {
      calls.reverted.push(`${target}->${branch}`)
      return options.revertApplies ?? true
    },
    push: (branch) => {
      calls.pushed.push(branch)
    },
  }
  const github: GitHubPort = {
    pushRuns: (workflow) => (workflow === "ci-platform.yml" ? (options.platformRuns ?? []) : options.runs),
    legsRan: options.legsRan ?? ((run) => run.id > 0),
    failedJobs: options.failedJobs ?? (() => [{ job: "test-linux", tests: ["a real defect"] }]),
    rerunFailedJobs: (run) => {
      calls.rerun.push(run)
      return options.rerunStarts ?? true
    },
    commented: (pr, marker) => calls.comments.some(([on, body]) => on === pr && body.includes(marker)),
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

