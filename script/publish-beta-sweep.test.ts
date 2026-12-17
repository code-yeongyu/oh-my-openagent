/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { removeTreeSync } from "../test-support/remove-tree"
import { job, runStep as runStepIn, step, workflow } from "./fixtures/publish-beta-workflow"
import { POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"

/**
 * #17025: a beta trigger skipped while a release was in flight left its commit without a beta until another dev push
 * came. The beta sweep (schedule) releases the dev head once its ci push run is green, and the pick step keeps the
 * trigger and the sweep from dispatching one commit twice. These cases run the workflow's own pick step.
 */

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) removeTreeSync(root, { maxRetries: 10, retryDelay: 200 })
})

const DEV_HEAD = "7".repeat(40)
const TRIGGER = "5".repeat(40)

function pick(event: "schedule" | "workflow_run", ci: object | null, statuses: object[]) {
  const runs = JSON.stringify({ workflow_runs: ci === null ? [] : [ci] })
  const stubs = `gh() { printf '%s\\n' "$*" >> "$CALLS"; case "$*" in
    "api repos/code-yeongyu/oh-my-openagent/commits/dev --jq .sha") printf '%s\\n' "${DEV_HEAD}" ;;
    *"actions/workflows/ci.yml/runs?event=push&head_sha=${DEV_HEAD}&"*) printf '%s' '${runs}' | jq -r "\${@: -1}" ;;
    *"/statuses?per_page=100"*) printf '%s' '${JSON.stringify(statuses)}' | jq -r "\${@: -1}" ;;
    *) return 1 ;;
  esac; }`
  return runStepIn(
    roots,
    step("beta-from-green-dev", "pick").run,
    { GH_REPO: "code-yeongyu/oh-my-openagent", EVENT_NAME: event, TRIGGER_SHA: event === "schedule" ? "" : TRIGGER },
    stubs,
  )
}

describe("publish.yml beta sweep (#17025)", () => {
  test("#then a schedule starts the beta dispatcher, in its own concurrency group, and its pick feeds both later steps", () => {
    expect(workflow.on.schedule.length).toBeGreaterThan(0)
    expect(job("beta-from-green-dev").if ?? "").toContain("github.event_name == 'schedule'")
    expect(step("beta-from-green-dev", "in-flight").if).toBe("steps.pick.outputs.head_sha != ''")
    expect(step("beta-from-green-dev", "in-flight").env?.["HEAD_SHA"]).toBe("${{ steps.pick.outputs.head_sha }}")
    expect(step("beta-from-green-dev", "dispatch").env?.["HEAD_SHA"]).toBe("${{ steps.pick.outputs.head_sha }}")
  })
})

describe.skipIf(POSIX_WORKFLOW_ONLY)("publish.yml beta sweep pick (#17025)", () => {
  test("#given the dev head's ci push run is green and it has no beta #when the sweep runs #then it picks the dev head", () => {
    const result = pick("schedule", { status: "completed", conclusion: "success" }, [])
    expect(result.status, result.text).toBe(0)
    expect(result.outputs.head_sha).toBe(DEV_HEAD)
  })

  test.each([
    ["still running", { status: "in_progress", conclusion: null }],
    ["red", { status: "completed", conclusion: "failure" }],
    ["missing", null],
  ] as const)("#given the dev head's ci push run is %s #when the sweep runs #then it picks nothing", (_name, ci) => {
    const result = pick("schedule", ci, [])
    expect(result.status, result.text).toBe(0)
    expect(result.outputs.head_sha).toBeUndefined()
  })

  test("#given the dev head already has a beta-release status #when the sweep runs #then it picks nothing", () => {
    const result = pick("schedule", { status: "completed", conclusion: "success" }, [
      { context: "beta-release", state: "pending" },
    ])
    expect(result.status, result.text).toBe(0)
    expect(result.outputs.head_sha).toBeUndefined()
  })

  test("#given a green trigger commit with no beta #when the trigger fires #then it picks that commit without reading dev", () => {
    const result = pick("workflow_run", null, [{ context: "ci-mode", state: "success" }])
    expect(result.status, result.text).toBe(0)
    expect(result.outputs.head_sha).toBe(TRIGGER)
    expect(result.calls).not.toContain("commits/dev")
  })

  test("#given the trigger commit was already dispatched by the sweep #when the trigger fires #then it picks nothing", () => {
    const result = pick("workflow_run", null, [{ context: "beta-release", state: "pending" }])
    expect(result.status, result.text).toBe(0)
    expect(result.outputs.head_sha).toBeUndefined()
  })

  test("#given the statuses cannot be read #when the sweep runs #then the step fails and picks nothing", () => {
    const result = runStepIn(
      roots,
      step("beta-from-green-dev", "pick").run,
      { GH_REPO: "code-yeongyu/oh-my-openagent", EVENT_NAME: "workflow_run", TRIGGER_SHA: TRIGGER },
      `gh() { echo "gh: Server Error (HTTP 502)" >&2; return 1; }`,
    )
    expect(result.status).not.toBe(0)
    expect(result.outputs.head_sha).toBeUndefined()
  })
})
