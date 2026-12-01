// Tracks the macOS/Windows test reds a release accepted as advisory (release-platform-advisory.mjs): for every failing
// test of every advisory job of the release's own CI run, one open issue labelled platform-advisory, titled by the test,
// is created or gets a comment naming this release. publish.yml's record-platform-advisory job runs it.
// env: GH_REPO, ADVISORY_RUN (run id), ADVISORY_JOBS (newline-separated job names), SOURCE_SHA, VERSION; uses gh.

import { execFileSync } from "node:child_process"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

export const LABEL = "platform-advisory"
// A run that fails more tests than this files the first ones and names the rest in the log: a broken leg must not
// open hundreds of issues.
export const MAX_ISSUES = 40
const MAX_TITLE = 240

// bun prints each failed test as "(fail) <describe > test> [12.34ms]" after GitHub's timestamp column.
export function failedTests(log) {
  const tests = new Set()
  for (const raw of log.split("\n")) {
    const line = raw.replace(/^\S+Z /, "").replace(/\r$/, "")
    const match = /^\(fail\) (.+?)(?: \[[\d.]+m?s\])?$/.exec(line)
    if (match) tests.add(match[1])
  }
  return [...tests]
}

export function issueTitle(job, test) {
  const platform = /windows/i.test(job) ? "Windows" : "macOS"
  const title = `Platform red (${platform}): ${test}`
  return title.length > MAX_TITLE ? `${title.slice(0, MAX_TITLE - 3)}...` : title
}

function gh(args, input) {
  return execFileSync("gh", args, { encoding: "utf8", input, maxBuffer: 64 * 1024 * 1024 })
}

function main() {
  const repo = process.env.GH_REPO
  const run = process.env.ADVISORY_RUN
  const jobs = (process.env.ADVISORY_JOBS ?? "").split("\n").filter((name) => name !== "")
  const runUrl = `https://github.com/${repo}/actions/runs/${run}`
  const release = `${process.env.VERSION || "this release"} (source ${process.env.SOURCE_SHA || "?"})`
  gh([
    "label",
    "create",
    LABEL,
    "-R",
    repo,
    "--force",
    "--color",
    "d93f0b",
    "--description",
    "macOS/Windows test red a release shipped with",
  ])
  const ids = new Map(
    JSON.parse(
      gh(["api", "--paginate", "--slurp", `repos/${repo}/actions/runs/${run}/jobs?filter=latest&per_page=100`]),
    )
      .flatMap((page) => page.jobs)
      .map((job) => [job.name, job.id]),
  )
  const open = JSON.parse(
    gh(["issue", "list", "-R", repo, "--label", LABEL, "--state", "open", "--limit", "1000", "--json", "number,title"]),
  )
  const byTitle = new Map(open.map((issue) => [issue.title, issue.number]))
  let filed = 0
  for (const job of jobs) {
    const id = ids.get(job)
    if (id === undefined) throw new Error(`run ${run} has no job ${job}`)
    const tests = failedTests(gh(["api", `repos/${repo}/actions/jobs/${id}/logs`]))
    if (tests.length === 0) console.log(`::warning::advisory job ${job} reports no failed test line; see ${runUrl}`)
    for (const test of tests) {
      if (filed >= MAX_ISSUES) {
        console.log(`::warning::not filed (over ${MAX_ISSUES}): ${job} :: ${test}`)
        continue
      }
      filed++
      const title = issueTitle(job, test)
      const note = `Still red in ${release}: job \`${job}\`, ${runUrl}/job/${id}. The release shipped with it as advisory.`
      const number = byTitle.get(title)
      if (number !== undefined) {
        gh(["issue", "comment", String(number), "-R", repo, "--body-file", "-"], note)
        console.log(`commented #${number}: ${title}`)
        continue
      }
      const body = `A macOS/Windows test failed in a release's own CI run; the release shipped with it as advisory (platform reds do not block a release; they are fixed after it).\n\n- Test: \`${test}\`\n- Job: \`${job}\`\n- Release: ${release}\n- Run: ${runUrl}/job/${id}\n`
      const url = gh(
        ["issue", "create", "-R", repo, "--title", title, "--label", LABEL, "--body-file", "-"],
        body,
      ).trim()
      byTitle.set(title, url)
      console.log(`opened ${url}: ${title}`)
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
