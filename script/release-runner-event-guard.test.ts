/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { z } from "zod"

/**
 * Security contract (#16569): release and deploy jobs may run on third-party runners (InstaBox) because this public repository
 * lets only trusted events reach them. A job on such a runner must sit in a workflow no pull_request can start, and on a
 * workflow_run (which also fires for a fork PR's CI) only the beta dispatcher, on a hosted runner, may run.
 */

// Release CI routes both Linux and macOS through ci-mode outputs, including inside matrix expressions.
const DEDICATED = /instabox|blacksmith|self-hosted|needs\.ci-mode\.outputs\.(?:linux|macos)_runner/i
const REUSABLE = ["publish-platform.yml", "installer-mirror.yml"]

const Permissions = z.union([z.enum(["read-all", "write-all"]), z.record(z.string(), z.string())]).optional()
const Job = z
  .object({
    if: z.string().optional(),
    permissions: Permissions,
    needs: z.union([z.string(), z.array(z.string())]).optional(),
    "runs-on": z.unknown().optional(),
    uses: z.string().optional(),
    strategy: z.unknown().optional(),
  })
  .passthrough()
const Workflow = z.object({ on: z.unknown(), permissions: Permissions, jobs: z.record(z.string(), Job) }).passthrough()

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

function canRequestOidc(workflow: z.infer<typeof Workflow>, job: z.infer<typeof Job>): boolean {
  // A job permissions block replaces the workflow defaults, including when the block is empty.
  const permissions = job.permissions ?? workflow.permissions
  return permissions === "write-all" || (typeof permissions === "object" && permissions["id-token"] === "write")
}

const allDedicated = workflows.flatMap(({ name, workflow }) =>
  Object.entries(workflow.jobs)
    .filter(([, job]) => asksForDedicated(job))
    .map(([job]) => ({ file: name, job, workflow })),
)

// ci.yml's release routing (dispatch on a release-ci/ ref) is pinned per event by ci-platform-runner-allocation.test.ts.
const dedicated = allDedicated.filter(({ file }) => file !== "ci.yml")

describe("dedicated release runners (#16569)", () => {
  for (const { file, job, workflow } of allDedicated) {
    test(`#then ${file}/${job} cannot request an OIDC token`, () => {
      const definition = workflow.jobs[job]
      expect(canRequestOidc(workflow, definition)).toBe(false)
      for (const permissions of [{ "id-token": "write" }, "write-all"] as const) {
        expect(canRequestOidc(workflow, { ...definition, permissions })).toBe(true)
        expect(canRequestOidc({ ...workflow, permissions }, { ...definition, permissions: undefined })).toBe(true)
      }
    })
  }

  test("#then the hosted npm publisher retains OIDC for provenance", () => {
    const platform = workflows.find(({ name }) => name === "publish-platform.yml")?.workflow
    if (!platform) throw new Error("publish-platform.yml is missing")
    expect(platform.jobs.publish["runs-on"]).toMatch(/^ubuntu-/)
    expect(canRequestOidc(platform, platform.jobs.publish)).toBe(true)
  })

  test("#then only the release build and production Cloudflare jobs ask for them", () => {
    expect(dedicated.map(({ file, job }) => `${file}/${job}`).sort()).toEqual([
      "ci-platform-rerun.yml/rerun",
      "cutover-target-deploy.yml/deploy",
      "get-worker-deploy.yml/deploy",
      "installer-mirror.yml/channel-maintenance",
      "installer-mirror.yml/mirror",
      "npm-dist-tag-rollback.yml/installer-channel",
      "publish-platform.yml/build",
      "web-deploy.yml/deploy",
    ])
  })

  test("#then dedicated jobs run only on dispatch, reviewed reusable calls or trusted branch pushes", () => {
    for (const file of new Set(dedicated.map((entry) => entry.file))) {
      const on = triggers(workflows.find((entry) => entry.name === file)?.workflow.on)
      for (const [event, filter] of Object.entries(on)) {
        if (event === "workflow_call" && REUSABLE.includes(file)) continue
        // ci-platform-rerun.yml (#16672, #16737) answers CI platform (no pull request can start it) and CI. Its job takes
        // the dedicated runner only for a dev push's completion; a pull request's completion runs hosted (pinned per event,
        // clause by clause, in ci-platform-rerun.test.ts).
        if (event === "workflow_run" && file === "ci-platform-rerun.yml") {
          expect(z.object({ workflows: z.array(z.string()) }).parse(filter).workflows).toEqual(["CI platform", "CI"])
          const platform = workflows.find((entry) => entry.name === "ci-platform.yml")?.workflow
          expect(Object.keys(triggers(platform?.on)).filter((name) => name.startsWith("pull_request"))).toEqual([])
          const runsOn = String(workflows.find((entry) => entry.name === file)?.workflow.jobs.rerun?.["runs-on"])
          expect(runsOn).toBe("${{ github.event.workflow_run.event == 'push' && 'instabox-small' || 'ubuntu-26.04' }}")
          continue
        }
        if (event === "push" && ["get-worker-deploy.yml", "web-deploy.yml"].includes(file)) {
          const branches = z
            .object({ branches: z.array(z.string()), tags: z.never().optional() })
            .parse(filter).branches
          for (const branch of branches) expect(["dev", "master"]).toContain(branch)
          continue
        }
        expect({ file, event }).toEqual({ file, event: "workflow_dispatch" })
      }
    }
  })

  test.each(REUSABLE)("#then only dispatch-gated publish.yml jobs call %s", (file) => {
    const callers = workflows.flatMap(({ name, workflow }) =>
      Object.entries(workflow.jobs)
        .filter(([, job]) => job.uses?.split("@")[0].endsWith(`/${file}`))
        .map(([id, job]) => ({ name, id, job, workflow })),
    )
    expect(callers.length).toBeGreaterThan(0)
    for (const { name, id, job, workflow } of callers) {
      expect(name).toBe("publish.yml")
      if (id === "promote-installer") {
        expect(job.needs).toEqual(["promote"])
        expect(workflow.jobs.promote.if).toContain("github.event_name == 'workflow_dispatch'")
      } else {
        expect(job.if).toContain("inputs.prepared_release_sha != ''")
      }
    }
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
