#!/usr/bin/env node
// Enforces a start deadline on this run's macOS jobs (#16569, #16412, #16806). A job's own timeout-minutes counts only
// once it has started, so a job still queued for a runner can hang a run for GitHub's 24 h limit; this watcher, another
// job of the same run, enforces the deadline from outside. Used by the release path (publish-platform.yml, its
// instabox-macos darwin chain) and by ci.yml's macos-start-watchdog (every macOS leg outside a pull request, on
// whatever label it runs).
//
//   instabox-start-watch.mjs --on-expire=fail|fallback --expect=<number of watched jobs the run will start>
//                            [--labels=<comma-separated runner labels to watch; default instabox-macos>]
//
// env: GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, RUNNER_NAME (this watcher's own runner),
// GITHUB_OUTPUT (fallback mode), GITHUB_STEP_SUMMARY (the expired jobs, when one expires).
import { appendFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

export const INSTABOX_START_TIMEOUT_MINUTES = 10
// Any other macOS label (GitHub-hosted macos-latest / macos-15, or a dedicated Blacksmith label) waits in a shared
// pool: the account has five hosted macOS runners for every repository (#16737), so a few minutes in the queue is
// normal. On dev's 40 platform runs up to 2026-12-22 the legs that got a runner waited up to 28 minutes, and a 30-minute
// deadline cancelled 7 runs with their Windows verdicts (#17721), so the deadline is about twice the longest wait seen.
// It stays bounded because a ci.yml run holds the ci-platform concurrency group meanwhile, and every newer platform run
// is cancelled behind it (run 49675306944 held it ~70 minutes with two legs never started). Cancelling releases it.
export const HOSTED_MACOS_START_TIMEOUT_MINUTES = 60
export const INSTABOX_MACOS_LABEL = "instabox-macos"
const POLL_MS = 30_000
/** Requests in a row that may fail, one per poll, before the watch gives up: about five minutes. */
export const MAX_FAILED_REQUESTS = 10

function startTimeoutMinutes(label) {
  return label === INSTABOX_MACOS_LABEL ? INSTABOX_START_TIMEOUT_MINUTES : HOSTED_MACOS_START_TIMEOUT_MINUTES
}

/** A job has started only once it has a runner and a step; started_at alone is set for a job cancelled in the queue. */
export function hasStarted(job) {
  return Boolean(job.runner_name) && (job.steps?.length ?? 0) > 0
}

/**
 * The watched jobs are this run's jobs on one of `labels`. One is expired when it is still waiting for a runner longer
 * than its label's start deadline after it was queued; each expired job is reported with that label. The watch is done
 * when `expect` of them have started, or when every other job of the run has completed (an upstream failure means the
 * rest will never be queued). Jobs blocked by `needs` are not listed until they are queued, so neither condition holds
 * while one can still appear.
 */
export function judgeStarts(jobs, nowMs, { expect, self, labels = [INSTABOX_MACOS_LABEL] }) {
  const others = jobs.filter((job) => !(self && job.runner_name === self))
  const watched = others
    .map((job) => ({ job, label: (job.labels ?? []).find((label) => labels.includes(label)) }))
    .filter(({ label }) => label !== undefined)
  const expired = watched
    .filter(({ job }) => job.status !== "completed" && !hasStarted(job))
    .filter(({ job, label }) => nowMs - Date.parse(job.created_at) > startTimeoutMinutes(label) * 60_000)
    .map(({ job, label }) => ({ name: job.name, label }))
  const started = watched.filter(({ job }) => hasStarted(job)).length
  const done = expired.length === 0 && (started >= expect || others.every((job) => job.status === "completed"))
  return { expired, started, done }
}

function describeLabel(label) {
  return label === INSTABOX_MACOS_LABEL ? "InstaBox macOS" : `macOS runner ${label}`
}

/** One line per label: the jobs on it that never started and that label's deadline. */
function expiryLines(expired) {
  const byLabel = new Map()
  for (const job of expired) byLabel.set(job.label, [...(byLabel.get(job.label) ?? []), job])
  return [...byLabel].map(
    ([label, jobs]) =>
      `${describeLabel(label)} did not start within ${startTimeoutMinutes(label)} minutes: ${jobs.map((job) => job.name).join(", ")}`,
  )
}

function expirySummary(expired) {
  return [
    "Jobs that never got a runner:",
    ...expired.map(
      (job) =>
        `- ${job.name} (\`${job.label}\`): no runner ${startTimeoutMinutes(job.label)} minutes after it was queued`,
    ),
  ].join("\n")
}

/** One refused or broken answer must not end the watch: nothing else ends a run whose leg never starts (#17721). */
async function persist(request, { sleep, pollMs, log }) {
  for (let failures = 1; ; failures += 1) {
    try {
      return await request()
    } catch (error) {
      if (failures === MAX_FAILED_REQUESTS) throw error
      log(`::warning::GitHub request failed (${failures} of ${MAX_FAILED_REQUESTS} in a row): ${error}`)
      await sleep(pollMs)
    }
  }
}

/** The loop, with every effect injected: returns the process exit code. */
export async function watch({
  mode,
  expect,
  labels = [INSTABOX_MACOS_LABEL],
  self,
  now,
  sleep,
  listJobs,
  cancelRun,
  log,
  writeOutput,
  writeSummary = (_markdown) => {},
  pollMs = POLL_MS,
}) {
  const retry = { sleep, pollMs, log }
  for (;;) {
    let jobs
    try {
      jobs = await persist(listJobs, retry)
    } catch (error) {
      if (mode === "fallback") throw error
      log(`::error::The macOS start watch could not read this run's jobs, so it cancels the run: ${error}`)
      await persist(cancelRun, retry)
      return 1
    }
    const verdict = judgeStarts(jobs, now(), { expect, self, labels })
    if (verdict.expired.length > 0) {
      writeSummary(expirySummary(verdict.expired))
      if (mode === "fallback") {
        for (const line of expiryLines(verdict.expired)) log(`::warning::${line}`)
        writeOutput(`expired=${verdict.expired.map((job) => job.name).join(", ")}`)
        return 0
      }
      for (const line of expiryLines(verdict.expired)) log(`::error::${line}`)
      await persist(cancelRun, retry)
      return 1
    }
    if (verdict.done) {
      log(`${verdict.started} of ${expect} watched macOS job(s) (${labels.join(", ")}) started within their deadline.`)
      if (mode === "fallback") writeOutput("expired=")
      return 0
    }
    await sleep(pollMs)
  }
}

export function parseArgs(argv) {
  const args = Object.fromEntries(argv.map((arg) => arg.replace(/^--/, "").split("=")))
  if (args["on-expire"] !== "fail" && args["on-expire"] !== "fallback")
    throw new Error("--on-expire must be fail or fallback")
  const expect = Number(args.expect)
  if (!Number.isInteger(expect) || expect < 1) throw new Error("--expect must be a positive integer")
  const labels = (args.labels ?? INSTABOX_MACOS_LABEL)
    .split(",")
    .map((label) => label.trim())
    .filter((label) => label !== "")
  if (labels.length === 0) throw new Error("--labels must name at least one runner label")
  return { mode: args["on-expire"], expect, labels: [...new Set(labels)] }
}

export async function github(
  path,
  init = {},
  { fetchImpl = fetch, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {},
) {
  const attempts = 3
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const response = await fetchImpl(`https://api.github.com${path}`, {
      ...init,
      headers: { authorization: `Bearer ${process.env.GITHUB_TOKEN}`, accept: "application/vnd.github+json" },
    })
    if (response.ok) return response.status === 202 || response.status === 204 ? null : response.json()
    if (response.status < 500 || attempt === attempts)
      throw new Error(`GitHub ${init.method ?? "GET"} ${path}: HTTP ${response.status}`)
    await sleep(250 * 2 ** (attempt - 1))
  }
  throw new Error(`GitHub ${init.method ?? "GET"} ${path}: retry budget exhausted`)
}

// Dispatch once. A queued job has no execution timeout, so it must live outside the release run.
async function selectReleasePool({ env, fetchImpl, now, sleep }) {
  const windowMs = 180_000
  const deadline = now() + windowMs
  let status = "unavailable"
  const hosted = (reason) => ({ pool: "hosted", reason, status })
  const request = async (path, method, body, budget = 10_000) => {
    const observe = !path.endsWith("/cancel")
    if (observe) status = "unavailable"
    const response = await fetchImpl(`https://api.github.com/repos/${env.GITHUB_REPOSITORY}/actions/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${env.GITHUB_TOKEN}`,
        accept: "application/vnd.github+json",
        "content-type": "application/json",
        "x-github-api-version": "2022-11-28",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(Math.max(1, Math.min(10_000, budget))),
    })
    if (observe) status = response.status
    if (!response.ok) throw new Error(`Probe API returned HTTP ${response.status}`)
    if (response.status !== 202 && response.status !== 204) return response.json()
  }

  let id
  try {
    const run = await request("workflows/release-probe.yml/dispatches", "POST", {
      ref: env.GITHUB_REF_NAME,
      return_run_details: true,
    })
    id = run?.workflow_run_id
  } catch {
    return hosted("probe dispatch unavailable")
  }
  if (!Number.isSafeInteger(id) || id <= 0 || String(id) === env.GITHUB_RUN_ID) return hosted("no usable probe run ID")

  const expired = `probe ${id} did not start within three minutes`
  let reason = expired
  while (now() < deadline) {
    try {
      const { jobs } = await request(`runs/${id}/jobs`, "GET", undefined, deadline - now())
      if (now() > deadline) break
      const probe = jobs.find((job) => job.name === "release-probe")
      reason = expired
      if (probe) {
        const startLimit = Math.min(deadline, Date.parse(probe.created_at) + windowMs)
        if (
          (probe.status === "in_progress" || (probe.status === "completed" && probe.conclusion)) &&
          hasStarted(probe) &&
          Number.isFinite(startLimit) &&
          Number.isFinite(Date.parse(probe.steps[0].started_at))
        ) {
          if (probe.status === "completed" && probe.conclusion !== "success")
            return hosted(`probe ${id} did not succeed`)
          if (Date.parse(probe.steps[0].started_at) <= startLimit)
            return { pool: "instabox", reason: `probe ${id} started within three minutes`, status }
          if (probe.status === "completed") return hosted(reason)
        }
      }
    } catch {
      reason = `could not read probe ${id} within three minutes`
    }
    const remaining = deadline - now()
    if (remaining > 0) await sleep(Math.min(5000, remaining))
  }
  try {
    await request(`runs/${id}/cancel`, "POST")
  } catch {
    reason += ", cancellation unconfirmed"
  }
  return hosted(reason)
}

