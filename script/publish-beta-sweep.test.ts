/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { removeTreeSync } from "../test-support/remove-tree"
import { devHeadReads, job, needsOf, runStep as runStepIn, step, workflow } from "./fixtures/publish-beta-workflow"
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

function pick(event: "schedule" | "workflow_run", ci: object | null, statuses: object[], trigger = TRIGGER) {
  const stubs = `gh() { printf '%s\\n' "$*" >> "$CALLS"; case "$*" in
    ${devHeadReads(DEV_HEAD, ci)}
    *"/statuses?per_page=100"*) printf '%s' '${JSON.stringify(statuses)}' | jq -r "\${@: -1}" ;;
    *) return 1 ;;
  esac; }`
  return runStepIn(
    roots,
    step("beta-pick", "pick").run,
    { GH_REPO: "code-yeongyu/oh-my-openagent", EVENT_NAME: event, TRIGGER_SHA: event === "schedule" ? "" : trigger },
    stubs,
  )
}

/** One GitHub shared by every request: commit statuses live in a file, and each dispatch is appended to another. */
function sharedGitHub(head = DEV_HEAD, ci?: object) {
  const state = mkdtempSync(join(tmpdir(), "publish-beta-shared-"))
  roots.push(state)
  const statuses = join(state, "statuses.json")
  const dispatches = join(state, "dispatches")
  writeFileSync(statuses, "[]")
  writeFileSync(dispatches, "")
  const stubs = `gh() { printf '%s\\n' "$*" >> "$CALLS"; case "$*" in
    ${devHeadReads(head, ci)}
    *"/statuses?per_page=100"*) jq -r "\${@: -1}" "${statuses}" ;;
    *contents/changes/unreleased*) printf '1\\n' ;;
    *"publish.yml/dispatches"*) printf '%s\\n' "$HEAD_SHA" >> "${dispatches}"; printf '4242\\n' ;;
    "api --method POST repos/"*"/statuses/"*) jq -c '. + [{"context":"beta-release","state":"pending"}]' "${statuses}" > "${statuses}.next" && mv "${statuses}.next" "${statuses}" ;;
    *) return 1 ;;
  esac; }`
  return { stubs, dispatched: () => readFileSync(dispatches, "utf8").split("\n").filter(Boolean) }
}

/** The dispatcher job after its concurrency group admitted it: the in-step re-check, then (unblocked) the dispatch. */
function serializedDispatcher(github: ReturnType<typeof sharedGitHub>, headSha: string) {
  const env = { GH_REPO: "code-yeongyu/oh-my-openagent", HEAD_SHA: headSha, GITHUB_SERVER_URL: "https://github.com" }
  const recheck = runStepIn(roots, step("beta-from-green-dev", "recheck").run, env, github.stubs)
  expect(recheck.status, recheck.text).toBe(0)
  if (recheck.outputs.fresh !== "true") return
  const dispatch = runStepIn(roots, step("beta-from-green-dev", "dispatch").run, env, github.stubs)
  expect(dispatch.status, dispatch.text).toBe(0)
  return dispatch
}

