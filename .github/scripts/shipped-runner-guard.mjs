import { readFileSync } from "node:fs"

const platforms = [
  "linux-x64",
  "linux-x64-baseline",
  "linux-arm64",
  "linux-x64-musl",
  "linux-x64-musl-baseline",
  "linux-arm64-musl",
  "windows-x64",
  "windows-x64-baseline",
  "windows-arm64",
]
const darwin = ["darwin-arm64", "darwin-x64", "darwin-x64-baseline"]
const engines = ["win32-x64", "win32-arm64", "linux-x64", "linux-arm64"]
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
const producers = new Set([
  ...platforms.map((target) => "build (" + target + ")"),
  ...darwin.map((target) => "build-darwin (" + target + ")"),
  ...engines.map((host) => "desktop-engine (" + host + ")"),
  ...(process.env.OPERATOR_DARWIN ? ["operator-darwin"] : signers),
])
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

function jobs(pages) {
  if (!Array.isArray(pages)) throw Error("Expected jobs pages")
  return pages.flatMap((page) => {
    if (!Array.isArray(page.jobs)) throw Error("Missing jobs")
    return page.jobs
  })
}

function key(job) {
  return job.name
    .split(" / ")
    .at(-1)
    // GitHub names a matrix job by every value of its row; the first one is the target.
    .replace(/^(build|desktop-engine) \(([^,]+), .+\)$/, "$1 ($2)")
}

function check(job, previous) {
  const name = key(job)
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
  if (name === "shipped-runner-guard" || (job.status === "completed" && job.conclusion === "success")) {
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
