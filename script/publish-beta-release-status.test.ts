/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { removeTreeSync } from "../test-support/remove-tree"
import { devHeadReads, job, needsOf, REPO_ROOT, runStep, step } from "./fixtures/publish-beta-workflow"
import { POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"
import { evaluateExpression } from "./release-announce-workflow-test-support"

/**
 * #16984: the beta trigger used to go green on dispatch alone while the beta it started failed two runs later (trigger
 * 49721898389, parent 49721946096 green, tagged child 49729054725 red). The trigger now links the release run through a
 * pending `beta-release` commit status on the dev commit, and beta-alert replaces it with the outcome.
 */

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) removeTreeSync(root, { maxRetries: 10, retryDelay: 200 })
})

const SHA = "1c27c21906668ada1a40edee9abb9bf0dc96eafa"
const REPO = "code-yeongyu/oh-my-openagent"
const triggerEnv = { HEAD_SHA: SHA, GH_REPO: REPO, GITHUB_SERVER_URL: "https://github.com" }

function triggerStub(dispatchAnswer: string): string {
  return `gh() { printf '%s\\n' "$*" >> "$CALLS"; case "$*" in
    ${devHeadReads(SHA)}
    api*contents/changes/unreleased*) printf '1\\n' ;;
    *"publish.yml/dispatches"*) printf '%s' '${dispatchAnswer}' | jq -r "\${@: -1}" ;;
  esac; }`
}

describe("publish.yml beta-release status (#16984)", () => {
  test("#then the trigger and the beta alert may write commit statuses", () => {
    expect(job("beta-from-green-dev").permissions).toMatchObject({ statuses: "write" })
    expect(job("beta-alert").permissions).toMatchObject({ statuses: "write" })
  })

  test("#then the status is reported even when the alert step failed, and only for a pinned dev commit", () => {
    const condition = job("beta-alert").steps.find((candidate) => candidate.id === "status")?.if ?? ""
    const context = (sourceSha: string) => ({
      inputs: { source_sha: sourceSha },
      steps: { decide: { outputs: { state: "failure" } } },
    })
    expect(evaluateExpression(condition, context(SHA), ["failure"])).toBe(true)
    expect(evaluateExpression(condition, context(""), ["success"])).toBe(false)
  })

  test("#given the parent was cancelled before its handoff #then beta-alert runs; once the handoff succeeded it leaves the child to report", () => {
    const condition = job("beta-alert").if ?? ""
    const parent = (handoff: string) => ({
      github: { event_name: "workflow_dispatch" },
      inputs: { channel: "beta", prepared_release_sha: "" },
      needs: { "dispatch-provenance-safe-publish": { result: handoff } },
    })
    expect(needsOf("beta-alert")).toContain("dispatch-provenance-safe-publish")
    expect(evaluateExpression(condition, parent("cancelled"), ["cancelled"])).toBe(true)
    expect(evaluateExpression(condition, parent("skipped"), ["cancelled"])).toBe(true)
    expect(evaluateExpression(condition, parent("skipped"), ["failure"])).toBe(true)
    expect(evaluateExpression(condition, parent("success"), ["cancelled"])).toBe(false)
    expect(evaluateExpression(condition, parent("success"), ["failure"])).toBe(false)
    expect(evaluateExpression(condition, parent("success"), ["success"])).toBe(false)
  })

  test("#given a cancelled run #then beta-alert still checks out, decides, alerts and reports", () => {
    const steps = job("beta-alert").steps
    const cancelledRun = { steps: { decide: { outputs: { outcome: "failure" } } } }
    expect(steps[0]?.if).toBe("always()")
    for (const id of ["cancel", "decide", "alert"]) {
      const condition = steps.find((candidate) => candidate.id === id)?.if ?? ""
      expect(evaluateExpression(condition, cancelledRun, ["cancelled"]), id).toBe(true)
    }
    expect(step("beta-alert", "decide").env?.CANCELLED).toBe("${{ steps.cancel.outputs.cancelled == 'true' }}")
  })
})

