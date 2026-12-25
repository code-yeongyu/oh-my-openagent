// auto-revert.yml's real ports (#16077): git in the checked-out repository, GitHub through the gh CLI with the bot
// token in GH_TOKEN. Shared with ci-scope-canary.ts (#16737), which judges the same red ranges.
import { execFileSync } from "node:child_process"
import { requiredLegsRan } from "./auto-revert-culprit.ts"
import { failedTests } from "./auto-revert-repeat.ts"
import type { GitHubPort, GitPort } from "./auto-revert.ts"
import { RELEASE_VERSION_PATTERN } from "./release-latest-flag.ts"

export function sh(command: string, args: readonly string[], options: { readonly input?: string } = {}): string {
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

export function realGit(base: string): GitPort {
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
    landedReleaseTags: (sha) => {
      const firstParent = sh("git", ["rev-list", "--parents", "-n1", sha]).trim().split(" ")[1]
      if (!firstParent) return []
      return sh("git", ["tag", "--merged", sha, "--no-merged", firstParent, "--list", "v*"])
        .split("\n")
        .map((tag) => tag.trim())
        .filter((tag) => tag.length > 1 && RELEASE_VERSION_PATTERN.test(tag.slice(1)))
    },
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

/** gh refuses a log with colour codes unless a flag allows it that older versions do not know. */
function jobLog(repo: string, job: number): string | undefined {
  const url = `https://api.github.com/repos/${repo}/actions/jobs/${job}/logs`
  // The token goes through stdin, so it is not in the process list; curl drops it at the redirect to the log's host.
  const answer = sh(
    "curl",
    ["--config", "-", "--silent", "--show-error", "--location", "--retry", "3", "--write-out", "\n%{http_code}", url],
    { input: `header = "Authorization: Bearer ${process.env["GH_TOKEN"] ?? ""}"\n` },
  )
  const [, log = "", status] = /^([\s\S]*)\n(\d+)$/.exec(answer) ?? []
  // A runner that died left no log.
  if (status === "404") return undefined
  if (status !== "200") throw new Error(`the log of job ${job} answered HTTP ${status}`)
  return log
}

export function realGitHub(repo: string, base: string): GitHubPort {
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
          '[.workflow_runs[] | {id: .id, headSha: .head_sha, conclusion: (.conclusion // "pending"), attempt: .run_attempt}]',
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
    failedJobs: (run, attempt) =>
      sh("gh", [
        "api",
        "--paginate",
        `repos/${repo}/actions/runs/${run}/attempts/${attempt}/jobs?per_page=100`,
        "--jq",
        // A job that sums up others fails in its summary step alone.
        '.jobs[] | select(.conclusion == "failure" or .conclusion == "timed_out") | select([.steps[] | select(.conclusion == "failure") | .name] != ["Write job summary"]) | {id, name} | @json',
      ])
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line): { id: number; name: string } => JSON.parse(line))
        // Without a log nobody knows what failed, so such a job neither repeats a failure nor stops the others' verdict.
        .flatMap(({ id, name }) => {
          const log = jobLog(repo, id)
          return log === undefined ? [] : [{ job: name, tests: failedTests(log) }]
        }),
    rerunFailedJobs: (run, attempt) => {
      // The list this invocation judged can be older than a repeat that a former one started.
      const latest = sh("gh", [
        "api",
        `repos/${repo}/actions/runs/${run}`,
        "--jq",
        '"\\(.run_attempt) \\(.status)"',
      ]).trim()
      if (latest !== `${attempt} completed`) return false
      sh("gh", ["api", "--method", "POST", `repos/${repo}/actions/runs/${run}/rerun-failed-jobs`])
      return true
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
