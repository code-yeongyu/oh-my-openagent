// Picks the macOS runner of dev's platform run (#16412): InstaBox's fresh-VM-per-job `instabox-macos` while this
// workflow's InstaBox macOS use stays under two limits, GitHub-hosted macOS once either is reached. Both limits are read
// from GitHub's own job history with the workflow token (no InstaBox key in GitHub): every completed job of a CI
// platform run that ran on `instabox-macos`, billed as InstaBox bills it (whole minutes per job, $0.04 a minute).
// Every other event keeps the runner ci.yml already gives it; this script only answers for platform_run.

export const INSTABOX_MACOS = "instabox-macos"
export const HOSTED_MACOS = "macos-latest"
export const USD_PER_MINUTE = 0.04
export const MONTHLY_LIMIT_USD = 3000
// The LEAD's daily cap on this job's Mac-hours (UTC day); one named constant so a ruling changes one line.
export const DAILY_MAC_HOURS_LIMIT = 24

/** Whole minutes InstaBox bills for one job: start to end, rounded up per job. */
export function billedMinutes(startedAt, completedAt) {
  return Math.ceil((Date.parse(completedAt) - Date.parse(startedAt)) / 60_000)
}

/**
 * The runner for the next platform run, from a ledger of completed InstaBox macOS jobs
 * (`[{ day: "YYYY-MM-DD", minutes }]`) and the current time. A ledger that could not be read is `undefined`: the spend
 * is unknown, so the run goes to hosted macOS rather than spend past a limit nobody checked.
 */
export function decideMacosRunner({ ledger, now, limits = {} }) {
  const monthlyUSD = limits.monthlyUSD ?? MONTHLY_LIMIT_USD
  const dailyHours = limits.dailyMacHours ?? DAILY_MAC_HOURS_LIMIT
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
export async function readLedger({ request, repository, now, known = {} }) {
  const month = now.toISOString().slice(0, 7)
  const runs = []
  for (let page = 1; ; page++) {
    const body = await request(
      `/repos/${repository}/actions/workflows/ci-platform.yml/runs?branch=dev&event=push&created=%3E%3D${month}-01&per_page=100&page=${page}`,
    )
    runs.push(...body.workflow_runs)
    if (body.workflow_runs.length < 100) break
  }
  const runsRead = {}
  const ledger = []
  for (const run of runs) {
    let entries = known[run.id]
    if (entries === undefined) {
      const jobs = []
      for (let page = 1; ; page++) {
        const body = await request(
          `/repos/${repository}/actions/runs/${run.id}/jobs?filter=all&per_page=100&page=${page}`,
        )
        jobs.push(...body.jobs)
        if (body.jobs.length < 100) break
      }
      entries = jobs
        .filter((job) => job.labels.includes(INSTABOX_MACOS) && job.started_at && job.completed_at)
        .map((job) => ({ day: job.started_at.slice(0, 10), minutes: billedMinutes(job.started_at, job.completed_at) }))
      if (run.status !== "completed") {
        // Jobs still running count from their start to now, so a long run is not invisible to today's cap.
        entries.push(
          ...jobs
            .filter((job) => job.labels.includes(INSTABOX_MACOS) && job.started_at && !job.completed_at)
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
  return { ledger, runsRead }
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
  let read
  try {
    read = await readLedger({ request, repository: process.env.GITHUB_REPOSITORY, now, known })
  } catch (error) {
    console.log(`::warning title=macOS runner::cannot read this month's InstaBox macOS jobs (${error.message})`)
  }
  if (read && cacheFile) writeFileSync(cacheFile, JSON.stringify(read.runsRead))
  const decision = decideMacosRunner({ ledger: read?.ledger, now })
  const level = decision.runner === INSTABOX_MACOS ? "notice" : "warning"
  console.log(`::${level} title=macOS runner::${decision.runner}: ${decision.reason}`)
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `platform_macos_runner=${decision.runner}\n`)
}
