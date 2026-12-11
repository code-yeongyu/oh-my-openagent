/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { z } from "zod"

/**
 * Security contract (#16569): the release path may run on third-party runners (InstaBox) because this public repository
 * lets only trusted events reach them. A job on such a runner must sit in a workflow no pull_request can start, and on a
 * workflow_run (which also fires for a fork PR's CI) only the beta dispatcher, on a hosted runner, may run.
 */

const DEDICATED = /instabox|blacksmith|self-hosted/
const TRUSTED_TRIGGERS = new Set(["workflow_dispatch", "workflow_call", "workflow_run"])

const Job = z
  .object({
    if: z.string().optional(),
    needs: z.union([z.string(), z.array(z.string())]).optional(),
    "runs-on": z.unknown().optional(),
    uses: z.string().optional(),
    strategy: z.unknown().optional(),
  })
  .passthrough()
const Workflow = z.object({ on: z.unknown(), jobs: z.record(z.string(), Job) }).passthrough()

const dir = new URL("../.github/workflows/", import.meta.url)
const workflows = readdirSync(dir)
  .filter((name) => /\.ya?ml$/.test(name))
  .map((name) => ({ name, workflow: Workflow.parse(Bun.YAML.parse(readFileSync(new URL(name, dir), "utf8"))) }))

function triggers(on: unknown): Record<string, unknown> {
  if (typeof on === "string") return { [on]: null }
  if (Array.isArray(on)) return Object.fromEntries(on.map((event) => [String(event), null]))
  return z.record(z.string(), z.unknown()).parse(on)
}

function asksForDedicated(job: z.infer<typeof Job>): boolean {
  return DEDICATED.test(JSON.stringify(job["runs-on"] ?? "")) || DEDICATED.test(JSON.stringify(job.strategy ?? ""))
}

// ci.yml's release routing (dispatch on a release-ci/ ref) is pinned per event by ci-platform-runner-allocation.test.ts.
const dedicated = workflows
  .filter(({ name }) => name !== "ci.yml")
  .flatMap(({ name, workflow }) =>
    Object.entries(workflow.jobs)
      .filter(([, job]) => asksForDedicated(job))
      .map(([job]) => ({ file: name, job })),
  )

describe("dedicated release runners (#16569)", () => {
  test("#then only release workflows ask for them", () => {
    expect([...new Set(dedicated.map((entry) => entry.file))].sort()).toEqual(["publish-platform.yml"])
  })

  test("#then no workflow that holds a dedicated job can be started by a pull request or a push outside dev, master and release refs", () => {
    for (const file of new Set(dedicated.map((entry) => entry.file))) {
      const on = triggers(workflows.find((entry) => entry.name === file)?.workflow.on)
      for (const [event, filter] of Object.entries(on)) {
        if (event === "push") {
          const branches = z.object({ branches: z.array(z.string()) }).parse(filter).branches
          for (const branch of branches)
            expect({ file, branch }).toMatchObject({ branch: expect.stringMatching(/^(dev|master|release\/.+)$/) })
          continue
        }
        expect({ file, event, trusted: TRUSTED_TRIGGERS.has(event) }).toEqual({ file, event, trusted: true })
      }
    }
  })

  test("#then publish-platform is called only from publish.yml jobs that a workflow_dispatch alone can reach", () => {
    const publish = workflows.find((entry) => entry.name === "publish.yml")?.workflow
    if (!publish) throw new Error("publish.yml is missing")
    const callers = Object.entries(publish.jobs).filter(([, job]) => job.uses?.endsWith("/publish-platform.yml"))
    expect(callers.length).toBeGreaterThan(0)
    for (const [name, job] of callers)
      expect({ name, dispatchOnly: (job.if ?? "").includes("inputs.prepared_release_sha != ''") }).toEqual({
        name,
        dispatchOnly: true,
      })
    for (const { name, workflow } of workflows.filter((entry) => entry.name !== "publish.yml"))
      for (const [job, definition] of Object.entries(workflow.jobs))
        expect({ name, job, calls: definition.uses?.endsWith("/publish-platform.yml") ?? false }).toEqual({
          name,
          job,
          calls: false,
        })
  })

  test("#then on a workflow_run only the hosted beta dispatcher runs, and every other root job requires workflow_dispatch", () => {
    const publish = workflows.find((entry) => entry.name === "publish.yml")?.workflow
    if (!publish) throw new Error("publish.yml is missing")
    // A dispatch-only publish.yml cannot be started by a fork's CI; the per-job gate matters once workflow_run starts it.
    if (!("workflow_run" in triggers(publish.on))) return
    for (const [name, job] of Object.entries(publish.jobs)) {
      const needs = job.needs === undefined ? [] : typeof job.needs === "string" ? [job.needs] : job.needs
      if (name === "beta-from-green-dev") {
        expect(asksForDedicated(job)).toBe(false)
        expect(job.if ?? "").toContain("github.event.workflow_run.event == 'push'")
        continue
      }
      if (needs.length === 0)
        expect({ name, gate: job.if ?? "" }).toMatchObject({
          gate: expect.stringContaining("github.event_name == 'workflow_dispatch'"),
        })
    }
  })
})
