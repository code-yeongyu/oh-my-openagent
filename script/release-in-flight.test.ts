/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { findReleaseInFlight, type WorkflowRunSummary } from "./release-in-flight.mjs"

const cli = fileURLToPath(new URL("./release-in-flight.mjs", import.meta.url))

const SELF = 49687834700

function run(overrides: Partial<WorkflowRunSummary>): WorkflowRunSummary {
  return {
    id: 49687764080,
    status: "in_progress",
    conclusion: null,
    event: "workflow_dispatch",
    display_title: "release 5.1.130 beta",
    html_url: "https://github.com/code-yeongyu/oh-my-openagent/actions/runs/49687764080",
    ...overrides,
  }
}

describe("findReleaseInFlight (#16953 case 5)", () => {
  test("#given no other publish run #then the beta dispatches", () => {
    expect(findReleaseInFlight([], SELF)).toBeNull()
  })

  test.each([
    {
      name: "an in-progress pinned beta (run 49687764080, tag v5.1.130)",
      status: "in_progress",
      title: "release 5.1.130 beta",
    },
    { name: "a queued stable release (run 49661483150)", status: "queued", title: "release patch" },
    { name: "a release waiting on an environment", status: "waiting", title: "release 5.1.131" },
    { name: "a pending release behind the concurrency group", status: "pending", title: "release patch beta" },
    { name: "a just-requested release", status: "requested", title: "release patch" },
  ])("#given $name #then the beta is skipped and that run is named", ({ status, title }) => {
    const blocker = run({ status, display_title: title })
    expect(findReleaseInFlight([blocker], SELF)).toEqual(blocker)
  })

  test.each(["success", "failure", "cancelled"])(
    "#given a completed release that ended %s #then the beta dispatches",
    (conclusion) => {
      expect(findReleaseInFlight([run({ status: "completed", conclusion })], SELF)).toBeNull()
    },
  )

  test("#given only this trigger run and another beta trigger in flight #then neither blocks: triggers are not releases", () => {
    const runs = [
      run({ id: SELF, event: "workflow_run", display_title: "beta trigger aaaa" }),
      run({ id: SELF + 1, event: "workflow_run", display_title: "beta trigger bbbb" }),
    ]
    expect(findReleaseInFlight(runs, SELF)).toBeNull()
  })

  test.each(["in_progress", "waiting", "queued"])(
    "#given a beta sweep run (event schedule) that is %s #then it does not block: a sweep only dispatches",
    (status) => {
      const sweep = run({ id: SELF + 2, event: "schedule", status, display_title: "beta sweep" })
      expect(findReleaseInFlight([sweep], SELF)).toBeNull()
    },
  )

  test("#given a beta sweep and a real release in flight #then only the release is named", () => {
    const sweep = run({ id: 49600000001, event: "schedule", display_title: "beta sweep" })
    const release = run({ id: 49687764080, status: "queued", display_title: "release patch" })
    expect(findReleaseInFlight([sweep, release], SELF)).toEqual(release)
  })

  test("#given a queued probe even after cancellation failed #then only a publish run blocks the beta", () => {
    const probe = { ...run({ id: 1, status: "queued" }), path: ".github/workflows/release-probe.yml" }
    const publish = { ...run({ id: 2 }), path: ".github/workflows/publish.yml" }
    expect(findReleaseInFlight([probe], SELF)).toBeNull()
    expect(findReleaseInFlight([probe, publish], SELF)).toEqual(publish)
  })

  test("#given several releases in flight #then the oldest run is named", () => {
    const older = run({ id: 49661483150, status: "queued", display_title: "release patch" })
    const newer = run({ id: 49687764080 })
    expect(findReleaseInFlight([newer, run({ id: 49600000000, status: "completed" }), older], SELF)).toEqual(older)
  })
})

describe("release-in-flight CLI", () => {
  function cliRun(stdin: string) {
    return spawnSync("node", [cli, String(SELF)], { input: stdin, encoding: "utf8", timeout: 10_000 })
  }

  test("#given an in-flight release on stdin #then it prints blocked=true and a reason naming the run", () => {
    const result = cliRun(JSON.stringify([run({})]))
    expect(result.status, result.stderr).toBe(0)
    const lines = result.stdout.trimEnd().split("\n")
    expect(lines[0]).toBe("blocked=true")
    expect(lines[1]).toStartWith("reason=publish run 49687764080 (release 5.1.130 beta) is in_progress: ")
    expect(lines[1]).toContain("https://github.com/code-yeongyu/oh-my-openagent/actions/runs/49687764080")
  })

  test("#given no in-flight release #then it prints blocked=false", () => {
    const result = cliRun(JSON.stringify([run({ status: "completed" })]))
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toBe("blocked=false\n")
  })

  test.each(["", "{}", "not json"])(
    "#given an unreadable run list %p #then it fails instead of dispatching",
    (stdin) => {
      const result = cliRun(stdin)
      expect(result.status).toBe(1)
      expect(result.stdout).toBe("")
      expect(result.stderr).toContain("::error::")
    },
  )
})