describe.skipIf(POSIX_WORKFLOW_ONLY)("publish.yml beta-release status steps (#16984)", () => {
  test("#given the dispatch returns its run #when the trigger fires #then the dev commit links that run as pending", () => {
    const result = runStep(
      roots,
      step("beta-from-green-dev", "dispatch").run,
      triggerEnv,
      triggerStub('{"workflow_run_id":49721946096}'),
    )
    const releaseUrl = "https://github.com/code-yeongyu/oh-my-openagent/actions/runs/49721946096"

    expect(result.status, result.text).toBe(0)
    expect(result.calls).toContain("return_run_details=true")
    expect(result.calls).toContain(
      `api --method POST repos/${REPO}/statuses/${SHA} -f state=pending -f context=beta-release -f target_url=${releaseUrl}`,
    )
    expect(result.summary).toContain(releaseUrl)
    expect(result.summary).toContain(`https://github.com/${REPO}/commit/${SHA}`)
  })

  test("#given the dispatch returns no run id #when the trigger fires #then it warns and posts no status to a guessed run", () => {
    const result = runStep(roots, step("beta-from-green-dev", "dispatch").run, triggerEnv, triggerStub("{}"))

    expect(result.status, result.text).toBe(0)
    expect(result.text).toContain("::warning::")
    expect(result.calls).toContain("publish.yml/dispatches")
    expect(result.calls).not.toContain("/statuses/")
  })

  test("#given the v5.1.133 child failed to publish #when beta-alert reports #then the dev commit's beta-release is failure", () => {
    const decided = runStep(
      roots,
      step("beta-alert", "decide").run,
      {
        CHILD: "true",
        VERSION: "5.1.133",
        RELEASE_RESULT: "skipped",
        WRAPPER_RESULT: "skipped",
        VERIFY_RESULT: "skipped",
        ASSETS_RESULT: "skipped",
        INSTALLER_RESULT: "skipped",
        CHANNEL_RESULT: "skipped",
      },
      "",
      REPO_ROOT,
    )
    expect(decided.status, decided.text).toBe(0)
    const runUrl = "https://github.com/code-yeongyu/oh-my-openagent/actions/runs/49729054725"
    const reported = runStep(
      roots,
      step("beta-alert", "status").run,
      {
        GH_REPO: REPO,
        CHILD: "true",
        SHA,
        STATE: decided.outputs.state ?? "",
        DESCRIPTION: decided.outputs.description ?? "",
        RUN_URL: runUrl,
      },
      `gh() { printf '%s\\n' "$*" >> "$CALLS"; }`,
    )

    expect(reported.status, reported.text).toBe(0)
    expect(reported.calls).toBe(
      `api --method POST repos/${REPO}/statuses/${SHA} -f state=failure -f context=beta-release -f target_url=${runUrl} -f description=v5.1.133 beta did not publish: release skipped\n`,
    )
    expect(reported.summary).toContain("failure")
  })

  const statusStub = (current: string) => `gh() { printf '%s\\n' "$*" >> "$CALLS"; case "$*" in
    *"/commits/"*"/statuses"*) printf '%s\\n' '${current}' ;;
  esac; }`
  const cancelledParent = { CHILD: "false", CANCELLED: "true" }
  const allSkipped = {
    RELEASE_RESULT: "skipped",
    WRAPPER_RESULT: "skipped",
    VERIFY_RESULT: "skipped",
    ASSETS_RESULT: "skipped",
    INSTALLER_RESULT: "skipped",
    CHANNEL_RESULT: "skipped",
  }

  test.each(["pending", ""])(
    "#given a parent cancelled before its handoff and beta-release is '%s' #then the dev commit reads error",
    (current) => {
      const decided = runStep(
        roots,
        step("beta-alert", "decide").run,
        { ...cancelledParent, ...allSkipped },
        "",
        REPO_ROOT,
      )
      expect(decided.status, decided.text).toBe(0)
      expect(decided.outputs.state).toBe("error")
      const runUrl = "https://github.com/code-yeongyu/oh-my-openagent/actions/runs/49721946096"
      const reported = runStep(
        roots,
        step("beta-alert", "status").run,
        {
          GH_REPO: REPO,
          CHILD: "false",
          SHA,
          STATE: decided.outputs.state ?? "",
          DESCRIPTION: decided.outputs.description ?? "",
          RUN_URL: runUrl,
        },
        statusStub(current),
      )

      expect(reported.status, reported.text).toBe(0)
      expect(reported.calls).toContain(
        `api --method POST repos/${REPO}/statuses/${SHA} -f state=error -f context=beta-release -f target_url=${runUrl} -f description=The beta release was cancelled before its publish run started`,
      )
    },
  )

  test("#given a parent cancelled after its child already reported #then the parent leaves the child's outcome", () => {
    const reported = runStep(
      roots,
      step("beta-alert", "status").run,
      {
        GH_REPO: REPO,
        CHILD: "false",
        SHA,
        STATE: "error",
        DESCRIPTION: "The beta release was cancelled before its publish run started",
        RUN_URL: "u",
      },
      statusStub("success"),
    )

    expect(reported.status, reported.text).toBe(0)
    expect(reported.calls).toContain(`/commits/${SHA}/statuses`)
    expect(reported.calls).not.toContain("--method POST")
    expect(reported.text).toContain("already success")
  })
})
