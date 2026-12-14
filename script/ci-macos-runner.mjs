// Picks the macOS runner of dev's platform run (#16412): InstaBox's fresh-VM-per-job `instabox-macos` while this
// workflow's InstaBox macOS use stays under two limits, GitHub-hosted macOS once either is reached. Both limits are read
// from GitHub's own job history with the workflow token (no InstaBox key in GitHub): every completed job of a CI
// platform run that ran on `instabox-macos`, billed as InstaBox bills it (whole minutes per job, $0.04 a minute).
// It answers for dev's platform run (which writes the ledger) and a trusted pull request (which reads dev's cached copy,
// #16737); every other event keeps the runner ci.yml already gives it.

// One rule for "started" with the start watcher: a runner took the job and it ran a step. A job cancelled while queued
// reports its queue time as started_at (run 49076781582) but cost InstaBox nothing.
import { hasStarted, INSTABOX_START_TIMEOUT_MINUTES } from "../.github/scripts/instabox-start-watch.mjs"

export const INSTABOX_MACOS = "instabox-macos"
export const START_TIMEOUT_REASON = `instabox-macos did not start within ${INSTABOX_START_TIMEOUT_MINUTES} minutes`
export const HOSTED_MACOS = "macos-latest"
export const USD_PER_MINUTE = 0.04
export const MONTHLY_LIMIT_USD = 3000
// The LEAD's daily cap on this job's Mac-hours (UTC day); one named constant so a ruling changes one line.
export const DAILY_MAC_HOURS_LIMIT = 24
// Trusted pull requests reach InstaBox from this UTC day (#16737; the vendor's macOS shortage ends 2026-12-15).
export const PR_LEDGER_START = "2026-12-15"
const MAX_JOB_READS = 300

/** Whole minutes InstaBox bills for one job: start to end, rounded up per job. */
function billedMinutes(startedAt, completedAt) {
  return Math.ceil((Date.parse(completedAt) - Date.parse(startedAt)) / 60_000)
}

/**
 * The runner for the next platform run, from a ledger of completed InstaBox macOS jobs
 * (`[{ day: "YYYY-MM-DD", minutes }]`) and the current time. A ledger that could not be read is `undefined`: the spend
 * is unknown, so the run goes to hosted macOS rather than spend past a limit nobody checked.
 */
export function decideMacosRunner({ ledger, now, limits = {}, unstartedLastAttempt = [] }) {
  const monthlyUSD = limits.monthlyUSD ?? MONTHLY_LIMIT_USD
  const dailyHours = limits.dailyMacHours ?? DAILY_MAC_HOURS_LIMIT
  // The start watcher cancelled the previous attempt because an instabox-macos leg never got a VM: this attempt is the
  // rerun, and it runs on hosted macOS.
  if (unstartedLastAttempt.length > 0) {
    return {
      runner: HOSTED_MACOS,
      reason: `${START_TIMEOUT_REASON} (${unstartedLastAttempt.join(", ")})`,
      monthUSD: null,
      dayHours: null,
    }
  }
  if (ledger === undefined) {
    return {
      runner: HOSTED_MACOS,
      reason: "the InstaBox macOS spend could not be read",
      monthUSD: null,
      dayHours: null,
    }
  }
  const today = now.toISOString().slice(0, 10)
  const month = today.slice(0, 7)
  const monthMinutes = ledger.filter((job) => job.day.startsWith(month)).reduce((sum, job) => sum + job.minutes, 0)
  const dayMinutes = ledger.filter((job) => job.day === today).reduce((sum, job) => sum + job.minutes, 0)
  const monthUSD = Math.round(monthMinutes * USD_PER_MINUTE * 100) / 100
  const dayHours = Math.round((dayMinutes / 60) * 100) / 100
  if (monthUSD >= monthlyUSD) {
    return {
      runner: HOSTED_MACOS,
      reason: `this month's InstaBox macOS spend $${monthUSD} reached $${monthlyUSD}`,
      monthUSD,
      dayHours,
    }
  }
  if (dayHours >= dailyHours) {
    return {
      runner: HOSTED_MACOS,
      reason: `today's InstaBox macOS use ${dayHours} Mac-hours reached ${dailyHours}`,
      monthUSD,
      dayHours,
    }
  }
  return {
    runner: INSTABOX_MACOS,
    reason: `within limits: $${monthUSD} this month, ${dayHours} Mac-hours today`,
    monthUSD,
    dayHours,
  }
}

/**
 * This month's ledger from GitHub: the CI platform push runs on dev created this month, each run's jobs read once.
 * `known` holds runs already read (`{ [runId]: entries }`, from the cache); only completed runs are kept there, so a
 * run that is still going is read again next time. `request(path)` returns parsed JSON (the workflow token's REST API).
 */
