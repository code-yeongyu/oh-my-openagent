// Culprit selection for auto-revert.yml (#16077): when a push run of ci.yml on dev ends red, find the merge that
// turned dev red. Pure: the caller passes the completed push runs and the first-parent history, so every rule here is
// tested with fixtures and no network.

export type CiRun = {
  readonly id: number
  readonly headSha: string
  readonly conclusion: string
}

export type Commit = {
  readonly sha: string
  readonly parents: readonly string[]
  /** The full commit message; for a GitHub merge commit the first line names the PR and branch, the next the title. */
  readonly message: string
}

export type CulpritVerdict =
  | {
      readonly kind: "culprit"
      readonly commit: Commit
      readonly lastGreen: string
      readonly firstRed: string
      /** Every merge between the last green head and the first red head, newest first. */
      readonly candidates: readonly Commit[]
      readonly reason: string
    }
  | { readonly kind: "none"; readonly reason: string }

const prMergeSubject = /^Merge pull request #(\d+) from (\S+)/

function runsByHead(runs: readonly CiRun[]): Map<string, CiRun[]> {
  const byHead = new Map<string, CiRun[]>()
  for (const run of runs) byHead.set(run.headSha, [...(byHead.get(run.headSha) ?? []), run])
  return byHead
}

const short = (sha: string) => sha.slice(0, 10)

/**
 * The culprit of the red run at `history[0]`: the first red head after the last green head on dev's first-parent
 * chain bounds a range of merges. One merge in that range is the culprit; with several, the newest one is picked and
 * the reason says so. `history` is newest first and starts at the red run's head.
 *
 * A head is green only when a run of it succeeded AND ran the legs its workflow judges (`legsRan`, asked lazily, newest
 * first; see `requiredLegsRan`): a run that skipped them (a web-only change, a generated release merge) proves nothing
 * about the legs a red run failed on, so it never bounds the range.
 */
export function selectCulprit(input: {
  readonly redHead: string
  readonly runs: readonly CiRun[]
  readonly history: readonly Commit[]
  readonly legsRan: (run: CiRun) => boolean
}): CulpritVerdict {
  const { redHead, runs, history, legsRan } = input
  if (history[0]?.sha !== redHead) {
    return { kind: "none", reason: `the history does not start at the red head ${short(redHead)}` }
  }
  const byHead = runsByHead(runs)
  const runsOf = (sha: string) => byHead.get(sha) ?? []
  // One head can have several runs (a rerun, a re-dispatch): any green run means the head is green, so a flaky red
  // that a rerun cleared never reverts anything. Cancelled and skipped runs prove nothing either way.
  if (runsOf(redHead).some((run) => run.conclusion === "success")) {
    return { kind: "none", reason: `another run of ${short(redHead)} is green, so the red run was not reproducible` }
  }
  const isRed = (sha: string) =>
    runsOf(sha).some((run) => run.conclusion === "failure") && !runsOf(sha).some((run) => run.conclusion === "success")
  const lastGreenIndex = history.findIndex((commit) =>
    runsOf(commit.sha).some((run) => run.conclusion === "success" && legsRan(run)),
  )
  if (lastGreenIndex === -1) {
    return {
      kind: "none",
      reason: `no green full-matrix push run in the last ${history.length} first-parent commits, so the red range has no start`,
    }
  }
  let firstRedIndex = -1
  for (let index = lastGreenIndex - 1; index >= 0; index -= 1) {
    if (isRed(history[index]?.sha ?? "")) {
      firstRedIndex = index
      break
    }
  }
  // The trigger is red, so a red head exists above the last green one unless the trigger's run was not listed.
  if (firstRedIndex === -1) firstRedIndex = 0
  const lastGreen = history[lastGreenIndex]?.sha ?? ""
  const firstRed = history[firstRedIndex]?.sha ?? ""
  const candidates = history.slice(firstRedIndex, lastGreenIndex).filter((commit) => commit.parents.length >= 2)
  const culprit = candidates[0]
  if (culprit === undefined) {
    return {
      kind: "none",
      reason: `no merge commit between green ${short(lastGreen)} and first red ${short(firstRed)} (a direct push)`,
    }
  }
  const range = `between green ${short(lastGreen)} and first red ${short(firstRed)}`
  const reason =
    candidates.length === 1
      ? `the only merge ${range}`
      : `the newest of ${candidates.length} merges ${range} (${candidates.map((commit) => describe(commit)).join(", ")}); the others were not tested alone`
  return { kind: "culprit", commit: culprit, lastGreen, firstRed, candidates, reason }
}

/** The PR a GitHub merge commit lands, or undefined for a merge GitHub did not make. */
export function mergedPullRequest(commit: Commit): number | undefined {
  const match = prMergeSubject.exec(commit.message)
  return match?.[1] === undefined ? undefined : Number(match[1])
}

function describe(commit: Commit): string {
  const pr = mergedPullRequest(commit)
  return pr === undefined ? short(commit.sha) : `#${pr}`
}

/**
 * A revert is never reverted: a red run after a revert merge needs a person, not a revert of the revert. This covers
 * this workflow's own branches, GitHub's Revert button (revert-<n>-<branch>) and any PR titled the way git titles a
 * revert.
 */
export function isRevert(commit: Commit): boolean {
  const [subject = "", ...rest] = commit.message.split("\n")
  const branch = prMergeSubject.exec(subject)?.[2] ?? ""
  if (/^[^/]+\/(?:auto-revert\/|revert-\d+-)/.test(branch)) return true
  const title = rest.find((line) => line.trim().length > 0)?.trim() ?? subject
  return /^Revert "/.test(title) || /^Revert "/.test(subject)
}

export function revertBranch(culpritSha: string): string {
  return `auto-revert/${culpritSha}`
}

/** The dev workflows auto-revert judges (#10362): ci.yml runs Linux on every commit, ci-platform.yml all three OSes. */
export type JudgedWorkflow = "ci.yml" | "ci-platform.yml"

export function judgedWorkflow(path: string): JudgedWorkflow | undefined {
  const file = path.split("/").pop()
  return file === "ci.yml" || file === "ci-platform.yml" ? file : undefined
}

/** Whether a run's successful jobs include the legs its workflow judges: Linux tests, or macOS and Windows. */
export function requiredLegsRan(
  workflow: JudgedWorkflow,
  successfulJobs: readonly { readonly name: string; readonly labels: readonly string[] }[],
): boolean {
  const onLabel = (prefix: string) => successfulJobs.some((job) => job.labels.some((label) => label.startsWith(prefix)))
  if (workflow === "ci-platform.yml") return onLabel("macos") && onLabel("windows")
  return successfulJobs.some((job) => job.name.startsWith("test-linux"))
}
