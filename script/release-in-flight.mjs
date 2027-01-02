import { readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

// #16953 case 5: the automatic beta (publish.yml job beta-from-green-dev) must not start a release while another
// publish.yml release run is in flight. The workflow's concurrency group cannot express this: it is keyed on the ref,
// so a pinned release's tagged child (ref v<version>) is in another group (#16577), and a group would queue the beta
// behind the release instead of skipping it. The caller lists the runs with the runs API's status filter
// (GET /repos/{owner}/{repo}/actions/workflows/{workflow_id}/runs?status=<status>,
// https://docs.github.com/en/rest/actions/workflow-runs#list-workflow-runs-for-a-workflow) and this decides.

const IN_FLIGHT_STATUSES = new Set(["queued", "in_progress", "waiting", "pending", "requested"])

/**
 * The oldest publish run that is a release in flight, or null. Beta-trigger runs (event workflow_run) and beta-sweep
 * runs (event schedule) are not releases: they only pick a commit and dispatch, so counting them would make a trigger
 * and a sweep (or two near-simultaneous green pushes) skip each other, even while one only waits in its
 * publish-beta-<sha> group for the other.
 */
const DISPATCH_ONLY_EVENTS = new Set(["workflow_run", "schedule"])

export function findReleaseInFlight(runs, selfRunId) {
  const releases = runs.filter(
    (run) =>
      run.id !== selfRunId &&
      run.path !== ".github/workflows/release-probe.yml" &&
      !DISPATCH_ONLY_EVENTS.has(run.event) &&
      IN_FLIGHT_STATUSES.has(run.status),
  )
  return releases.reduce((oldest, run) => (oldest === null || run.id < oldest.id ? run : oldest), null)
}

function parseRuns(text) {
  const runs = JSON.parse(text)
  if (!Array.isArray(runs)) throw new Error("the publish run list is not a JSON array")
  return runs
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const blocker = findReleaseInFlight(parseRuns(readFileSync(0, "utf8")), Number(process.argv[2]))
    if (blocker === null) {
      console.log("blocked=false")
    } else {
      console.log("blocked=true")
      console.log(
        `reason=publish run ${blocker.id} (${blocker.display_title}) is ${blocker.status}: ${blocker.html_url}`,
      )
    }
  } catch (error) {
    console.error(`::error::Could not decide whether a release is in flight: ${error.message}`)
    process.exitCode = 1
  }
}
