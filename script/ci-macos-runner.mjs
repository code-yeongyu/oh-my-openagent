// The automatic spend cap on InstaBox macOS (#16412; ported from #16672 and #16742 onto #16806's switch). While the
// repository variable OMO_MACOS_RUNNER names `instabox-macos`, ci.yml's ci-mode runs this script, and its macOS legs
// keep that label only while this month's InstaBox macOS spend is under $3,000 and today's use is under the daily
// Mac-hour cap. Past either, or with the spend unknown, the legs go to GitHub-hosted macOS. Both limits are read from
// GitHub's own job history with the workflow token (no InstaBox key in GitHub): every started job of a ci.yml or
// CI platform run of this repository that ran on `instabox-macos`, billed as InstaBox bills it (whole minutes per job,
// $0.04 a minute).
//
// A push to dev (ci.yml's own run and the CI platform run) reads the history and saves the ledger to dev's Actions
// cache (MACOS_LEDGER_MODE=write). Every other run decides from dev's cached copy without an API call (read): a pull
// request may read its base branch's caches, and a cache a pull request saves is scoped to its own ref.

// One rule for "started" with the start watcher: a runner took the job and it ran a step. A job cancelled while queued
// reports its queue time as started_at (run 49076781582) but cost InstaBox nothing.
import { hasStarted } from "../.github/scripts/instabox-start-watch.mjs"

export const INSTABOX_MACOS = "instabox-macos"
export const USD_PER_MINUTE = 0.04
export const MONTHLY_LIMIT_USD = 3000
// The LEAD's daily cap on InstaBox Mac-hours (UTC day); one named constant so a ruling changes one line.
export const DAILY_MAC_HOURS_LIMIT = 24
// The workflows whose macOS legs OMO_MACOS_RUNNER switches (ci.yml, and ci.yml called by the CI platform run).
const LEDGER_WORKFLOWS = ["ci.yml", "ci-platform.yml"]
// Runs whose jobs one invocation reads: a month's backlog is read over several dev pushes instead of spending the
// workflow token's API quota (1,000 requests an hour per repository) in one run.
const MAX_JOB_READS = 100

/** Whole minutes InstaBox bills for one job: start to end, rounded up per job. */
function billedMinutes(startedAt, completedAt) {
  return Math.ceil((Date.parse(completedAt) - Date.parse(startedAt)) / 60_000)
}

/**
 * Whether the next run may use instabox-macos, from a ledger of InstaBox macOS jobs (`[{ day: "YYYY-MM-DD", minutes }]`)
 * and the current time. A ledger that could not be read, or not to the end, is `undefined`: the spend is unknown, so the
 * run goes to hosted macOS rather than spend past a limit nobody checked.
 */
export function decideWithinCap({ ledger, now, limits = {} }) {
  const monthlyUSD = limits.monthlyUSD ?? MONTHLY_LIMIT_USD
  const dailyHours = limits.dailyMacHours ?? DAILY_MAC_HOURS_LIMIT
  if (ledger === undefined)
    return { withinCap: false, reason: "the InstaBox macOS spend could not be read", monthUSD: null, dayHours: null }
  const today = now.toISOString().slice(0, 10)
  const month = today.slice(0, 7)
  const monthMinutes = ledger.filter((job) => job.day.startsWith(month)).reduce((sum, job) => sum + job.minutes, 0)
  const dayMinutes = ledger.filter((job) => job.day === today).reduce((sum, job) => sum + job.minutes, 0)
  const monthUSD = Math.round(monthMinutes * USD_PER_MINUTE * 100) / 100
  const dayHours = Math.round((dayMinutes / 60) * 100) / 100
  if (monthUSD >= monthlyUSD)
    return {
      withinCap: false,
      reason: `this month's InstaBox macOS spend $${monthUSD} reached $${monthlyUSD}`,
      monthUSD,
      dayHours,
    }
  if (dayHours >= dailyHours)
    return {
      withinCap: false,
      reason: `today's InstaBox macOS use ${dayHours} Mac-hours reached ${dailyHours}`,
      monthUSD,
      dayHours,
    }
  return {
    withinCap: true,
    reason: `within limits: $${monthUSD} this month, ${dayHours} Mac-hours today`,
    monthUSD,
    dayHours,
  }
}

