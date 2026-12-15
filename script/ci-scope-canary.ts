#!/usr/bin/env bun
// The scope canary (#16737): pull requests run the macOS and Windows legs only for a change that can behave
// differently there, and dev's platform run (ci-platform.yml, the full matrix on the newest dev commit after every
// merge) is the full run that checks that selection. When a platform run ends red on an OS, this re-classifies every
// merge in the red range (auto-revert's selectCulprit range) as its pull request was, and comments on each PR whose
// PR CI skipped that OS, and on the tracking issue, with the paths and the per-OS reason. Idempotent per merge and OS.
import { appendFileSync } from "node:fs"
import { type CiRun, type Commit, mergedPullRequest, selectCulprit } from "./auto-revert-culprit.ts"
import { realGit, realGitHub, sh } from "./auto-revert-ports.ts"
import { classifyCiMode } from "./ci-fast-path.mjs"

export type Os = "macos" | "windows"

export type ScopeMiss = {
  readonly pr: number
  readonly merge: string
  readonly os: Os
  readonly reason: string
  readonly paths: readonly string[]
}

export type CanaryPorts = {
  readonly history: (head: string) => readonly Commit[]
  readonly platformRuns: () => readonly CiRun[]
  readonly legsRan: (run: CiRun) => boolean
  /** The OS legs that failed in a run, from the runner labels of its failed jobs. */
  readonly failedOs: (runId: number) => readonly Os[]
  /** The pull-request view of one merge: its changed paths, head contents and per-file diffs against its first parent. */
  readonly change: (merge: Commit) => {
    readonly paths: readonly string[]
    readonly read: (path: string) => string | undefined
    readonly diff: (path: string) => string | undefined
  }
}

/** The merges in a red platform run's range whose pull-request CI skipped an OS that failed in that run. */
export function findScopeMisses(input: {
  readonly runId: number
  readonly headSha: string
  readonly ports: CanaryPorts
}) {
  const { runId, headSha, ports } = input
  const failed = ports.failedOs(runId)
  if (failed.length === 0) return { misses: [], note: `run ${runId} failed on no macOS or Windows leg` }
  const verdict = selectCulprit({
    redHead: headSha,
    runs: ports.platformRuns(),
    history: ports.history(headSha),
    legsRan: ports.legsRan,
  })
  if (verdict.kind !== "culprit") return { misses: [], note: verdict.reason }
  const misses: ScopeMiss[] = []
  for (const merge of verdict.candidates) {
    const pr = mergedPullRequest(merge)
    if (pr === undefined) continue
    const change = ports.change(merge)
    const mode = classifyCiMode({
      eventName: "pull_request",
      ref: `refs/pull/${pr}/merge`,
      headCommitMessage: "",
      changedPaths: change.paths,
      diffAvailable: true,
      mergeParentCount: 2,
      readChangedFile: change.read,
      readChangedDiff: change.diff,
    })
    for (const os of failed) {
      const selected = os === "macos" ? mode.macosMatrix : mode.windowsMatrix
      if (!selected) misses.push({ pr, merge: merge.sha, os, reason: mode.osReasons[os], paths: change.paths })
    }
  }
  return {
    misses,
    note: `${verdict.candidates.length} merge(s) between green ${verdict.lastGreen.slice(0, 10)} and red ${verdict.firstRed.slice(0, 10)}`,
  }
}

const OS_NAME: Readonly<Record<Os, string>> = { macos: "macOS", windows: "Windows" }

export function missComment(miss: ScopeMiss, runUrl: string): string {
  const shown = miss.paths.slice(0, 30).map((path) => `- \`${path}\``)
  if (miss.paths.length > shown.length) shown.push(`- ... and ${miss.paths.length - shown.length} more`)
  return [
    `CI scope canary (#16737): dev's platform run [failed on ${OS_NAME[miss.os]}](${runUrl}), and this PR's CI skipped the ${OS_NAME[miss.os]} legs.`,
    `Merge \`${miss.merge.slice(0, 10)}\` is in the red range. The classifier's reason for skipping: ${miss.reason}.`,
    "",
    "Changed paths:",
    ...shown,
    "",
    "If this change caused the failure, add the rule that would have selected the OS to `script/ci-platform-signals.mjs`.",
    `<!-- ci-scope-canary:${miss.merge}:${miss.os} -->`,
  ].join("\n")
}