export async function readLedger({ request, repository, now, known = {}, maxJobReads = MAX_JOB_READS }) {
  const month = now.toISOString().slice(0, 7)
  // Trusted pull requests run their macOS legs on InstaBox from PR_LEDGER_START (#16737), so their CI runs count too.
  const prSince = `${month}-01` > PR_LEDGER_START ? `${month}-01` : PR_LEDGER_START
  const sources = [
    `/repos/${repository}/actions/workflows/ci-platform.yml/runs?branch=dev&event=push&created=%3E%3D${month}-01`,
    `/repos/${repository}/actions/workflows/ci.yml/runs?event=pull_request&created=%3E%3D${prSince}`,
  ]
  const runs = []
  for (const source of sources) {
    for (let page = 1; ; page++) {
      const body = await request(`${source}&per_page=100&page=${page}`)
      runs.push(...body.workflow_runs)
      if (body.workflow_runs.length < 100) break
    }
  }
  const runsRead = {}
  const ledger = []
  let jobReads = 0
  let complete = true
  for (const run of runs) {
    let entries = known[run.id]
    if (entries === undefined) {
      // A budget per invocation keeps a backlog from spending the workflow token's API quota; the next run continues.
      if (jobReads >= maxJobReads) {
        complete = false
        continue
      }
      jobReads += 1
      const jobs = []
      for (let page = 1; ; page++) {
        const body = await request(
          `/repos/${repository}/actions/runs/${run.id}/jobs?filter=all&per_page=100&page=${page}`,
        )
        jobs.push(...body.jobs)
        if (body.jobs.length < 100) break
      }
      entries = jobs
        .filter((job) => job.labels.includes(INSTABOX_MACOS) && hasStarted(job) && job.completed_at)
        .map((job) => ({ day: job.started_at.slice(0, 10), minutes: billedMinutes(job.started_at, job.completed_at) }))
      if (run.status !== "completed") {
        // Jobs still running count from their start to now, so a long run is not invisible to today's cap.
        entries.push(
          ...jobs
            .filter((job) => job.labels.includes(INSTABOX_MACOS) && hasStarted(job) && !job.completed_at)
            .map((job) => ({
              day: job.started_at.slice(0, 10),
              minutes: billedMinutes(job.started_at, now.toISOString()),
            })),
        )
      }
    }
    if (run.status === "completed") runsRead[run.id] = entries
    ledger.push(...entries)
  }
  return { ledger, runsRead, complete }
}

/** The ledger a trusted pull request decides from: dev's cached completed runs, read without any API call. */
export function cachedLedger(known) {
  const runs = Object.values(known)
  return runs.length === 0 ? undefined : runs.flat()
}

/** The instabox-macos jobs of the previous attempt of this run that were cancelled before a runner took them. */
export async function previousAttemptUnstarted({ request, repository, runId, attempt }) {
  if (!(attempt > 1)) return []
  const body = await request(`/repos/${repository}/actions/runs/${runId}/attempts/${attempt - 1}/jobs?per_page=100`)
  return body.jobs
    .filter((job) => job.labels.includes(INSTABOX_MACOS) && job.conclusion === "cancelled" && !hasStarted(job))
    .map((job) => job.name)
}

if (import.meta.main) {
  const { readFileSync, writeFileSync, appendFileSync } = await import("node:fs")
  const cacheFile = process.env.MACOS_LEDGER_CACHE
  const now = new Date()
  let known = {}
  try {
    known = cacheFile ? JSON.parse(readFileSync(cacheFile, "utf8")) : {}
  } catch {
    known = {}
  }
  const request = async (path) => {
    const response = await fetch(`https://api.github.com${path}`, {
      headers: { authorization: `Bearer ${process.env.GITHUB_TOKEN}`, accept: "application/vnd.github+json" },
    })
    if (!response.ok) throw new Error(`GET ${path}: ${response.status}`)
    return response.json()
  }
  // write (dev's platform run): read GitHub's job history and save the ledger to dev's cache. read (a trusted pull
  // request): decide from dev's cached ledger only; a pull request's cache would be scoped to its own branch.
  const mode = process.env.MACOS_LEDGER_MODE === "read" ? "read" : "write"
  let ledger
  if (mode === "read") {
    ledger = cachedLedger(known)
    if (ledger === undefined) console.log("::warning title=macOS runner::no ledger from dev's platform run is cached")
  } else {
    try {
      const read = await readLedger({ request, repository: process.env.GITHUB_REPOSITORY, now, known })
      if (cacheFile) writeFileSync(cacheFile, JSON.stringify({ ...known, ...read.runsRead }))
      if (read.complete) ledger = read.ledger
      else console.log("::warning title=macOS runner::the InstaBox macOS job history is not read to the end yet")
    } catch (error) {
      console.log(`::warning title=macOS runner::cannot read this month's InstaBox macOS jobs (${error.message})`)
    }
  }
  let unstartedLastAttempt = []
  try {
    unstartedLastAttempt = await previousAttemptUnstarted({
      request,
      repository: process.env.GITHUB_REPOSITORY,
      runId: process.env.GITHUB_RUN_ID,
      attempt: Number(process.env.GITHUB_RUN_ATTEMPT),
    })
  } catch (error) {
    // Unreadable: route to hosted rather than send a rerun back to a VM that did not start.
    if (Number(process.env.GITHUB_RUN_ATTEMPT) > 1) unstartedLastAttempt = [`unknown (${error.message})`]
  }
  const decision = decideMacosRunner({ ledger, now, unstartedLastAttempt })
  const level = decision.runner === INSTABOX_MACOS ? "notice" : "warning"
  console.log(`::${level} title=macOS runner::${decision.runner}: ${decision.reason}`)
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `platform_macos_runner=${decision.runner}\n`)
}
