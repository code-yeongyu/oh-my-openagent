// Run from the repo root for a completed attempt:
// gh api --paginate --slurp 'repos/{owner}/{repo}/actions/runs/<id>/attempts/<n>/jobs?per_page=100' | bun script/ci-runner-usage.mjs
//
// runnerSeconds includes observed time on every assigned runner, including cancelled jobs that started.
// It is unrounded operational time, not GitHub billing. preStartSeconds is the sum of each assigned job's
// created-to-start latency. elapsedJobSpanSeconds measures from the first creation to the last completion
// among assigned jobs, so parallel jobs contribute minutes to runner time without extending the job span.

function seconds(value, job, field) {
  const match = typeof value === "string" && /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?Z$/.exec(value)
  if (!match) throw new Error(`job ${job} has invalid ${field}`)
  const timestamp = `${match[1]}.${(match[2] ?? "").padEnd(3, "0")}Z`
  const date = new Date(timestamp)
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== timestamp) {
    throw new Error(`job ${job} has invalid ${field}`)
  }
  return date.getTime() / 1000
}

export function summarizeRunnerUsage(pages) {
  if (!Array.isArray(pages) || pages.length === 0 || !pages.every((page) => Array.isArray(page?.jobs))) {
    throw new Error("expected slurped Jobs API pages")
  }
  const { total_count: expected } = pages[0]
  const jobs = pages.flatMap((page) => page.jobs)
  if (!Number.isSafeInteger(expected) || expected < 0 || pages.some((page) => page.total_count !== expected)) {
    throw new Error("Jobs API pages disagree on the total job count")
  }
  if (jobs.length !== expected) throw new Error(`Jobs API listed ${jobs.length} of ${expected} jobs`)
  const identity = jobs[0]
  if (
    !Number.isSafeInteger(identity?.run_id) ||
    identity.run_id < 1 ||
    !Number.isSafeInteger(identity.run_attempt) ||
    identity.run_attempt < 1 ||
    typeof identity?.head_sha !== "string" ||
    identity.head_sha.length === 0
  ) {
    throw new Error("Jobs API pages do not identify a run attempt")
  }

  const ids = new Set()
  const conclusions = new Map()
  const runnerJobs = []
  let firstCreated = Infinity
  let lastCompleted = -Infinity
  let runnerSeconds = 0
  let preStartSeconds = 0

  for (const job of jobs) {
    const id = job?.id
    if (!Number.isSafeInteger(id)) throw new Error("Jobs API returned a job without an ID")
    if (ids.has(id)) throw new Error(`duplicate job ${id}`)
    ids.add(id)
    if (
      job.run_id !== identity.run_id ||
      job.run_attempt !== identity.run_attempt ||
      job.head_sha !== identity.head_sha
    ) {
      throw new Error(`job ${id} mixes runs, attempts or commits`)
    }
    if (job.status !== "completed" || typeof job.conclusion !== "string") {
      throw new Error(`job ${id} is not complete`)
    }
    conclusions.set(job.conclusion, (conclusions.get(job.conclusion) ?? 0) + 1)
    if (job.runner_id === null || job.runner_id === 0) continue
    if (!Number.isSafeInteger(job.runner_id) || job.runner_id < 0) {
      throw new Error(`job ${id} has an invalid runner ID`)
    }

    const created = seconds(job.created_at, id, "created_at")
    const started = seconds(job.started_at, id, "started_at")
    const completed = seconds(job.completed_at, id, "completed_at")
    if (started < created || completed < started) throw new Error(`job ${id} timestamps are out of order`)

    firstCreated = Math.min(firstCreated, created)
    lastCompleted = Math.max(lastCompleted, completed)
    runnerSeconds += completed - started
    preStartSeconds += started - created
    runnerJobs.push({
      id,
      name: job.name,
      labels: job.labels,
      conclusion: job.conclusion,
      runnerSeconds: completed - started,
      preStartSeconds: started - created,
    })
  }

  runnerJobs.sort((left, right) => right.runnerSeconds - left.runnerSeconds || left.id - right.id)
  return {
    runId: identity.run_id,
    attempt: identity.run_attempt,
    headSha: identity.head_sha,
    elapsedJobSpanSeconds: runnerJobs.length === 0 ? null : lastCompleted - firstCreated,
    runnerSeconds,
    preStartSeconds,
    assignedJobs: runnerJobs.length,
    unassignedJobs: jobs.length - runnerJobs.length,
    conclusions: Object.fromEntries(conclusions),
    runnerJobs,
  }
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(summarizeRunnerUsage(await Bun.stdin.json()), null, 2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
