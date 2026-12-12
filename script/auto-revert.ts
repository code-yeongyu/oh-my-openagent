#!/usr/bin/env bun
// auto-revert.yml's driver (#16077): a red dev push run of ci.yml (Linux, every commit) or
// ci-platform.yml (all OSes, newest commit; #10362) opens a revert PR for the merge that turned dev
// red, comments on that merge's PR and enables auto-merge, so the revert lands once its own PR CI is green.
// Idempotent (one revert branch per culprit; an existing branch, PR or revert commit stops it) and never reverts a
// revert. Git and GitHub sit behind ports so the decisions are tested with fakes (script/auto-revert.test.ts).
import { execFileSync } from "node:child_process"
import { appendFileSync } from "node:fs"
import {
  type CiRun,
  type Commit,
  isRevert,
  type JudgedWorkflow,
  judgedWorkflow,
  mergedPullRequest,
  redDescendant,
  requiredLegsRan,
  revertBranch,
  selectCulprit,
} from "./auto-revert-culprit.ts"
import { reconcileAutoRevert } from "./auto-revert-reconcile.ts"

/** The completed dev push run that triggered auto-revert: a red one is judged, a green one re-judges a red descendant. */
export type TriggerRun = {
  readonly id: number
  readonly headSha: string
  readonly url: string
  readonly conclusion: "failure" | "success"
}

export type GitPort = {
  /** First-parent commits from `head` backwards, newest first, at most `limit`. */
  readonly firstParentHistory: (head: string, limit: number) => readonly Commit[]
  /** True when the base branch already carries a commit that says it reverts `sha`. */
  readonly alreadyReverted: (sha: string) => boolean
  /** Creates `branch` at the base tip with `git revert -m 1 <sha>`; false when the revert does not apply cleanly. */
  readonly createRevert: (sha: string, branch: string) => boolean
  readonly push: (branch: string) => void
}

export type GitHubPort = {
  /** Every push run of `workflow` on the base branch, finished or not (an unfinished one has conclusion "pending"). */
  readonly pushRuns: (workflow: JudgedWorkflow) => readonly CiRun[]
  /** True when the run's successful jobs include the legs `workflow` judges (`requiredLegsRan`). */
  readonly legsRan: (run: CiRun, workflow: JudgedWorkflow) => boolean
  /** True when PR `pr` already has a comment containing `marker`. */
  readonly commented: (pr: number, marker: string) => boolean
  readonly branchExists: (branch: string) => boolean
  /** PRs of any state whose head is `branch`. */
  readonly pullRequestsFrom: (branch: string) => readonly { readonly number: number; readonly url: string }[]
  readonly openPullRequest: (input: { readonly head: string; readonly title: string; readonly body: string }) => {
    readonly number: number
    readonly url: string
  }
  readonly enableAutoMerge: (pr: number) => void
  readonly comment: (pr: number, body: string) => void
}

export type Outcome =
  | { readonly action: "skipped"; readonly reason: string }
  | { readonly action: "deferred"; readonly reason: string }
  | { readonly action: "conflict"; readonly culprit: string; readonly reason: string }
  | {
      readonly action: "opened"
      readonly culprit: string
      readonly pr: number
      readonly url: string
      readonly reason: string
    }

const HISTORY_LIMIT = 200

function title(commit: Commit): string {
  const lines = commit.message.split("\n").map((line) => line.trim())
  const pr = mergedPullRequest(commit)
  const prTitle = pr === undefined ? undefined : lines.slice(1).find((line) => line.length > 0)
  return prTitle ?? lines[0] ?? commit.sha
}

// What a green head proves in each chain (#16412): a dev push's ci.yml run is the light set, so a revert never claims
// tests passed at a commit where none ran.
const GREEN_MEANS: Readonly<Record<JudgedWorkflow, string>> = {
  "ci.yml":
    "ci.yml's light set (Lint ratchet, typecheck, build) passed at that commit; no Linux tests ran there on dev",
  "ci-platform.yml": "ci-platform.yml's full run (every leg, Linux tests, macOS and Windows) passed at that commit",
}