/**
 * This month's ledger from GitHub: the runs of LEDGER_WORKFLOWS created this month on this repository's own branches
 * (a fork's run never reaches a dedicated runner), each run's jobs read once. `known` holds completed runs already read
 * (`{ [runId]: entries }`, from the cache); a run still going is read again next time. `request(path)` returns parsed
 * JSON (the workflow token's REST API). `complete` is false when the read budget left runs unread.
 */
export async function readLedger({ request, repository, now, known = {}, maxJobReads = MAX_JOB_READS }) {
  const month = now.toISOString().slice(0, 7)
  const runs = []
  for (const workflow of LEDGER_WORKFLOWS)
    for (let page = 1; ; page++) {
      const body = await request(
        `/repos/${repository}/actions/workflows/${workflow}/runs?created=%3E%3D${month}-01&per_page=100&page=${page}`,
      )
      runs.push(...body.workflow_runs.filter((run) => run.head_repository?.full_name === repository))
      if (body.workflow_runs.length < 100) break
    }
  const runsRead = {}
  const ledger = []
  let jobReads = 0
  let complete = true
  for (const run of runs) {
    let entries = known[run.id]
    if (entries === undefined) {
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
      // A job still running counts from its start to now, so a long run is not invisible to today's cap.
      entries = jobs
        .filter((job) => job.labels.includes(INSTABOX_MACOS) && hasStarted(job))
        .map((job) => ({
          day: job.started_at.slice(0, 10),
          minutes: billedMinutes(job.started_at, job.completed_at ?? now.toISOString()),
        }))
    }
    if (run.status === "completed") runsRead[run.id] = entries
    ledger.push(...entries)
  }
  return { ledger, runsRead, complete }
}

/**
 * The ledger a read-mode run decides from: dev's cached completed runs, read without any API call. A cache that is
 * missing, malformed, or saved before the history was read to the end is `undefined`.
 */
export function cachedLedger(cache) {
  if (cache?.complete !== true || typeof cache.runs !== "object" || cache.runs === null) return undefined
  return Object.values(cache.runs).flat()
}

if (import.meta.main) {
  const { readFileSync, writeFileSync, appendFileSync } = await import("node:fs")
  const cacheFile = process.env.MACOS_LEDGER_CACHE
  const now = new Date()
  let cache
  try {
    cache = cacheFile ? JSON.parse(readFileSync(cacheFile, "utf8")) : undefined
  } catch {
    cache = undefined
  }
  let ledger
  if (process.env.MACOS_LEDGER_MODE === "write") {
    const request = async (path) => {
      const response = await fetch(`https://api.github.com${path}`, {
        headers: { authorization: `Bearer ${process.env.GITHUB_TOKEN}`, accept: "application/vnd.github+json" },
      })
      if (!response.ok) throw new Error(`GET ${path}: ${response.status}`)
      return response.json()
    }
    try {
      const read = await readLedger({
        request,
        repository: process.env.GITHUB_REPOSITORY,
        now,
        known: typeof cache?.runs === "object" && cache.runs !== null ? cache.runs : {},
      })
      if (cacheFile) writeFileSync(cacheFile, JSON.stringify({ complete: read.complete, runs: read.runsRead }))
      if (read.complete) ledger = read.ledger
      else console.log("::warning title=macOS spend cap::the InstaBox macOS job history is not read to the end yet")
    } catch (error) {
      console.log(`::warning title=macOS spend cap::cannot read this month's InstaBox macOS jobs (${error.message})`)
    }
  } else {
    ledger = cachedLedger(cache)
    if (ledger === undefined)
      console.log("::warning title=macOS spend cap::no complete ledger from a dev push is cached")
  }
  const decision = decideWithinCap({ ledger, now })
  const runner = decision.withinCap ? INSTABOX_MACOS : "hosted macOS"
  console.log(`::${decision.withinCap ? "notice" : "warning"} title=macOS spend cap::${runner}: ${decision.reason}`)
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `within_cap=${decision.withinCap}\n`)
}