describe("publish.yml beta sweep (#17025)", () => {
  test("#then a schedule wakes the selector and the verified pin feeds the dispatcher", () => {
    expect(workflow.on.schedule.length).toBeGreaterThan(0)
    expect(job("beta-pick").if ?? "").toContain("github.event_name == 'schedule'")
    expect(job("beta-pick").outputs?.["head_sha"]).toBe("${{ steps.pick.outputs.head_sha }}")
    expect(job("beta-pick").permissions).toMatchObject({ actions: "read", contents: "read", statuses: "read" })
    expect(job("beta-from-green-dev").permissions).toMatchObject({ actions: "write", contents: "read" })
    for (const id of ["recheck", "in-flight", "dispatch"])
      expect(step("beta-from-green-dev", id).env?.["HEAD_SHA"], id).toBe("${{ needs.beta-pick.outputs.head_sha }}")
    expect(step("beta-from-green-dev", "newer").if).toBe("steps.recheck.outputs.fresh == 'true'")
    expect(step("beta-from-green-dev", "in-flight").if).toBe("steps.newer.outputs.newer == 'true'")
  })

  test("#then the trigger and the sweep for one commit queue in that commit's concurrency group, never cancelling a running one", () => {
    expect(needsOf("beta-from-green-dev")).toEqual(["beta-pick"])
    expect(job("beta-from-green-dev").if).toBe("needs.beta-pick.outputs.head_sha != ''")
    expect(job("beta-from-green-dev").concurrency).toEqual({
      group: "publish-beta-${{ needs.beta-pick.outputs.head_sha }}",
      "cancel-in-progress": false,
    })
    expect(job("beta-from-green-dev").steps.findIndex((candidate) => candidate.id === "recheck")).toBeLessThan(
      job("beta-from-green-dev").steps.findIndex((candidate) => candidate.id === "dispatch"),
    )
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

  test("#given B1 finishes CI after B2 #when its trigger runs #then it selects only the green dev head B2 (#16694)", () => {
    const result = pick("workflow_run", { status: "completed", conclusion: "success" }, [
      { context: "ci-mode", state: "success" },
    ])
    expect(result.status, result.text).toBe(0)
    expect(result.outputs.head_sha).toBe(DEV_HEAD)
    expect(result.calls).toContain(`event=push&head_sha=${DEV_HEAD}&branch=dev&`)
    expect(result.calls).not.toContain(TRIGGER)
  })

  test.each([null, { status: "completed", conclusion: "failure" }, { status: "in_progress" }])(
    "#given an old green trigger #when the new dev head has no successful push (%j) #then no commit is picked (#16694)",
    (ci) => {
      const result = pick("workflow_run", ci, [])
      expect(result.status, result.text).toBe(0)
      expect(result.outputs.head_sha).toBeUndefined()
    },
  )

  test.each([
    ["dev advances", DEV_HEAD, { status: "completed", conclusion: "success" }],
    ["CI is rerunning", TRIGGER, { status: "in_progress", conclusion: null }],
  ] as const)(
    "#given a green pin #when %s during the guards #then dispatch writes nothing (#16694)",
    (_why, head, ci) => {
      const github = sharedGitHub(head, ci)
      const dispatch = serializedDispatcher(github, TRIGGER)
      if (!dispatch) throw new Error("the pin did not reach the dispatch checks")
      expect(github.dispatched()).toEqual([])
      expect(dispatch.calls).not.toContain("--method POST")
      expect(dispatch.calls.trim().split("\n")).toEqual([
        expect.stringContaining(`contents/changes/unreleased?ref=${TRIGGER}`),
        expect.stringContaining(`event=push&head_sha=${TRIGGER}&branch=dev&`),
        expect.stringContaining("commits/dev"),
      ])
    },
  )

  test.each(["actions/workflows/ci.yml/runs", "commits/dev"])(
    "#given the last read of %s fails #then neither the beta nor its status is posted (#16694)",
    (endpoint) => {
      const dispatch = runStepIn(
        roots,
        step("beta-from-green-dev", "dispatch").run,
        { GH_REPO: "code-yeongyu/oh-my-openagent", HEAD_SHA: DEV_HEAD },
        `gh() { printf '%s\\n' "$*" >> "$CALLS"; case "$*" in
          *"${endpoint}"*) return 1 ;;
          ${devHeadReads(DEV_HEAD)}
          *contents/changes/unreleased*) printf '1\\n' ;;
        esac; }`,
      )
      expect(dispatch.calls).toContain(endpoint)
      expect(dispatch.status).not.toBe(0)
      expect(dispatch.calls).not.toContain("--method POST")
    },
  )

  test.each(["", "null", "not-a-sha"])(
    "#given an invalid dev head (%j) #then selection fails before querying CI (#16694)",
    (head) => {
      const result = runStepIn(
        roots,
        step("beta-pick", "pick").run,
        { GH_REPO: "code-yeongyu/oh-my-openagent" },
        `gh() { printf '%s\\n' "$*" >> "$CALLS"; case "$*" in ${devHeadReads(head)} esac; }`,
      )
      expect(result.status).not.toBe(0)
      expect(result.calls).toContain("commits/dev")
      expect(result.calls).not.toContain("ci.yml")
      expect(result.outputs.head_sha).toBeUndefined()
    },
  )

  test.each([
    ["in order", TRIGGER, DEV_HEAD],
    ["in reverse", DEV_HEAD, TRIGGER],
  ] as const)(
    "#given B1 and B2 finish %s #when dev is B2 #then only B2 is dispatched once (#16694)",
    (_, first, last) => {
      const github = sharedGitHub()
      for (const trigger of [first, last]) {
        const result = runStepIn(
          roots,
          step("beta-pick", "pick").run,
          { GH_REPO: "code-yeongyu/oh-my-openagent", EVENT_NAME: "workflow_run", TRIGGER_SHA: trigger },
          github.stubs,
        )
        expect(result.status, result.text).toBe(0)
        if (result.outputs.head_sha) serializedDispatcher(github, result.outputs.head_sha)
      }
      expect(github.dispatched()).toEqual([DEV_HEAD])
    },
  )

  test("#given the trigger commit was already dispatched by the sweep #when the trigger fires #then it picks nothing", () => {
    const result = pick("workflow_run", { status: "completed", conclusion: "success" }, [
      { context: "beta-release", state: "pending" },
    ])
    expect(result.status, result.text).toBe(0)
    expect(result.outputs.head_sha).toBeUndefined()
  })

  test("#given a trigger and a sweep that both picked one commit before either dispatched #when their dispatchers run #then exactly one beta is dispatched", () => {
    const fromTrigger = pick("workflow_run", { status: "completed", conclusion: "success" }, [], DEV_HEAD)
    const fromSweep = pick("schedule", { status: "completed", conclusion: "success" }, [])
    expect([fromTrigger.outputs.head_sha, fromSweep.outputs.head_sha]).toEqual([DEV_HEAD, DEV_HEAD])

    // Both requests wait in the commit's concurrency group; GitHub admits them one at a time, so the second runs
    // only after the first finished. Without the re-check inside that group, the second dispatches the same beta.
    const github = sharedGitHub()
    serializedDispatcher(github, fromTrigger.outputs.head_sha ?? "")
    serializedDispatcher(github, fromSweep.outputs.head_sha ?? "")
    expect(github.dispatched()).toEqual([DEV_HEAD])
  })

  test("#given the statuses cannot be read #when the sweep runs #then the step fails and picks nothing", () => {
    const result = runStepIn(
      roots,
      step("beta-pick", "pick").run,
      { GH_REPO: "code-yeongyu/oh-my-openagent", EVENT_NAME: "schedule" },
      `gh() { printf '%s\\n' "$*" >> "$CALLS"; case "$*" in
        ${devHeadReads(DEV_HEAD)}
        *"/statuses?per_page=100"*) echo "gh: Server Error (HTTP 502)" >&2; return 1 ;;
      esac; }`,
    )
    expect(result.calls).toContain(`commits/${DEV_HEAD}/statuses`)
    expect(result.text).toContain("HTTP 502")
    expect(result.status).not.toBe(0)
    expect(result.outputs.head_sha).toBeUndefined()
  })
})

/** #16694: the latest stable release's tag compared with the candidate commit, as GitHub's compare API answers it. */
function newer(compare: string | "unreadable", latest: string | "unreadable" = "v5.1.149") {
  const stubs = `gh() { printf '%s\\n' "$*" >> "$CALLS"; case "$*" in
    "api repos/code-yeongyu/oh-my-openagent/releases/latest --jq .tag_name") ${latest === "unreadable" ? "return 1" : `printf '%s\\n' "${latest}"`} ;;
    "api repos/code-yeongyu/oh-my-openagent/compare/${latest}...${DEV_HEAD} --jq .status") ${compare === "unreadable" ? "return 1" : `printf '%s\\n' "${compare}"`} ;;
    *) return 1 ;;
  esac; }`
  return runStepIn(
    roots,
    step("beta-from-green-dev", "newer").run,
    { GH_REPO: "code-yeongyu/oh-my-openagent", HEAD_SHA: DEV_HEAD },
    stubs,
  )
}

describe.skipIf(POSIX_WORKFLOW_ONLY)(
  "publish.yml beta never rebuilds what the latest stable release contains (#16694)",
  () => {
    test.each(["identical", "behind"])(
      "#given a commit the latest stable tag already has (%s) #then no beta goes on",
      (compare) => {
        const run = newer(compare)
        expect(run.status, run.text).toBe(0)
        expect(run.outputs.newer).toBeUndefined()
        expect(run.text).toContain("already contains it")
      },
    )

    test.each(["ahead", "diverged"])(
      "#given a commit with work the latest stable lacks (%s) #then the beta goes on",
      (compare) => {
        const run = newer(compare)
        expect(run.status, run.text).toBe(0)
        expect(run.outputs.newer).toBe("true")
      },
    )

    test.each([
      ["the latest release", "ahead", "unreadable"],
      ["the comparison", "unreadable", "v5.1.149"],
    ] as const)(
      "#given %s cannot be read #then the step fails and nothing is marked newer",
      (_what, compare, latest) => {
        const run = newer(compare, latest)
        expect(run.status).not.toBe(0)
        expect(run.outputs.newer).toBeUndefined()
      },
    )

    test.each(["", "null"])(
      "#given the latest release answers no tag name (%j) #then the step fails before comparing and nothing is marked newer",
      (latest) => {
        const run = newer("ahead", latest)
        expect(run.status).not.toBe(0)
        expect(run.outputs.newer).toBeUndefined()
        expect(run.text).toContain("has no tag name")
      },
    )

    test.each(["", "null", "unknown"])(
      "#given the comparison answers an unexpected status (%j) #then the step fails instead of skipping and nothing is marked newer",
      (compare) => {
        const run = newer(compare)
        expect(run.status).not.toBe(0)
        expect(run.outputs.newer).toBeUndefined()
        expect(run.text).not.toContain("already contains it")
        expect(run.text).toContain("unexpected status")
      },
    )
  },
)

describe("automated beta omo-ai skip guard (#17457)", () => {
  test("dispatches automated beta with skip_omo_ai=true", () => {
    const run = step("beta-from-green-dev", "dispatch").run
    expect(run).toContain("-f 'inputs[channel]=beta'")
    expect(run).toContain("-f 'inputs[skip_omo_ai]=true'")
  })

  test("keeps manual workflow_dispatch skip_omo_ai default false and stable guard", () => {
    expect(workflow.on.workflow_dispatch.inputs.skip_omo_ai.default).toBe(false)
    const guard =
      job("release-metadata").steps.find((candidate) => candidate.name === "Refuse unsafe omo-ai skip modes")?.run ?? ""
    expect(guard).toContain('[ "${CHANNEL:-stable}" = "beta" ]')
    expect(guard).toContain("skip_omo_ai=true is allowed only for channel=beta")
  })
})