export function runAutoRevert(input: {
  readonly trigger: TriggerRun
  /** The CI workflow whose runs judge this head: ci.yml (Linux legs) or ci-platform.yml (all legs). */
  readonly workflow: JudgedWorkflow
  /** The base branch tip (dev), whose history a green trigger searches for a red descendant. */
  readonly baseHead: string
  readonly git: GitPort
  readonly github: GitHubPort
}): Outcome {
  const { trigger, workflow, git, github } = input
  const runs = github.pushRuns(workflow)
  let redHead = trigger.headSha
  let redRunId = trigger.id
  if (trigger.conclusion === "success") {
    const red = redDescendant(trigger.headSha, runs, git.firstParentHistory(input.baseHead, HISTORY_LIMIT))
    if (red === undefined)
      return { action: "skipped", reason: `no red head newer than green ${trigger.headSha.slice(0, 10)}` }
    redHead = red
    redRunId = runs.find((run) => run.headSha === red && run.conclusion === "failure")?.id ?? trigger.id
  }
  const redRun = { id: redRunId, headSha: redHead, url: trigger.url.replace(/\/runs\/\d+/, `/runs/${redRunId}`) }
  const verdict = selectCulprit({
    redHead,
    runs,
    history: git.firstParentHistory(redHead, HISTORY_LIMIT),
    legsRan: (run) => github.legsRan(run, workflow),
  })
  if (verdict.kind === "none") return { action: "skipped", reason: verdict.reason }
  if (verdict.kind === "deferred") return { action: "deferred", reason: verdict.reason }
  const culprit = verdict.commit
  const pr = mergedPullRequest(culprit)
  const label = pr === undefined ? culprit.sha.slice(0, 10) : `#${pr}`
  if (isRevert(culprit)) {
    return { action: "skipped", reason: `the culprit ${label} is itself a revert; a revert is never reverted` }
  }
  const branch = revertBranch(culprit.sha)
  const existing = github.pullRequestsFrom(branch)[0]
  if (existing !== undefined) {
    return { action: "skipped", reason: `${label} already has the revert PR ${existing.url}` }
  }
  if (github.branchExists(branch)) return { action: "skipped", reason: `the branch ${branch} already exists` }
  if (git.alreadyReverted(culprit.sha)) return { action: "skipped", reason: `${label} is already reverted on dev` }

  const context = [
    `CI on \`dev\` went red in [run ${redRun.id}](${redRun.url}) at \`${redRun.headSha.slice(0, 10)}\`.`,
    `Culprit: ${label} (\`${culprit.sha.slice(0, 10)}\`), ${verdict.reason}.`,
    `Green here means ${GREEN_MEANS[workflow]}.`,
  ].join("\n")
  if (!git.createRevert(culprit.sha, branch)) {
    const reason = `git revert -m 1 ${culprit.sha.slice(0, 10)} does not apply cleanly on dev`
    // Every invocation re-judges every red head (auto-revert-reconcile.ts), so the conflict note is posted once per culprit.
    const marker = `<!-- auto-revert:${culprit.sha} -->`
    if (pr !== undefined && !github.commented(pr, marker)) {
      github.comment(
        pr,
        `${context}\n\nAuto-revert could not open a revert PR: ${reason}. Please fix forward or revert by hand.\n${marker}`,
      )
    }
    return { action: "conflict", culprit: culprit.sha, reason }
  }
  git.push(branch)
  const opened = github.openPullRequest({
    head: branch,
    title: `Revert "${title(culprit)}"`,
    body: [
      context,
      "",
      `This reverts merge commit ${culprit.sha} (\`git revert -m 1\`). It merges by itself once its own PR CI is green.`,
      "To land the change again, open a new PR that carries the fix.",
      "",
      "Opened by auto-revert.yml (#16077).",
    ].join("\n"),
  })
  github.enableAutoMerge(opened.number)
  if (pr !== undefined) {
    github.comment(
      pr,
      `${context}\n\nThe revert PR ${opened.url} merges once its PR CI is green. Please reopen this change with a fix in a new PR.`,
    )
  }
  return { action: "opened", culprit: culprit.sha, pr: opened.number, url: opened.url, reason: verdict.reason }
}

// The real ports: git in the checked-out repository, GitHub through the gh CLI with the bot token in GH_TOKEN.
function sh(command: string, args: readonly string[], options: { readonly input?: string } = {}): string {
  return execFileSync(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, input: options.input })
}

function succeeds(command: string, args: readonly string[]): boolean {
  try {
    execFileSync(command, args, { stdio: "ignore" })
    return true
  } catch {
    return false
  }
}

