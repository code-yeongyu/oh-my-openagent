/// <reference types="bun-types" />

// The light set per dev commit (#16412 decision, 2026-12-12): a dev push runs the light set; the seven Linux test jobs
// run with the platform matrix on the newest commit (ci-platform.yml), on pull requests and on release CI. Evaluated
// with the workflow's own expressions, so a gate edit that drops a test job from pull requests, or keeps it on every
// dev push, fails here.
import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { load } from "js-yaml"
import { evaluate } from "../test-support/github-expression"

type Job = { if?: string; needs?: string[] | string; steps?: { env?: Record<string, string> }[] }
const jobs = (
  load(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8")) as { jobs: Record<string, Job> }
).jobs
const LINUX_TESTS = ["test-linux", "senpi-eq", "senpi-tests-linux"]
const LIGHT = ["Lint ratchet", "typecheck", "build", "senpi-bundle-check", "omo-ai-payload-check"]
const gate = (id: string, outputs: Record<string, string>) =>
  jobs[id]?.if === undefined ? true : Boolean(evaluate(jobs[id].if, { github: {}, needs: { "ci-mode": { outputs } } }))
const lightDevPush = { run_heavy: "true", run_tests: "false", full_matrix: "false" }
const pullRequest = { run_heavy: "true", run_tests: "true", full_matrix: "false" }
const platformRun = { run_heavy: "true", run_tests: "true", full_matrix: "true" }
const idOf = (name: string) =>
  Object.entries(jobs).find(([id, job]) => id === name || (job as { name?: string }).name === name)?.[0] ?? name

describe("#given ci.yml's Linux test jobs", () => {
  test.each(LINUX_TESTS)(
    "#when %s is gated #then it skips on a light dev push and runs on a pull request and the platform run",
    (id) => {
      expect(gate(id, lightDevPush)).toBe(false)
      expect(gate(id, pullRequest)).toBe(true)
      expect(gate(id, platformRun)).toBe(true)
    },
  )

  test.each(LIGHT)("#when the light job %s is gated #then it runs on every dev push", (name) => {
    expect(gate(idOf(name), lightDevPush)).toBe(true)
  })
})

// The status script (.github/scripts/ci-macos-status.sh) is the real consumer: run it with the env each Linux status
// job passes. It is bash, run by ubuntu status jobs only.
const STATUS = new URL("../.github/scripts/ci-macos-status.sh", import.meta.url).pathname
function judge(id: string, outputs: Record<string, string>, results: Record<string, string>) {
  const env = jobs[id]?.steps?.find((step) => step.env?.["RUN_HEAVY"] !== undefined)?.env ?? {}
  const needs = Object.fromEntries([
    ["ci-mode", { outputs: { ...outputs, runtime_touching: "true" } }],
    ...Object.entries(results).map(([job, result]) => [job, { result, outputs: {} }]),
  ])
  const context = {
    github: {},
    needs,
    matrix: { os: "ubuntu-latest" },
    steps: { coverage: { outcome: results["coverage"] ?? "" } },
  }
  // An env value may hold several ${{ }} segments; GitHub resolves each, and an absent value renders empty.
  const render = (value: string) =>
    value.replace(/\$\{\{\s*([\s\S]+?)\s*\}\}/g, (_, body: string) => String(evaluate(body, context) ?? ""))
  const resolved = Object.fromEntries(Object.entries(env).map(([key, value]) => [key, render(value)]))
  return spawnSync("bash", [STATUS], {
    env: { ...process.env, ...resolved, GITHUB_STEP_SUMMARY: "/dev/null" },
    encoding: "utf8",
    cwd: new URL("..", import.meta.url).pathname,
  })
}
const skippedTests = {
  "test-linux": "skipped",
  "senpi-eq": "skipped",
  "senpi-tests-linux": "skipped",
  "senpi-bundle-check": "success",
}

describe.skipIf(process.platform === "win32")("#given the Linux status jobs", () => {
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