export async function releasePool({
  env = process.env,
  fetchImpl = (url, init) => fetch(url, init),
  now,
  sleep,
  writeOutput,
  writeSummary,
  log = console.log,
}) {
  const { pool, reason, status } = await selectReleasePool({ env, fetchImpl, now, sleep })
  writeOutput(`pool=${pool}`)
  for (const size of ["small", "large"])
    writeOutput(`${size}=${pool === "instabox" ? "instabox-" + size : "ubuntu-24.04"}`)
  log(`Release Linux pool: ${pool} (${reason}, last HTTP ${status}).`)
  writeSummary(`Release Linux pool: **${pool}** (${reason}).`)
}

async function main() {
  const { GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt = "1" } = process.env
  const listJobs = async () => {
    const jobs = []
    for (let page = 1; ; page += 1) {
      const body = await github(`/repos/${repo}/actions/runs/${run}/attempts/${attempt}/jobs?per_page=100&page=${page}`)
      jobs.push(...body.jobs)
      if (body.jobs.length < 100) return jobs
    }
  }
  const effects = {
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    listJobs,
    cancelRun: () => github(`/repos/${repo}/actions/runs/${run}/cancel`, { method: "POST" }),
    log: (line) => console.log(line),
    writeOutput: (line) => appendFileSync(process.env.GITHUB_OUTPUT ?? "/dev/null", `${line}\n`),
    writeSummary: (markdown) => {
      if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`)
    },
  }
  if (process.argv[2] === "--release-pool") {
    await releasePool(effects)
    return
  }
  process.exitCode = await watch({ ...effects, ...parseArgs(process.argv.slice(2)), self: process.env.RUNNER_NAME })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main()
