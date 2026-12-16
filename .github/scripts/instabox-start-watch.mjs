#!/usr/bin/env node
// Enforces a start deadline on this run's instabox-macos jobs (#16569, #16412). A job's own timeout-minutes counts only
// once it has started, so a job still queued for a VM can hang a run for GitHub's 24 h limit; this watcher, another job
// of the same run, enforces the deadline from outside. Shared by the release path (publish-platform.yml, --on-expire=fail)
// and dev's platform run (--on-expire=fallback); keep both copies byte-identical.
//
//   instabox-start-watch.mjs --on-expire=fail|fallback --expect=<number of instabox-macos jobs the run will start>
//
// env: GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, RUNNER_NAME (this watcher's own runner),
// GITHUB_OUTPUT (fallback mode).
import { appendFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

export const INSTABOX_START_TIMEOUT_MINUTES = 10
export const INSTABOX_MACOS_LABEL = "instabox-macos"
const POLL_MS = 30_000

/** A job has started only once it has a runner and a step; started_at alone is set for a job cancelled in the queue. */
export function hasStarted(job) {
  return Boolean(job.runner_name) && (job.steps?.length ?? 0) > 0
}

/**
 * The watched jobs are this run's instabox-macos jobs. One is expired when it is still waiting for a runner more than
 * `timeoutMs` after it was queued. The watch is done when `expect` of them have started, or when every other job of the
 * run has completed (an upstream failure means the rest will never be queued). Jobs blocked by `needs` are not listed
 * until they are queued, so neither condition holds while one can still appear.
 */
export function judgeStarts(jobs, nowMs, timeoutMs, { expect, self }) {
  const others = jobs.filter((job) => !(self && job.runner_name === self))
  const watched = others.filter((job) => (job.labels ?? []).includes(INSTABOX_MACOS_LABEL))
  const expired = watched
    .filter((job) => job.status !== "completed" && !hasStarted(job))
    .filter((job) => nowMs - Date.parse(job.created_at) > timeoutMs)
    .map((job) => job.name)
  const started = watched.filter(hasStarted).length
  const done = expired.length === 0 && (started >= expect || others.every((job) => job.status === "completed"))
  return { expired, started, done }
}

/** The loop, with every effect injected: returns the process exit code. */
export async function watch({
  mode,
  expect,
  self,
  now,
  sleep,
  listJobs,
  cancelRun,
  log,
  writeOutput,
  pollMs = POLL_MS,
}) {
  const timeoutMs = INSTABOX_START_TIMEOUT_MINUTES * 60_000
  for (;;) {
    const verdict = judgeStarts(await listJobs(), now(), timeoutMs, { expect, self })
    if (verdict.expired.length > 0) {
      const names = verdict.expired.join(", ")
      if (mode === "fallback") {
        log(`::warning::InstaBox macOS did not start within ${INSTABOX_START_TIMEOUT_MINUTES} minutes: ${names}`)
        writeOutput(`expired=${names}`)
        return 0
      }
      log(`::error::InstaBox macOS did not start within ${INSTABOX_START_TIMEOUT_MINUTES} minutes: ${names}`)
      await cancelRun()
      return 1
    }
    if (verdict.done) {
      log(
        `${verdict.started} of ${expect} InstaBox macOS job(s) started within ${INSTABOX_START_TIMEOUT_MINUTES} minutes.`,
      )
      if (mode === "fallback") writeOutput("expired=")
      return 0
    }
    await sleep(pollMs)
  }
}

function parseArgs(argv) {
  const args = Object.fromEntries(argv.map((arg) => arg.replace(/^--/, "").split("=")))
  if (args["on-expire"] !== "fail" && args["on-expire"] !== "fallback")
    throw new Error("--on-expire must be fail or fallback")
  const expect = Number(args.expect)
  if (!Number.isInteger(expect) || expect < 1) throw new Error("--expect must be a positive integer")
  return { mode: args["on-expire"], expect }
}

async function github(path, init = {}) {
  const response = await fetch(`https://api.github.com${path}`, {
    ...init,
    headers: { authorization: `Bearer ${process.env.GITHUB_TOKEN}`, accept: "application/vnd.github+json" },
  })
  if (!response.ok) throw new Error(`GitHub ${init.method ?? "GET"} ${path}: HTTP ${response.status}`)
  return response.status === 202 || response.status === 204 ? null : response.json()
}

async function main() {
  const { mode, expect } = parseArgs(process.argv.slice(2))
  const { GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt = "1" } = process.env
  const listJobs = async () => {
    const jobs = []
    for (let page = 1; ; page += 1) {
      const body = await github(`/repos/${repo}/actions/runs/${run}/attempts/${attempt}/jobs?per_page=100&page=${page}`)
      jobs.push(...body.jobs)
      if (body.jobs.length < 100) return jobs
    }
  }
  process.exitCode = await watch({
    mode,
    expect,
    self: process.env.RUNNER_NAME,
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    listJobs,
    cancelRun: () => github(`/repos/${repo}/actions/runs/${run}/cancel`, { method: "POST" }),
    log: (line) => console.log(line),
    writeOutput: (line) => appendFileSync(process.env.GITHUB_OUTPUT ?? "/dev/null", `${line}\n`),
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main()
