import { spawnSync } from "node:child_process"

const endpoint = process.argv[2]
if (!endpoint) throw Error("Missing jobs endpoint")

function normalize(payload) {
  if (!Array.isArray(payload) || !payload.length) return false
  const pages = payload
  const rows = pages.flatMap((page) => (Array.isArray(page?.jobs) ? page.jobs : []))
  const totals = pages.map((page) => page?.total_count)
  const jobs = new Map()
  for (const job of rows) {
    if (!Number.isSafeInteger(job?.id) || job.id <= 0) return false
    jobs.set(job.id, job)
  }
  if (
    rows.length > 0 &&
    totals.every((total) => Number.isSafeInteger(total) && total > 0) &&
    new Set(totals).size === 1 &&
    jobs.size === totals[0]
  ) return [{ ...pages[0], total_count: jobs.size, jobs: [...jobs.values()] }]
  return false
}

const pause = Number(process.env.RELEASE_JOBS_RETRY_PAUSE_SECONDS ?? 2)
let last = ""
let complete = false
for (let attempt = 1; attempt <= 3 && !complete; attempt += 1) {
  // One attempt of a release is about 150 kB, and the history holds every attempt: Node's default of 1 MiB is too small.
  const result = spawnSync("gh", ["api", "--paginate", "--slurp", endpoint], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 })
  last = result.error?.message || result.stderr || "gh api failed"
  if (result.status === 0) {
    try {
      const payload = JSON.parse(result.stdout)
      const normalized = normalize(payload)
      if (normalized) {
        // The guard reads this through a pipe. process.exit() would drop whatever the pipe has not taken yet.
        process.stdout.write(JSON.stringify(normalized))
        complete = true
      } else last = "incomplete or inconsistent job list"
    } catch {
      last = "unreadable job list"
    }
  }
  if (!complete && attempt < 3 && pause > 0) spawnSync("sleep", [String(pause)])
}
if (!complete) {
  console.error(`Unable to read a complete job list after 3 attempts: ${last}`)
  process.exitCode = 1
}