function realGit(base: string): GitPort {
  return {
    firstParentHistory: (head, limit) =>
      sh("git", ["log", "--first-parent", `-n${limit}`, "--format=%H %P%x1f%B%x1e", head])
        .split("\x1e")
        .map((record) => record.replace(/^\n/, ""))
        .filter((record) => record.length > 0)
        .map((record) => {
          const [ids = "", message = ""] = record.split("\x1f")
          const [sha = "", ...parents] = ids.trim().split(" ")
          return { sha, parents, message: message.trim() }
        }),
    alreadyReverted: (sha) =>
      sh("git", [
        "log",
        "--format=%H",
        "-n1",
        "--fixed-strings",
        `--grep=This reverts commit ${sha}`,
        `origin/${base}`,
      ]).trim().length > 0,
    createRevert: (sha, branch) => {
      sh("git", ["switch", "--create", branch, `origin/${base}`])
      if (succeeds("git", ["revert", "-m", "1", "--no-edit", sha])) return true
      succeeds("git", ["revert", "--abort"])
      return false
    },
    push: (branch) => {
      sh("git", ["push", "origin", `HEAD:refs/heads/${branch}`])
    },
  }
}

function realGitHub(repo: string, base: string): GitHubPort {
  return {
    pushRuns: (workflow) =>
      JSON.parse(
        sh("gh", [
          "api",
          "--method",
          "GET",
          `repos/${repo}/actions/workflows/${workflow}/runs`,
          "-f",
          `branch=${base}`,
          "-f",
          "event=push",
          "-f",
          "per_page=100",
          "--jq",
          '[.workflow_runs[] | {id: .id, headSha: .head_sha, conclusion: (.conclusion // "pending")}]',
        ]),
      ),
    legsRan: (run, workflow) => {
      const jobs = sh("gh", [
        "api",
        "--paginate",
        `repos/${repo}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`,
        "--jq",
        '.jobs[] | select(.conclusion == "success") | {name, labels} | @json',
      ])
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line))
      return requiredLegsRan(workflow, jobs)
    },
    branchExists: (branch) => succeeds("gh", ["api", `repos/${repo}/git/ref/heads/${branch}`]),
    pullRequestsFrom: (branch) =>
      JSON.parse(sh("gh", ["pr", "list", "--repo", repo, "--head", branch, "--state", "all", "--json", "number,url"])),
    openPullRequest: ({ head, title, body }) => {
      const url = sh(
        "gh",
        ["pr", "create", "--repo", repo, "--base", base, "--head", head, "--title", title, "--body-file", "-"],
        {
          input: body,
        },
      ).trim()
      const number = Number(url.slice(url.lastIndexOf("/") + 1))
      return { number, url }
    },
    enableAutoMerge: (pr) => {
      sh("gh", ["pr", "merge", String(pr), "--repo", repo, "--auto", "--merge"])
    },
    commented: (pr, marker) =>
      sh("gh", ["api", "--paginate", `repos/${repo}/issues/${pr}/comments`, "--jq", ".[].body"]).includes(marker),
    comment: (pr, body) => {
      sh("gh", ["pr", "comment", String(pr), "--repo", repo, "--body-file", "-"], { input: body })
    },
  }
}

function required(name: string): string {
  const value = process.env[name]
  if (value === undefined || value.length === 0) throw new Error(`${name} is required`)
  return value
}

if (import.meta.main) {
  const repo = required("GITHUB_REPOSITORY")
  const base = process.env["AUTO_REVERT_BASE"] ?? "dev"
  const conclusion = required("RED_RUN_CONCLUSION")
  if (conclusion !== "failure" && conclusion !== "success")
    throw new Error(`auto-revert judges failure or success, not ${conclusion}`)
  const trigger: TriggerRun = {
    id: Number(required("RED_RUN_ID")),
    headSha: required("RED_HEAD_SHA"),
    url: required("RED_RUN_URL"),
    conclusion,
  }
  const workflowPath = required("RED_WORKFLOW_PATH")
  if (judgedWorkflow(workflowPath) === undefined) throw new Error(`auto-revert does not judge ${workflowPath}`)
  const outcomes = reconcileAutoRevert({
    trigger,
    baseHead: "HEAD",
    git: realGit(base),
    github: realGitHub(repo, base),
  })
  for (const outcome of outcomes) {
    console.log(
      outcome.action === "opened"
        ? `Opened ${outcome.url} reverting ${outcome.culprit}: ${outcome.reason}.`
        : outcome.action === "conflict"
          ? `::error title=auto-revert conflict::${outcome.reason}.`
          : `::notice title=auto-revert ${outcome.action}::${outcome.reason}.`,
    )
  }
  const summary = process.env["GITHUB_STEP_SUMMARY"]
  if (summary)
    appendFileSync(
      summary,
      `## Auto-revert\n\n- Trigger run: ${trigger.url} (${trigger.conclusion})\n${outcomes.map((outcome) => `- ${outcome.action}: ${outcome.reason}`).join("\n")}\n`,
    )
  if (outcomes.some((outcome) => outcome.action === "conflict")) process.exitCode = 1
}
