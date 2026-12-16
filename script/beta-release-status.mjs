import { pathToFileURL } from "node:url"

// #16984: the beta trigger (publish.yml job beta-from-green-dev) only dispatches; the beta publishes two runs later, in
// the tagged child the parent release dispatches. beta-alert, which runs at the end of that child (and of a parent that
// failed), decides here both whether the "Beta publish is red" alert opens or closes and the `beta-release` commit
// status it writes on the dev commit (POST /repos/{owner}/{repo}/statuses/{sha},
// https://docs.github.com/en/rest/commits/statuses#create-a-commit-status), so the two cannot disagree.

// Each must succeed: the release, the wrapper packages and the live-install check.
const REQUIRED = ["release", "publish-wrapper", "post-publish-verify"]
// Each may also be skipped by its own condition (skip_platform, the beta channel).
const OPTIONAL = ["installer-mirror-assets", "installer-mirror", "installer-mirror-beta"]

const RESULT_ENV = {
  release: "RELEASE_RESULT",
  "publish-wrapper": "WRAPPER_RESULT",
  "post-publish-verify": "VERIFY_RESULT",
  "installer-mirror-assets": "ASSETS_RESULT",
  "installer-mirror": "INSTALLER_RESULT",
  "installer-mirror-beta": "CHANNEL_RESULT",
}
// The results GitHub reports for a needed job (needs.<job>.result).
const JOB_RESULTS = new Set(["success", "failure", "cancelled", "skipped"])

export function decideBetaReleaseStatus({ child, version, results }) {
  const blockers = [
    ...REQUIRED.filter((job) => results[job] !== "success"),
    ...OPTIONAL.filter((job) => results[job] !== "success" && results[job] !== "skipped"),
  ]
  const outcome = blockers.length === 0 ? "success" : "failure"
  if (!child) {
    // beta-alert runs in a parent only when it failed; a parent that handed off is reported by its child.
    return { outcome, state: "failure", description: "The beta release failed before its publish run started" }
  }
  const beta = `v${version} beta`
  if (outcome === "success") return { outcome, state: "success", description: `${beta} published on npm` }
  const first = blockers[0]
  const cancelled = blockers.some((job) => results[job] === "cancelled")
  if (cancelled && !blockers.some((job) => results[job] === "failure")) {
    return { outcome, state: "error", description: `${beta} release was cancelled (${first} cancelled)` }
  }
  return { outcome, state: "failure", description: `${beta} did not publish: ${first} ${results[first]}` }
}

function resultsFromEnv(env) {
  const results = {}
  for (const [job, name] of Object.entries(RESULT_ENV)) {
    const result = env[name] ?? ""
    if (!JOB_RESULTS.has(result)) throw new Error(`${name} is '${result}', not a job result`)
    results[job] = result
  }
  return results
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const decision = decideBetaReleaseStatus({
      child: process.env.CHILD === "true",
      version: process.env.VERSION ?? "",
      results: resultsFromEnv(process.env),
    })
    console.log(`outcome=${decision.outcome}`)
    console.log(`state=${decision.state}`)
    console.log(`description=${decision.description}`)
  } catch (error) {
    console.error(`::error::Could not decide the beta outcome: ${error.message}`)
    process.exitCode = 1
  }
}
