/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { load } from "js-yaml"
import { evaluate, interpolate } from "../test-support/github-expression"
import { hermeticBashEnv, POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"

type Job = { if?: string; needs?: string[] | string; steps?: { run?: string; env?: Record<string, string> }[] }
const jobs = (
  load(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8")) as { jobs: Record<string, Job> }
).jobs
const LINUX_TESTS = ["test-linux", "senpi-eq", "senpi-tests-linux"]
const LIGHT = ["Lint ratchet", "typecheck", "build", "senpi-bundle-check", "omo-ai-payload-check"]
const gate = (id: string, outputs: Record<string, string>) =>
  jobs[id]?.if === undefined ? true : Boolean(evaluate(jobs[id].if, { github: {}, needs: { "ci-mode": { outputs } } }))
const lightDevPush = { run_heavy: "true", run_tests: "false", full_matrix: "false", runtime_touching: "false" }
const runtimeDevPush = { ...lightDevPush, run_tests: "true", runtime_touching: "true" }
const pullRequest = { run_heavy: "true", run_tests: "true", full_matrix: "false" }
const platformRun = { run_heavy: "true", run_tests: "true", full_matrix: "true" }
const idOf = (name: string) =>
  Object.entries(jobs).find(([id, job]) => id === name || (job as { name?: string }).name === name)?.[0] ?? name

describe("#given ci.yml's Linux test jobs", () => {
  test.each(LINUX_TESTS)(
    "#when %s is gated #then it skips on a light dev push and runs on a pull request and the platform run",
    (id) => {
      expect(gate(id, lightDevPush)).toBe(false)
      expect(gate(id, runtimeDevPush)).toBe(true)
      expect(gate(id, pullRequest)).toBe(true)
      expect(gate(id, platformRun)).toBe(true)
    },
  )

  test.each(LIGHT)("#when the light job %s is gated #then it runs on every dev push", (name) => {
    expect(gate(idOf(name), lightDevPush)).toBe(true)
  })
})

function judge(id: string, outputs: Record<string, string>, results: Record<string, string>) {
  const step = jobs[id]?.steps?.find((step) => step.env?.["RUN_HEAVY"] !== undefined)
  if (!step?.run || !step.env) throw new Error(`Missing status step: ${id}`)
  const needs = Object.fromEntries([
    ["ci-mode", { outputs }],
    ...Object.entries(results).map(([job, result]) => [job, { result, outputs: {} }]),
  ])
  const context = {
    github: {},
    needs,
    matrix: { os: "ubuntu-latest" },
    steps: { coverage: { outcome: results["coverage"] ?? "" } },
  }
  const resolved = Object.fromEntries(
    Object.entries(step.env).map(([key, value]) => [key, interpolate(value, context)]),
  )
  const dir = mkdtempSync(join(tmpdir(), "ci-linux-status-"))
  const summary = join(dir, "summary.md")
  try {
    const result = spawnSync("bash", ["-e", "-c", step.run], {
      env: hermeticBashEnv(dir, { ...resolved, GITHUB_STEP_SUMMARY: summary }),
      encoding: "utf8",
      cwd: new URL("..", import.meta.url).pathname,
    })
    return { ...result, summary: readFileSync(summary, "utf8") }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
const skippedTests = {
  "test-linux": "skipped",
  "senpi-eq": "skipped",
  "senpi-tests-linux": "skipped",
  "senpi-bundle-check": "success",
}

describe.skipIf(POSIX_WORKFLOW_ONLY)("#given the Linux status jobs", () => {
  test.each([
    { result: "success", coverage: "success", status: 0 },
    { result: "success", coverage: "skipped", status: 1 },
    { result: "success", coverage: "", status: 1 },
    { result: "failure", coverage: "skipped", status: 1 },
    { result: "skipped", coverage: "skipped", status: 1 },
  ])(
    "#given a runtime push with test-linux=$result and coverage=$coverage #then report and judge both",
    ({ result, coverage, status }) => {
      const verdict = judge("linux-test-status", runtimeDevPush, { "test-linux": result, coverage })
      expect(verdict.status).toBe(status)
      expect(verdict.summary).toContain(`test-linux: ${result}; root shard coverage: ${coverage || "missing"}`)
    },
  )

  test("#given a runtime push incorrectly scheduled as light #then a skipped Linux matrix still fails", () => {
    const verdict = judge("linux-test-status", { ...runtimeDevPush, run_tests: "false" }, skippedTests)
    expect(verdict.status).toBe(1)
    expect(verdict.summary).toContain("tests not run")
  })

  test.each(["linux-test-status", "linux-senpi-status"])(
    "#when %s judges a light dev push #then the skipped tests pass as intended",
    (id) => {
      const result = judge(id, lightDevPush, skippedTests)
      expect(result.status, result.stdout + result.stderr).toBe(0)
    },
  )

  test.each(["linux-test-status", "linux-senpi-status"])(
    "#when %s judges a pull request whose tests were skipped #then it fails",
    (id) => {
      const result = judge(id, pullRequest, skippedTests)
      expect(result.status).not.toBe(0)
    },
  )
})
