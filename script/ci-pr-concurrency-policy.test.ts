/// <reference types="bun-types" />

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
const baseOutputs = {
  macos_runner: "macos-latest",
  macos_15_runner: "macos-15",
  windows_runner: "windows-latest",
  linux_runner: '"ubuntu-26.04"',
  run_heavy: "true",
  full_matrix: "true",
  macos_matrix: "true",
  windows_matrix: "true",
}
const needs = { "ci-mode": { outputs: baseOutputs } }
const pullRequest = { event_name: "pull_request", run_id: "11", run_attempt: "1", ref: "refs/pull/7/merge" }

function groupOf(job: Job, github: object, matrix: Record<string, unknown>): string {
  const raw = field(field(job, "concurrency"), "group")
  return raw === undefined ? "" : interpolate(raw, { github, needs, matrix })
}

function directNeeds(job: Job): string[] {
  const raw = field(job, "needs")
  if (typeof raw === "string") return [raw]
  if (Array.isArray(raw)) return raw.filter((item): item is string => typeof item === "string")
  return []
}

function transitiveNeeds(name: string): Set<string> {
  const seen = new Set<string>()
  const stack = [...directNeeds(jobs[name] ?? {})]
  while (stack.length > 0) {
    const next = stack.pop()
    if (next === undefined || seen.has(next)) continue
    seen.add(next)
    for (const parent of directNeeds(jobs[next] ?? {})) stack.push(parent)
  }
  return seen
}

describe("same-run collision and pre-start cancellation guards (#17413)", () => {
  test("#given a pull request #then no two concurrently-eligible jobs in the same run share a concurrency group", () => {
    const entries: { readonly id: string; readonly label: string; readonly group: string }[] = []
    for (const [id, job] of Object.entries(jobs)) {
      for (const matrix of matrixRows(job)) {
        const group = groupOf(job, pullRequest, matrix)
        if (group === "") continue
        const suffix = matrix["target"] ? ` (${String(matrix["target"])})` : ""
        entries.push({ id, label: `${id}${suffix}`, group })
      }
    }
    const collisions: string[] = []
    for (let i = 0; i < entries.length; i += 1) {
      const a = entries[i]
      if (a === undefined) continue
      const aNeeds = transitiveNeeds(a.id)
      for (let j = i + 1; j < entries.length; j += 1) {
        const b = entries[j]
        if (b === undefined || a.group !== b.group) continue
        const bNeeds = transitiveNeeds(b.id)
        if (!aNeeds.has(b.id) && !bNeeds.has(a.id)) collisions.push(`${a.label} & ${b.label} -> ${a.group}`)
      }
    }
    expect(collisions).toEqual([])
  })

  test("#given native-binary-parity #then it waits for macos-combined-3 and runs after success, failure, or skip without leaking on cancel", () => {
    const parity = jobs["native-binary-parity"]
    if (parity === undefined) throw new Error("native-binary-parity job missing")
    expect(directNeeds(parity)).toContain("macos-combined-3")
    expect(field(field(parity, "concurrency"), "queue")).toBe("max")

    const evalParity = (
      macosResult: "success" | "failure" | "skipped" | "cancelled",
      overrides: Record<string, string> = {},
    ) =>
      Boolean(
        evaluate(field(parity, "if"), {
          github: pullRequest,
          needs: {
            "ci-mode": { outputs: { ...baseOutputs, ...overrides } },
            "macos-combined-3": { result: macosResult },
          },
        }),
      )

    expect(evalParity("success")).toBe(true)
    expect(evalParity("failure")).toBe(true)
    expect(evalParity("skipped", { macos_matrix: "false", windows_matrix: "true", full_matrix: "true" })).toBe(true)
    expect(evalParity("cancelled")).toBe(false)
    expect(evalParity("success", { run_heavy: "false" })).toBe(false)
    expect(evalParity("success", { full_matrix: "false" })).toBe(false)
  })

  test("#given overlapping pull requests #then no Windows job shares a cross-PR concurrency group", () => {
    const otherPr = { event_name: "pull_request", run_id: "22", run_attempt: "1", ref: "refs/pull/8/merge" }
    const windowsLegs: { readonly job: Job; readonly matrix: Record<string, unknown> }[] = []
    for (const job of Object.values(jobs)) {
      for (const matrix of matrixRows(job)) {
        const runner = String(interpolate(job["runs-on"], { github: pullRequest, needs, matrix }))
        if (/^windows/.test(runner)) windowsLegs.push({ job, matrix })
      }
    }
    expect(windowsLegs.length).toBeGreaterThan(0)
    for (const { job, matrix } of windowsLegs) {
      const g1 = groupOf(job, pullRequest, matrix)
      const g2 = groupOf(job, otherPr, matrix)
      if (g1 !== "") {
        expect(g1).not.toContain("ci-pr-")
        expect(g1).not.toBe(g2)
      }
    }
  })
})