function realPorts(repo: string): CanaryPorts {
  const git = realGit("dev")
  const github = realGitHub(repo, "dev")
  const show = (rev: string, path: string) => {
    try {
      return sh("git", ["show", `${rev}:${path}`])
    } catch {
      return undefined
    }
  }
  return {
    history: (head) => git.firstParentHistory(head, 200),
    platformRuns: () => github.pushRuns("ci-platform.yml"),
    legsRan: (run) => github.legsRan(run, "ci-platform.yml"),
    failedOs: (runId) => {
      const labels = sh("gh", [
        "api",
        "--paginate",
        `repos/${repo}/actions/runs/${runId}/jobs?filter=latest&per_page=100`,
        "--jq",
        '.jobs[] | select(.conclusion == "failure") | .labels[]',
      ])
      const os = new Set<Os>()
      for (const label of labels.split("\n")) {
        if (/macos/i.test(label)) os.add("macos")
        if (/windows/i.test(label)) os.add("windows")
      }
      return [...os]
    },
    change: (merge) => {
      const parent = merge.parents[0] ?? `${merge.sha}^1`
      const paths = sh("git", ["diff", "--name-only", "--no-renames", parent, merge.sha]).split("\n").filter(Boolean)
      return {
        paths,
        read: (path) => show(merge.sha, path),
        diff: (path) => sh("git", ["diff", "--no-color", "-U3", parent, merge.sha, "--", path]),
      }
    },
  }
}

/** Comments on any issue or pull request by number: the issue-comments API serves both. */
export type CommentPort = {
  readonly commented: (target: number, marker: string) => boolean
  readonly post: (target: number, body: string) => void
}

/** Posts each miss on its pull request and on the tracking issue, once per merge and OS; returns the summary lines. */
export function reportScopeMisses(input: {
  readonly misses: readonly ScopeMiss[]
  readonly runUrl: string
  readonly tracking: number
  readonly comments: CommentPort
}): string[] {
  const lines: string[] = []
  for (const miss of input.misses) {
    const body = missComment(miss, input.runUrl)
    const marker = `<!-- ci-scope-canary:${miss.merge}:${miss.os} -->`
    for (const target of [miss.pr, input.tracking])
      if (!input.comments.commented(target, marker)) input.comments.post(target, body)
    lines.push(`- #${miss.pr} skipped ${OS_NAME[miss.os]}: ${miss.reason}`)
  }
  return lines
}

function realComments(repo: string): CommentPort {
  return {
    commented: (target, marker) =>
      sh("gh", ["api", "--paginate", `repos/${repo}/issues/${target}/comments`, "--jq", ".[].body"]).includes(marker),
    post: (target, body) => {
      sh("gh", ["api", "--method", "POST", `repos/${repo}/issues/${target}/comments`, "-F", "body=@-"], { input: body })
    },
  }
}

if (import.meta.main) {
  const repo = process.env["GITHUB_REPOSITORY"] ?? ""
  const runId = Number(process.env["RED_RUN_ID"])
  const headSha = process.env["RED_HEAD_SHA"] ?? ""
  const runUrl = process.env["RED_RUN_URL"] ?? ""
  const tracking = Number(process.env["CANARY_TRACKING_ISSUE"] ?? "16737")
  if (repo === "" || !Number.isInteger(runId) || headSha === "")
    throw new Error("GITHUB_REPOSITORY, RED_RUN_ID and RED_HEAD_SHA are required")
  const { misses, note } = findScopeMisses({ runId, headSha, ports: realPorts(repo) })
  const lines = [`## CI scope canary`, "", `- Run: ${runUrl}`, `- Range: ${note}`]
  lines.push(...reportScopeMisses({ misses, runUrl, tracking, comments: realComments(repo) }))
  for (const miss of misses)
    console.log(`::warning title=CI scope canary::#${miss.pr} skipped ${OS_NAME[miss.os]} (${miss.reason})`)
  if (misses.length === 0) lines.push("- Every PR in the range ran the OS legs that failed.")
  const summary = process.env["GITHUB_STEP_SUMMARY"]
  if (summary) appendFileSync(summary, `${lines.join("\n")}\n`)
}
