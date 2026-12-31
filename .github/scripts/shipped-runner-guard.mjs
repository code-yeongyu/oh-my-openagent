import { readFileSync } from "node:fs"

// Every matrix row by the full name GitHub gives it: all values of the row, so a row on another runner is another name.
const matrix = [
  "build (linux-x64, ubuntu-24.04)",
  "build (linux-x64-baseline, ubuntu-24.04)",
  "build (linux-arm64, ubuntu-24.04)",
  "build (linux-x64-musl, ubuntu-24.04)",
  "build (linux-x64-musl-baseline, ubuntu-24.04)",
  "build (linux-arm64-musl, ubuntu-24.04)",
  "build (windows-x64, windows-latest)",
  "build (windows-x64-baseline, windows-latest)",
  "build (windows-arm64, ubuntu-24.04)",
  "build-darwin (darwin-arm64)",
  "build-darwin (darwin-x64)",
  "build-darwin (darwin-x64-baseline)",
  "desktop-engine (linux-x64, ubuntu-22.04, x86_64-unknown-linux-gnu, senpi-desktop-engine)",
  "desktop-engine (linux-arm64, ubuntu-22.04-arm, aarch64-unknown-linux-gnu, senpi-desktop-engine)",
  "desktop-engine (win32-x64, windows-latest, x86_64-pc-windows-msvc, senpi-desktop-engine.exe)",
  "desktop-engine (win32-arm64, windows-11-arm, aarch64-pc-windows-msvc, senpi-desktop-engine.exe)",
]
const signers = [
  "darwin-helpers",
  "desktop-engine-darwin",
  "sign-capture-helpers",
  "sign-keychain-helper",
  "sign-desktop-engine-darwin",
  "sign-darwin",
  "sign-darwin-addons",
]
const mode = process.argv[2]
const attempt = Number(process.env.GITHUB_RUN_ATTEMPT)
const run = Number(process.env.GITHUB_RUN_ID)
const producers = new Set([...matrix, ...(process.env.OPERATOR_DARWIN ? ["operator-darwin"] : signers)])
const required = new Set(mode === "platform" ? producers : ["shipped-runner-guard"])
if (mode === "main") {
  if (process.env.NOTES_RESULT === "success") required.add("release-notes")
  if (process.env.STAMP_RESULT === "success") required.add("generate-release-state")
}
const shipped = new Set([
  ...producers,
  ...signers,
  "operator-darwin",
  "pack-platform",
  "pack-main",
  "pack-main-early",
  "dry-pack",
  "release-build",
  "generate-release-state",
  "release-notes",
  "shipped-runner-guard",
  "attest-darwin",
])

// GitHub says on every page how many jobs there are. An empty or cut-off list must never pass for a complete one.
function jobs(pages) {
  if (!Array.isArray(pages)) throw Error("Expected jobs pages")
  const read = pages.flatMap((page) => {
    if (!Array.isArray(page.jobs)) throw Error("Missing jobs")
    return page.jobs
  })
  const unique = new Map()
  for (const job of read) {
    if (!Number.isSafeInteger(job.id) || job.id <= 0)
      throw Error("Unreadable job list: every job needs a positive integer id")
    unique.set(job.id, job)
  }
  if (!unique.size || pages.some((page) => page.total_count !== unique.size))
    throw Error("Incomplete job list: read " + unique.size + " of " + pages.map((page) => page.total_count).join(", "))
  return [...unique.values()]
}

function key(job) {
  return job.name.split(" / ").at(-1)
}

function check(job, previous) {
  const name = key(job)
  if (/^(build|build-darwin|desktop-engine) \(.+\)$/.test(name) && !matrix.includes(name))
    throw Error("Unknown platform matrix row " + name)
  if (!shipped.has(name) || job.conclusion === "skipped" || job.status === "queued" || job.status === "waiting") return
  if (
    job.run_id !== run ||
    (previous ? !(job.run_attempt >= 1 && job.run_attempt < attempt) : job.run_attempt !== attempt) ||
    job.runner_group_id !== 0 ||
    job.runner_group_name !== "GitHub Actions" ||
    !Number.isSafeInteger(job.runner_id) ||
    job.runner_id <= 0 ||
    !/^GitHub Actions \d+$/.test(job.runner_name)
  ) {
    throw Error("Expected a GitHub-hosted runner for " + name)
  }
  if (name === "shipped-runner-guard") {
    // Only the guard running in this attempt can vouch for the jobs of this attempt.
    if (!previous) required.delete(name)
  } else if (job.status === "completed" && job.conclusion === "success") {
    required.delete(name)
  }
}

if (
  !["platform", "main"].includes(mode) ||
  !Number.isSafeInteger(run) ||
  !Number.isSafeInteger(attempt) ||
  run < 1 ||
  attempt < 1
)
  throw Error("Missing run identity")
const current = jobs(JSON.parse(readFileSync(0, "utf8")))
const seen = new Set(current.map(key))
for (const job of current) check(job, false)
// Failed-job reruns can reuse completed jobs absent from the new attempt.
if (required.size && attempt > 1 && process.argv[3]) {
  const history = jobs(JSON.parse(readFileSync(process.argv[3], "utf8")))
  for (const job of history.sort((a, b) => b.run_attempt - a.run_attempt)) {
    if (required.has(key(job)) && !seen.has(key(job))) {
      seen.add(key(job))
      check(job, true)
    }
  }
}
if (required.size) throw Error("Missing hosted jobs: " + [...required].join(", "))
console.log("Verified GitHub-hosted release runners for run " + run + ", attempt " + attempt)
