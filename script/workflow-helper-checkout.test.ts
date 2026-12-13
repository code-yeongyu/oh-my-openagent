/// <reference types="bun-types" />

// Release and CI contract (#16572 review): a job runs on a fresh runner, so a step that sources or runs a repository
// file (.github/scripts/*, script/*) needs a checkout earlier in the same job that delivers that path. A checkout in
// another job does not populate this one.

import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"

const workflowsDir = new URL("../.github/workflows/", import.meta.url)
const REPO_FILE = /(?:^|[\s"'=(/$}])((?:\.github\/scripts|script)\/[\w./-]+\.(?:sh|mjs|cjs|js|ts))\b/g

type Step = { readonly uses?: string; readonly run?: string; readonly with?: Record<string, unknown> }
type Job = { readonly steps?: readonly Step[] }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function jobsOf(file: string): Record<string, Job> {
  const parsed: unknown = Bun.YAML.parse(readFileSync(new URL(file, workflowsDir), "utf8"))
  const jobs = isRecord(parsed) ? parsed["jobs"] : undefined
  return isRecord(jobs) ? (jobs as Record<string, Job>) : {}
}

function checkoutCovers(step: Step, path: string): boolean {
  const sparse = String(step.with?.["sparse-checkout"] ?? "")
    .split("\n")
    .map((line) => line.trim().replace(/\/$/, ""))
    .filter(Boolean)
  return sparse.length === 0 || sparse.some((root) => path === root || path.startsWith(`${root}/`))
}

function uncheckedRepoFiles(): string[] {
  const offenders: string[] = []
  for (const file of readdirSync(workflowsDir).filter((name) => /\.ya?ml$/.test(name))) {
    for (const [jobName, job] of Object.entries(jobsOf(file))) {
      const checkouts: Step[] = []
      for (const step of job.steps ?? []) {
        if ((step.uses ?? "").startsWith("actions/checkout")) checkouts.push(step)
        if (typeof step.run !== "string") continue
        for (const match of step.run.matchAll(REPO_FILE)) {
          const path = match[1] ?? ""
          if (!checkouts.some((checkout) => checkoutCovers(checkout, path)))
            offenders.push(`${file} ${jobName}: ${path}`)
        }
      }
    }
  }
  return [...new Set(offenders)]
}

describe("repository files used by workflow steps", () => {
  test("#given every workflow job #when a step runs a repository file #then an earlier checkout in that job delivers it", () => {
    expect(uncheckedRepoFiles()).toEqual([])
  })
})
