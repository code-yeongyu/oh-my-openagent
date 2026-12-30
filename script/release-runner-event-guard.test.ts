/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { z } from "zod"
import { TRUSTED_EVENT } from "./ci-trusted-runner"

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
// A job whose runner carries the trust predicate (#16412) reaches InstaBox only for a trusted event; ci-runner-placement.test.ts
// evaluates it for every event. What remains here asks for a dedicated runner unconditionally.
const gatedByTrust = (job: z.infer<typeof Job>) => JSON.stringify(job["runs-on"] ?? "").includes(TRUSTED_EVENT)
const dedicated = allDedicated.filter(
  ({ file, job, workflow }) => file !== "ci.yml" && !gatedByTrust(workflow.jobs[job]),
)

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

  test("#then only the release build and signing canary jobs ask for them", () => {
    expect(dedicated.map(({ file, job }) => `${file}/${job}`).sort()).toEqual([
      "macos-signing-canary.yml/verify-macos",
      "publish-platform.yml/build",
      "publish-platform.yml/build-darwin",
      "publish-platform.yml/darwin-helpers",
      "publish-platform.yml/darwin-smoke",
      "publish-platform.yml/desktop-engine-darwin",
      "publish-platform.yml/instabox-start-watch",
    ])
  })

  test("#then dedicated jobs run only on dispatch, reviewed reusable calls or trusted branch pushes", () => {
    for (const file of new Set(dedicated.map((entry) => entry.file))) {
      const on = triggers(workflows.find((entry) => entry.name === file)?.workflow.on)
      for (const [event, filter] of Object.entries(on)) {
        if (event === "workflow_call" && REUSABLE.includes(file)) continue
        // A schedule runs only the default branch's file, never a pull request's (#16412).
        if (event === "schedule" && file === "refresh-model-capabilities.yml") continue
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
      if (name === "beta-pick" || name === "beta-from-green-dev") {
        expect(asksForDedicated(job)).toBe(false)
        if (name === "beta-pick") expect(job.if ?? "").toContain("github.event.workflow_run.event == 'push'")
        else expect(needs).toEqual(["beta-pick"])
        continue
      }
      if (needs.length === 0)
        expect({ name, gate: job.if ?? "" }).toMatchObject({
          gate: expect.stringContaining("github.event_name == 'workflow_dispatch'"),
        })
    }
  })
})

const publishers = ["publish.yml", "publish-platform.yml"]
const releaseWorkflows = new Map<string, z.infer<typeof Workflow>>()
function visitRelease(file: string) {
  if (releaseWorkflows.has(file)) return
  const workflow = workflows.find(({ name }) => name === file)?.workflow
  if (!workflow) throw new Error(`Missing release workflow ${file}`)
  releaseWorkflows.set(file, workflow)
  const local = "./.github/workflows/"
  for (const job of Object.values(workflow.jobs)) {
    if (job.uses?.startsWith(local)) visitRelease(job.uses.slice(local.length))
  }
}
publishers.forEach(visitRelease)

describe("release job permissions and caches", () => {
  test.each(publishers)("#then %s grants permissions only at job level", (file) => {
    const workflow = releaseWorkflows.get(file)
    expect(workflow?.permissions).toEqual({})
    for (const [name, job] of Object.entries(workflow?.jobs ?? {})) {
      expect({ name, permissions: job.permissions }).toEqual({ name, permissions: expect.any(Object) })
    }
  })

  test("#then only trusted publishing, promotion and preflight receive OIDC", () => {
    const recipients: string[] = []
    for (const [file, workflow] of releaseWorkflows) {
      for (const [name, job] of Object.entries(workflow.jobs)) {
        if (canRequestOidc(workflow, job)) recipients.push(`${file}/${name}`)
      }
    }
    expect(recipients.sort()).toEqual([
      "publish-platform.yml/publish",
      "publish.yml/preflight-trust",
      "publish.yml/promote",
      "publish.yml/publish-main",
      "publish.yml/publish-platform",
      "publish.yml/publish-wrapper",
    ])
    expect(releaseWorkflows.get("publish.yml")?.jobs["publish-platform"].uses).toBe(
      "./.github/workflows/publish-platform.yml",
    )
  })

  test("#then release asset writes, note verification and arm64 smoke use only contents", () => {
    const jobs = releaseWorkflows.get("publish.yml")?.jobs
    expect(jobs?.release.permissions).toEqual({ contents: "write" })
    expect(jobs?.["verify-release-notes"].permissions).toEqual({ contents: "read" })
    expect(releaseWorkflows.get("publish-platform.yml")?.jobs["smoke-linux-arm64"].permissions).toEqual({
      contents: "read",
    })
  })

  test("#then release workflows and their local callees disable action caches", () => {
    const steps = z.array(z.object({ uses: z.string().optional(), with: z.record(z.string(), z.unknown()).optional() }))
    const cached: string[] = []
    for (const [file, workflow] of releaseWorkflows) {
      for (const [name, job] of Object.entries(workflow.jobs)) {
        for (const step of steps.parse(job.steps ?? [])) {
          const action = step.uses?.split("@")[0].toLowerCase()
          if (!action) continue
          const inputs = step.with ?? {}
          if (
            /^actions\/cache(?:\/|$)|\/rust-cache(?:\/|$)/.test(action) ||
            (action === "oven-sh/setup-bun" && inputs["no-cache"] !== true) ||
            (action === "actions/setup-node" && inputs["package-manager-cache"] !== false) ||
            (/^actions\/setup-(node|python|go)$/.test(action) && "cache" in inputs)
          )
            cached.push(`${file}/${name}: ${action}`)
        }
      }
    }
    expect(cached).toEqual([])
  })
})
