import { describe, expect, test } from "bun:test"
import { z } from "zod"
import { calls, loadWorkflow } from "./reusable-workflow.test-support"

// ci-platform.yml calls ci.yml as a reusable workflow. A called job may not ask for more GITHUB_TOKEN permission than
// the caller grants, or GitHub fails the whole run at startup with no job (run 49330503266 after #16806 added a job
// asking for actions: write). GitHub checks conditional jobs too, before it evaluates their conditions.

const scopes = z.record(z.string(), z.enum(["none", "read", "write"]))
const LEVEL = { none: 0, read: 1, write: 2 }

// A job's permissions replace the workflow defaults. Even an empty map is an explicit override.
function effective(permissions: unknown, defaults: unknown) {
  const value = permissions === undefined ? defaults : permissions
  return scopes.parse(value === undefined ? {} : value)
}

type Call = Omit<(typeof calls)[number], "passed">

function missingGrants(call: Call, target: ReturnType<typeof loadWorkflow>) {
  const grant = effective(call.permissions, call.defaults)
  const requests = [
    { where: call.callee, scopes: effective(target.permissions, undefined) },
    ...Object.entries(target.jobs).map(([name, job]) => ({
      where: `${call.callee}/${name}`,
      scopes: effective(job.permissions, target.permissions),
    })),
  ]
  return requests.flatMap(({ where, scopes }) =>
    Object.entries(scopes)
      .filter(([scope, level]) => LEVEL[level] > LEVEL[grant[scope] ?? "none"])
      .map(([scope, level]) => `${call.caller} -> ${where}: ${scope}: ${level} not granted`),
  )
}

describe("local reusable workflow permissions (#16811, #16818)", () => {
  for (const call of calls) {
    test(`${call.caller} -> ${call.callee} grants the workflow and every nested job their requested scopes`, () => {
      expect(missingGrants(call, loadWorkflow(call.callee))).toEqual([])
    })
  }

  test("the dev platform call grants only the three required write scopes", () => {
    const platform = calls.find((call) => call.caller === "ci-platform.yml/platform")
    expect(platform?.callee).toBe("ci.yml")
    expect(effective(platform?.permissions, platform?.defaults)).toEqual({
      actions: "write",
      contents: "write",
      "pull-requests": "write",
    })
  })

  test("a missing watchdog grant names the caller, nested job and scope even with a permissive default", () => {
    const call = {
      caller: "ci-platform.yml/platform",
      callee: "ci.yml",
      defaults: { actions: "write" },
      permissions: { contents: "write", "pull-requests": "write" },
    }
    const target = { jobs: { "macos-start-watchdog": { permissions: { actions: "write" } } } }
    expect(missingGrants(call, target)).toEqual([
      "ci-platform.yml/platform -> ci.yml/macos-start-watchdog: actions: write not granted",
    ])
  })

  test("an empty caller grant covers neither the callee default nor jobs inheriting it", () => {
    const call = {
      caller: "publish.yml/release",
      callee: "release.yml",
      defaults: { contents: "write" },
      permissions: {},
    }
    const target = { permissions: { contents: "read" }, jobs: { build: {}, noop: { permissions: {} } } }
    expect(missingGrants(call, target)).toEqual([
      "publish.yml/release -> release.yml: contents: read not granted",
      "publish.yml/release -> release.yml/build: contents: read not granted",
    ])
  })
})
