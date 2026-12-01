#!/usr/bin/env node
// Drives the pinned-run bisect (#15542). Idempotent: every call starts a bisect for each newly red leg of a recent pinned
// dev run, advances every finished bisect step whose successor does not exist yet, names the merge once one is left on
// the one open ci:platform-red issue (releases are refused while it is open), and deletes finished step branches.
// The schedule of dev-pinned-platforms.yml calls it, one call at a time (concurrency group platform-bisect).
//
// env: GH_REPO; needs gh (GH_TOKEN with actions/contents/issues write) and a git clone holding dev's history.
import { execFileSync } from "node:child_process"
import { pathToFileURL } from "node:url"
import { legOf, narrow, parseBisectBranch, planStep } from "./platform-red-bisect-plan.mjs"

const pinnedPrefix = "dev-platforms/"
const lookbackMs = 48 * 3600_000
const earlierPinnedRead = 8

export function createBisect({ repo, gh, git, now }) {
  const api = (path, ...args) => JSON.parse(gh(["api", `repos/${repo}/${path}`, ...args]) || "null")
  const runs = api("actions/workflows/ci.yml/runs?event=workflow_dispatch&per_page=100").workflow_runs
  const branches = new Set(runs.map((run) => run.head_branch))
  const recent = runs.filter((run) => now - Date.parse(run.created_at) < lookbackMs && run.status === "completed")
  const jobsCache = new Map()
  const jobsOf = (run) => {
    if (!jobsCache.has(run.id))
      jobsCache.set(run.id, api(`actions/runs/${run.id}/jobs?filter=latest&per_page=100`).jobs)
    return jobsCache.get(run.id)
  }
  const isRed = (job) => job.conclusion === "failure" || job.conclusion === "timed_out"
  const outcome = (run, leg) => {
    const rows = jobsOf(run).filter((job) => legOf(job.name) === leg)
    if (rows.some(isRed)) return "failure"
    if (rows.length > 0 && rows.every((job) => job.conclusion === "success")) return "success"
    return "inconclusive"
  }
  const merges = (good, bad) => {
    git(["fetch", "-q", "--filter=blob:none", "--no-tags", "origin", "+refs/heads/dev:refs/remotes/origin/dev"])
    return git(["rev-list", "--first-parent", "--reverse", `${good}..${bad}`])
      .split("\n")
      .filter(Boolean)
  }

  const openIssues = JSON.parse(
    gh(["issue", "list", "-R", repo, "--label", "ci:platform-red", "--state", "open", "--json", "number"]),
  )
  let issue = openIssues.map((each) => each.number).sort((a, b) => a - b)[0]
  const issueText =
    issue === undefined
      ? ""
      : gh([
          "issue",
          "view",
          String(issue),
          "-R",
          repo,
          "--json",
          "body,comments",
          "--jq",
          '[.body, .comments[].body] | join("\\n")',
        ])
  const actions = []
  const comment = (body) => {
    if (issue === undefined) {
      const url = gh([
        "issue",
        "create",
        "-R",
        repo,
        "--title",
        "Platform CI red on dev (macOS/Windows)",
        "--label",
        "ci:platform-red",
        "--body",
        body,
      ])
      issue = Number(url.trim().split("/").at(-1))
    } else gh(["issue", "comment", String(issue), "-R", repo, "--body", body])
    actions.push(`comment #${issue}`)
  }
  // Calls never overlap, so a step without a run is never dispatched twice; its branch may already exist when an earlier
  // call stopped between creating it and dispatching.
  const start = (leg, step) => {
    if (branches.has(step.branch)) return
    try {
      gh([
        "api",
        "--method",
        "POST",
        `repos/${repo}/git/refs`,
        "-f",
        `ref=refs/heads/${step.branch}`,
        "-f",
        `sha=${step.mid}`,
      ])
    } catch (error) {
      if (!String(error.stdout ?? error.message).includes("Reference already exists")) throw error
    }
    branches.add(step.branch)
    gh([
      "api",
      "--method",
      "POST",
      `repos/${repo}/actions/workflows/ci.yml/dispatches`,
      "-f",
      `ref=${step.branch}`,
      "-f",
      "inputs[platforms]=non-linux",
      "-f",
      `inputs[only_job]=${leg}`,
    ])
    actions.push(`dispatch ${step.branch} at ${step.mid.slice(0, 10)}`)
  }
  const name = (leg, sha, marker, how) => {
    const prs = api(`commits/${sha}/pulls`).filter((pr) => pr.merged_at !== null)
    const who = prs.map((pr) => `#${pr.number} by @${pr.user.login}`).join(", ") || "a direct push"
    comment(`<!-- ${marker} -->\nBisect of \`${leg}\`: the merge that turned it red is \`${sha}\` (${who}). ${how}`)
  }
  const next = (leg, range, how, marker) => {
    const step = planStep(leg, range.good, range.bad, merges(range.good, range.bad))
    if (step.kind === "culprit") name(leg, step.sha, marker, how)
    else start(leg, step)
  }

  const pinned = runs
    .filter((run) => run.head_branch.startsWith(pinnedPrefix) && run.status === "completed")
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
  for (const red of recent.filter((run) => run.head_branch.startsWith(pinnedPrefix) && run.conclusion === "failure")) {
    const marker = `bisect-start:${red.head_sha}`
    if (issueText.includes(marker)) continue
    const legs = [
      ...new Set(
        jobsOf(red)
          .filter(isRed)
          .map((job) => legOf(job.name))
          .filter(Boolean),
      ),
    ]
    const lines = []
    for (const leg of legs) {
      const earlier = pinned
        .filter((run) => Date.parse(run.created_at) < Date.parse(red.created_at))
        .slice(0, earlierPinnedRead)
      const green = earlier.find((run) => outcome(run, leg) !== "inconclusive")
      if (green === undefined || outcome(green, leg) === "failure") {
        lines.push(
          `- \`${leg}\`: no bisect; ${green === undefined ? "no earlier pinned run concluded it" : `already red at \`${green.head_sha.slice(0, 10)}\``}`,
        )
        continue
      }
      lines.push(`- \`${leg}\`: bisecting https://github.com/${repo}/compare/${green.head_sha}...${red.head_sha}`)
      next(
        leg,
        { good: green.head_sha, bad: red.head_sha },
        `Red on [pinned run](${red.html_url}); one merge in range.`,
        `bisect-done:${leg}:${red.head_sha}`,
      )
    }
    comment(
      `<!-- ${marker} -->\nPinned dev run [${red.id}](${red.html_url}) at \`${red.head_sha}\` is red; each red macOS/Windows leg is re-run alone on midpoint merges until one merge is named:\n\n${lines.join("\n") || "- no bisectable leg failed"}`,
    )
  }

  for (const step of recent) {
    const state = parseBisectBranch(step.head_branch)
    if (state === undefined) continue
    const marker = `bisect-done:${step.head_branch}`
    if (issueText.includes(marker)) continue
    const successors = ["success", "failure"].map((result) => narrow(state, step.head_sha, result))
    if (
      successors.some(
        (range) => range.good !== range.bad && branches.has(`dev-bisect/${state.leg}/${range.good}-${range.bad}`),
      )
    )
      continue
    const result = outcome(step, state.leg)
    if (result === "inconclusive") {
      comment(
        `<!-- ${marker} -->\nBisect of \`${state.leg}\` stopped: its [run](${step.html_url}) at \`${step.head_sha}\` did not conclude the leg. The cause is in https://github.com/${repo}/compare/${state.good}...${state.bad}.`,
      )
      continue
    }
    next(
      state.leg,
      narrow(state, step.head_sha, result),
      `Last step: [run](${step.html_url}) ${result} at \`${step.head_sha.slice(0, 10)}\`.`,
      marker,
    )
  }

  for (const ref of api("git/matching-refs/heads/dev-bisect/")) {
    const branch = ref.ref.slice("refs/heads/".length)
    if (runs.some((run) => run.head_branch === branch && run.status === "completed")) {
      gh(["api", "--method", "DELETE", `repos/${repo}/git/${ref.ref}`])
      actions.push(`delete ${branch}`)
    }
  }
  return actions
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const repo = process.env.GH_REPO
  if (!repo) throw new Error("GH_REPO is required")
  const run = (command) => (args) =>
    execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] })
  const actions = createBisect({ repo, gh: run("gh"), git: run("git"), now: Date.now() })
  process.stdout.write(`${actions.length > 0 ? actions.join("\n") : "nothing to do"}\n`)
}
