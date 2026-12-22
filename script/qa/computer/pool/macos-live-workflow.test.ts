import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { z } from "zod"

import { IMAGES } from "../probes/hosted-macos-live-ledger.ts"
import { RUNS } from "./macos-live-set.ts"

const stepSchema = z.object({ uses: z.string().optional(), run: z.string().optional(), with: z.unknown().optional() })
const jobSchema = z.object({
  if: z.string().optional(),
  permissions: z.unknown().optional(),
  "timeout-minutes": z.number(),
  strategy: z.object({ matrix: z.object({ os: z.array(z.string()) }) }).optional(),
  steps: z.array(stepSchema),
})
const ROOT = join(import.meta.dir, "../../../..")
const text = readFileSync(join(ROOT, ".github/workflows/computer-live-macos-legs.yml"), "utf8")
const workflow = z
  .object({ on: z.record(z.string(), z.unknown()), permissions: z.unknown(), jobs: z.record(z.string(), jobSchema) })
  .parse(Bun.YAML.parse(text))
const jobs = Object.values(workflow.jobs)

describe("the macOS live legs' workflow", () => {
  test("a pull request, a fork's included, never reaches a macOS runner, a secret or a writing token", () => {
    expect(Object.keys(workflow.on).sort()).toEqual(["pull_request", "workflow_dispatch"])
    const onPullRequest = Object.entries(workflow.jobs).filter(([, job]) => !job.if?.includes("'workflow_dispatch'"))
    expect(onPullRequest.map(([name]) => name)).toEqual(["judge-tests"])
    expect(workflow.permissions).toEqual({ contents: "read" })
    expect(jobs.map((job) => job.permissions)).toEqual(jobs.map(() => undefined))
    expect(text).not.toMatch(/\bsecrets\b|github\.token/)
  })

  test("every action is pinned to a commit and no checkout keeps its credentials", () => {
    const uses = jobs.flatMap((job) => job.steps.filter((step) => step.uses !== undefined))
    expect(uses.filter((step) => !/@[0-9a-f]{40}$/.test(step.uses ?? ""))).toEqual([])
    const checkouts = uses.filter((step) => step.uses?.startsWith("actions/checkout@"))
    expect(checkouts.map((step) => step.with)).toEqual(jobs.map(() => ({ "persist-credentials": false })))
  })

  test("the judge's tests are named so that Bun runs them all", () => {
    const command = workflow.jobs["judge-tests"]?.steps.find((step) => step.run?.startsWith("bun test"))?.run ?? ""
    const names = command.split(/\s+/).filter((word) => word.includes("/"))
    expect(names.length).toBeGreaterThan(1)
    // Bun takes `./name` as a path, and skips one that does not exist without a word. Only a bare name is a prefix.
    expect(names.filter((name) => name.startsWith("./") && !existsSync(join(ROOT, name)))).toEqual([])
  })

  test("both images run, with room for every command's own limit", () => {
    const { legs } = workflow.jobs
    expect(legs?.strategy?.matrix.os).toEqual([...IMAGES])
    const limits = Object.values(RUNS).reduce((sum, { limitMs }) => sum + limitMs, 0) / 60_000
    expect(legs?.["timeout-minutes"]).toBeGreaterThanOrEqual(limits + 30)
  })
})
