/// <reference types="bun-types" />

// The pull-request macOS slot cap (#16737): the account has five hosted macOS runners for every repository, so pull
// requests may hold at most three. Every ci.yml job that can take a macOS runner on a pull request must sit in one of
// three repository-wide concurrency groups with `queue: max` (pending legs wait in order instead of being cancelled);
// every other event must get a group of its own so pushes, dev's platform run and release CI are never held.
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { load } from "js-yaml"
import { evaluate, interpolate } from "../test-support/github-expression"

type Job = Record<string, unknown>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function field(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined
}

function readJobs(): Record<string, Job> {
  const parsed: unknown = load(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"))
  const found = field(parsed, "jobs")
  if (!isRecord(found)) throw new Error("ci.yml must define jobs")
  const result: Record<string, Job> = {}
  for (const [name, job] of Object.entries(found)) if (isRecord(job)) result[name] = job
  return result
}

// The legs of a static matrix: its axes crossed, then its include rows (no job here combines the two or excludes).
function matrixRows(job: Job): Record<string, unknown>[] {
  const matrix = field(field(job, "strategy"), "matrix")
  if (!isRecord(matrix)) return [{}]
  const { include, ...axes } = matrix
  let rows: Record<string, unknown>[] = [{}]
  for (const [key, values] of Object.entries(axes))
    if (Array.isArray(values)) rows = rows.flatMap((row) => values.map((value: unknown) => ({ ...row, [key]: value })))
  return Array.isArray(include) ? include.filter(isRecord) : rows
}

const jobs = readJobs()
const needs = {
  "ci-mode": {
    outputs: {
      macos_runner: "macos-latest",
      macos_15_runner: "macos-15",
      windows_runner: "windows-latest",
      linux_runner: '"ubuntu-26.04"',
      run_heavy: "true",
      full_matrix: "true",
      macos_matrix: "true",
      windows_matrix: "true",
    },
  },
}
const pullRequest = { event_name: "pull_request", run_id: "11", run_attempt: "1", ref: "refs/pull/7/merge" }
const devPush = { event_name: "push", run_id: "12", run_attempt: "1", ref: "refs/heads/dev" }
const releaseDispatch = {
  event_name: "workflow_dispatch",
  run_id: "13",
  run_attempt: "1",
  ref: "refs/heads/release-ci/x",
}

// Every (job, matrix leg) whose runner resolves to a hosted macOS label on a pull request.
function macosLegs(): { name: string; job: Job; matrix: Record<string, unknown> }[] {
  const legs = []
  for (const [name, job] of Object.entries(jobs)) {
    for (const matrix of matrixRows(job)) {
      const runner = String(interpolate(job["runs-on"], { github: pullRequest, needs, matrix }))
      if (/^macos/.test(runner)) legs.push({ name, job, matrix })
    }
  }
  return legs
}

// github.job is empty when GitHub evaluates a job-level concurrency group, so the group is rendered without it.
function groupOf(job: Job, github: object, matrix: Record<string, unknown>, context: object = needs): string {
  return interpolate(field(field(job, "concurrency"), "group"), { github, needs: context, matrix })
}

describe("pull-request macOS slots", () => {
  test("#given a pull request #then its macOS legs resolve to exactly three queued slot groups", () => {
    const legs = macosLegs()
    expect(legs.map(({ name, matrix }) => `${name}${matrix["target"] ? ` (${matrix["target"]})` : ""}`).sort()).toEqual(
      ["macos-combined-1", "macos-combined-2", "macos-combined-3", "native-binary-parity (darwin-arm64)"],
    )
    for (const { job } of legs) expect(field(field(job, "concurrency"), "queue")).toBe("max")
    const groups = legs.map(({ job, matrix }) => groupOf(job, pullRequest, matrix))
    expect([...new Set(groups)].sort()).toEqual(["ci-pr-macos-slot-1", "ci-pr-macos-slot-2", "ci-pr-macos-slot-3"])
  })

  test.each([
    { name: "a dev push", github: devPush },
    { name: "a release-ci dispatch", github: releaseDispatch },
  ])("#given $name #then every macOS leg gets a group of its own", ({ github }) => {
    const groups = macosLegs().map(({ job, matrix }) => groupOf(job, github, matrix))
    expect(groups.some((group) => group.startsWith("ci-pr-macos-slot"))).toBe(false)
    expect(new Set(groups).size).toBe(groups.length)
  })

  test("#given the slot groups #then none cancels a leg, so a pull request's verdict stays complete", () => {
    for (const { job } of macosLegs()) expect(field(field(job, "concurrency"), "cancel-in-progress")).not.toBe(true)
  })

  test("#given a trusted pull request whose macOS legs OMO_MACOS_RUNNER switched #then none holds a hosted slot (#16742)", () => {
    const switched = {
      "ci-mode": {
        outputs: { ...needs["ci-mode"].outputs, macos_runner: "instabox-macos", macos_15_runner: "instabox-macos" },
      },
    }
    const groups = macosLegs().map(({ job, matrix }) => groupOf(job, pullRequest, matrix, switched))
    expect(groups.some((group) => group.startsWith("ci-pr-macos-slot"))).toBe(false)
    expect(new Set(groups).size).toBe(groups.length)
  })

  test("#given the Windows parity leg on a pull request #then it is not held by a macOS slot", () => {
    const parity = jobs["native-binary-parity"]
    if (parity === undefined) throw new Error("native-binary-parity job missing")
    expect(groupOf(parity, pullRequest, { target: "windows-x64" })).not.toContain("slot")
  })
})

// The dev ruleset's required contexts (rules/branches/dev, 2026-12-14).
const REQUIRED = [
  "Lint ratchet",
  "typecheck",
  "build",
  "codex-compatibility (ubuntu-latest, full)",
  "senpi-compatibility (ubuntu-latest)",
  "test (ubuntu-latest, 1/2)",
  "test (ubuntu-latest, 2/2)",
]

// The check names a pull-request run reports for one pair of OS flags, rendered as GitHub names matrix jobs.
function checkNames(macos: boolean, windows: boolean): Map<string, string> {
  const outputs = {
    ...needs["ci-mode"].outputs,
    full_matrix: String(macos || windows),
    macos_matrix: String(macos),
    windows_matrix: String(windows),
    run_tests: "true",
  }
  const context = { github: pullRequest, needs: { "ci-mode": { outputs } } }
  const names = new Map<string, string>()
  for (const [id, job] of Object.entries(jobs)) {
    const condition = field(job, "if")
    let scheduled = true
    try {
      if (condition !== undefined) scheduled = Boolean(evaluate(condition, context))
    } catch {
      continue
    }
    if (!scheduled) continue
    const template = String(field(job, "name") ?? id)
    for (const matrix of matrixRows(job)) {
      const values = Object.values(matrix).map(String)
      const rendered = interpolate(template, { ...context, matrix })
      names.set(template.includes("${{") || values.length === 0 ? rendered : `${rendered} (${values.join(", ")})`, id)
    }
  }
  return names
}

describe("R7: required and status check names exist in every OS mode", () => {
  const statuses = [...checkNames(true, true)].filter(([, id]) => id.endsWith("-status")).map(([name]) => name)
  test.each([
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ])("#given macOS %p and Windows %p #then every required and status context reports", (macos, windows) => {
    const names = checkNames(macos, windows)
    for (const name of [...REQUIRED, ...statuses]) expect(names.has(name), name).toBe(true)
  })
})

describe("per-OS gates", () => {
  const ciMode = (macos: boolean, windows: boolean) => ({
    "ci-mode": {
      outputs: { ...needs["ci-mode"].outputs, macos_matrix: String(macos), windows_matrix: String(windows) },
    },
  })
  const runs = (name: string, macos: boolean, windows: boolean) =>
    evaluate(field(jobs[name], "if"), { github: pullRequest, needs: ciMode(macos, windows) })

  test.each(["macos-combined-1", "macos-combined-2", "macos-combined-3"])(
    "#given %s #then it follows macos_matrix only",
    (name) => {
      expect(runs(name, true, false)).toBe(true)
      expect(runs(name, false, true)).toBe(false)
    },
  )

  test.each(["test-windows-1", "test-windows-2", "senpi-tests-windows"])(
    "#given %s #then it follows windows_matrix only",
    (name) => {
      expect(runs(name, false, true)).toBe(true)
      expect(runs(name, true, false)).toBe(false)
    },
  )
})
