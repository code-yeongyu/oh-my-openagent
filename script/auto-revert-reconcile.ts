// What one auto-revert.yml invocation judges (#16565 review). Every completion of a dev CI or CI platform run starts
// one invocation, and all of them share one concurrency group so two never race to open the same revert; GitHub then
// keeps only the newest pending invocation and replaces the older one. A completion's own run is therefore no guide to
// what still needs judging: a green ancestor that would settle a deferred red head can be replaced by an unrelated
// completion of the other workflow. So every invocation re-reads both workflows' dev histories and judges each red head
// newer than that workflow's last full green, and a replaced invocation always leaves a survivor that does the same.
import { type CiRun, type Commit, type JudgedWorkflow } from "./auto-revert-culprit.ts"
import { describeFailures, earlierFailure } from "./auto-revert-repeat.ts"
import { type GitHubPort, type GitPort, type Outcome, runAutoRevert, type TriggerRun } from "./auto-revert.ts"

const JUDGED: readonly JudgedWorkflow[] = ["ci.yml", "ci-platform.yml"]
const HISTORY_LIMIT = 200

// Red heads of `workflow` on dev newer than its last head whose run succeeded with its own legs, oldest first.
function redHeadsSinceGreen(
  history: readonly Commit[],
  runs: readonly CiRun[],
  isGreen: (run: CiRun) => boolean,
): readonly { readonly sha: string; readonly runId: number }[] {
  const of = (sha: string) => runs.filter((run) => run.headSha === sha)
  const lastGreen = history.findIndex((commit) => of(commit.sha).some(isGreen))
  const window = lastGreen === -1 ? history : history.slice(0, lastGreen)
  return window
    .flatMap((commit) => {
      const own = of(commit.sha)
      const red = own.find((run) => run.conclusion === "failure")
      return red !== undefined && !own.some((run) => run.conclusion === "success")
        ? [{ sha: commit.sha, runId: red.id }]
        : []
    })
    .reverse()
}

export function reconcileAutoRevert(input: {
  /** The completion that started this invocation; only its run URL is reused, to name the red runs it judges. */
  readonly trigger: TriggerRun
  readonly baseHead: string
  readonly git: GitPort
  readonly github: GitHubPort
}): readonly Outcome[] {
  const { trigger, baseHead, git, github } = input
  const history = git.firstParentHistory(baseHead, HISTORY_LIMIT)
  // A revert pushed for one red head is the revert of every later red head with the same culprit.
  const pushed = new Set<string>()
  // Several red heads can wait for the same first red run.
  const rerun = new Map<number, boolean>()
  const once: { git: GitPort; github: GitHubPort } = {
    git: { ...git, push: (branch) => (pushed.add(branch), git.push(branch)) },
    github: {
      ...github,
      branchExists: (branch) => pushed.has(branch) || github.branchExists(branch),
      rerunFailedJobs: (run, attempt) => {
        const started = rerun.get(run) ?? github.rerunFailedJobs(run, attempt)
        rerun.set(run, started)
        return started
      },
    },
  }
  const outcomes: Outcome[] = []
  for (const workflow of JUDGED) {
    const runs = github.pushRuns(workflow)
    const isGreen = (run: CiRun) => run.conclusion === "success" && github.legsRan(run, workflow)
    // Named by every invocation until a newer head is green, so a replaced invocation does not hide it.
    const lastGreen = history
      .flatMap((commit) => runs.filter((run) => run.headSha === commit.sha && isGreen(run)))
      .at(0)
    const flake = lastGreen && earlierFailure(lastGreen.attempt, (attempt) => github.failedJobs(lastGreen.id, attempt))
    if (lastGreen !== undefined && flake !== undefined) {
      outcomes.push({
        action: "cleared",
        reason: `run ${lastGreen.id} at ${lastGreen.headSha.slice(0, 10)} is green in attempt ${lastGreen.attempt}; attempt ${flake.attempt} failed in ${describeFailures(flake.jobs)}`,
      })
    }
    for (const red of redHeadsSinceGreen(history, runs, isGreen)) {
      const redRun: TriggerRun = {
        id: red.runId,
        headSha: red.sha,
        url: trigger.url.replace(/\/runs\/\d+/, `/runs/${red.runId}`),
        conclusion: "failure",
      }
      outcomes.push(runAutoRevert({ trigger: redRun, workflow, baseHead, ...once }))
    }
  }
  return outcomes.length > 0
    ? outcomes
    : [{ action: "skipped", reason: "no red dev head newer than the last full green of ci.yml or ci-platform.yml" }]
}
