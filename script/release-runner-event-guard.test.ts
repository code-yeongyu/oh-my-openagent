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
const DEDICATED =
  /instabox|blacksmith|self-hosted|needs\.release-pool\.outputs\.|needs\.ci-mode\.outputs\.(?:linux|macos)_runner/i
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

function expectNoReleaseCredentials(workflow: z.infer<typeof Workflow>, job: string) {
  const definition = workflow.jobs[job]
  const permissions = definition.permissions ?? workflow.permissions
  expect(permissions, job).toBeDefined()
  expect(permissions, job).not.toBe("write-all")
  if (typeof permissions === "object") expect(permissions.contents, job).not.toBe("write")
  expect(JSON.stringify([workflow.env, definition]), job).not.toMatch(/\bsecrets\s*(?:\[|\.(?!GITHUB_TOKEN\b))/i)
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

  test.each([
    ["publish-platform.yml", "publish"],
    ["publish.yml", "publish-main"],
    ["publish.yml", "publish-wrapper"],
  ])("#then %s/%s retains hosted OIDC for provenance", (file, name) => {
    const workflow = workflows.find((entry) => entry.name === file)?.workflow
    if (!workflow) throw new Error(file + " missing")
    expect(workflow.jobs[name]["runs-on"]).toMatch(/^ubuntu-/)
    expect(canRequestOidc(workflow, workflow.jobs[name])).toBe(true)
  })

  test("#then no dedicated release job can push to this repository or load a release secret", () => {
    for (const { file, job, workflow } of allDedicated) {
      if (!["publish.yml", "publish-platform.yml"].includes(file)) continue
      expectNoReleaseCredentials(workflow, job)
    }
  })

  test.each([
    ["publish-platform.yml", "verify-platform-upload"],
    ["publish.yml", "dry-verify"],
  ])("#then %s/%s checks the handoff on hosted Ubuntu without a publishing identity", (file, name) => {
    const workflow = workflows.find((entry) => entry.name === file)?.workflow
    if (!workflow) throw new Error(file + " missing")
    expect(workflow.jobs[name]["runs-on"]).toBe("ubuntu-24.04")
    expect(canRequestOidc(workflow, workflow.jobs[name])).toBe(false)
    expectNoReleaseCredentials(workflow, name)
  })

  test("#then only keyless release work and the signing canary ask for dedicated runners", () => {
    expect(dedicated.map(({ file, job }) => `${file}/${job}`).sort()).toEqual([
      "macos-signing-canary.yml/verify-macos",
      "publish-platform.yml/build",
      "publish-platform.yml/build-darwin",
      "publish-platform.yml/darwin-helpers",
      "publish-platform.yml/darwin-smoke",
      "publish-platform.yml/desktop-engine-darwin",
      "publish-platform.yml/instabox-start-watch",
      "publish-platform.yml/standalone-ready",
      "publish.yml/gate-reuse",
      "publish.yml/omo-ai-readiness",
      "publish.yml/platform-ready",
      "publish.yml/post-publish-verify",
      "publish.yml/registry-wait",
      "publish.yml/release-metadata",
      "publish.yml/verify-exact-pinned-stamp",
      "publish.yml/wrapper-ready",
      "release-probe.yml/release-probe",
    ])
  })

  test("#then only release dispatches can start the shared hosted selector and its isolated no-op", () => {
    const probe = workflows.find(({ name }) => name === "release-probe.yml")?.workflow
    const selector = workflows.find(({ name }) => name === "release-pool.yml")?.workflow
    if (!probe || !selector) throw new Error("Missing release runner workflows")
    expect(Object.keys(triggers(probe.on))).toEqual(["workflow_dispatch"])
    expect(probe.permissions).toEqual({})
    expect(probe.concurrency).toEqual({ group: `release-probe-\${{ github.run_id }}`, "cancel-in-progress": false })
    expect(Object.keys(probe.jobs)).toEqual(["release-probe"])
    expect(probe.jobs["release-probe"].permissions).toEqual({})
    expect(probe.jobs["release-probe"]["runs-on"]).toBe("instabox-small")
    expect(probe.jobs["release-probe"].steps).toEqual([
      { name: "Write job summary", run: `echo 'Linux release runner started' >> "$GITHUB_STEP_SUMMARY"` },
    ])
    expect(probe.jobs["release-probe"].concurrency).toBeUndefined()
    expect(selector.concurrency).toBeUndefined()
    expect(Object.keys(selector.jobs)).toEqual(["select"])
    expect(selector.jobs.select["runs-on"]).toBe("ubuntu-24.04")
    expect(selector.jobs.select.permissions).toEqual({ contents: "read", actions: "write" })
    expect(selector.jobs.select.if).toContain("github.event_name == 'workflow_dispatch'")
    expect(selector.jobs.select.if).toContain("github.repository == 'code-yeongyu/oh-my-openagent'")
    const call = triggers(selector.on)
    expect(Object.keys(call)).toEqual(["workflow_call"])
    const outputs = z
      .object({ outputs: z.record(z.string(), z.object({ value: z.string() })) })
      .parse(call.workflow_call).outputs
    for (const name of ["small", "large", "pool"])
      expect(outputs[name].value).toBe("$" + "{{ jobs.select.outputs." + name + " }}")
    const callers = workflows.flatMap(({ name, workflow }) =>
      Object.entries(workflow.jobs)
        .filter(([, job]) => job.uses === "./.github/workflows/release-pool.yml")
        .map(([id, job]) => {
          expect(job.permissions).toEqual(selector.jobs.select.permissions)
          expect(job.if).toContain("github.event_name == 'workflow_dispatch'")
          expect(job.if).toContain("github.repository == 'code-yeongyu/oh-my-openagent'")
          return name + "/" + id
        }),
    )
    expect(callers.sort()).toEqual(["publish-platform.yml/release-pool", "publish.yml/release-pool"])
  })

  test("#then dedicated jobs run only on dispatch, reviewed reusable calls or trusted branch pushes", () => {
    for (const file of new Set(dedicated.map((entry) => entry.file))) {
      const on = triggers(workflows.find((entry) => entry.name === file)?.workflow.on)
      for (const [event, filter] of Object.entries(on)) {
        if (event === "workflow_call" && REUSABLE.includes(file)) continue
        // The hosted beta selector shares publish.yml with the dispatched release. The
        // placement test evaluates every dedicated job against the selector events.
        if (file === "publish.yml" && ["schedule", "workflow_run"].includes(event)) {
          for (const entry of dedicated.filter((entry) => entry.file === file))
            expect(entry.workflow.jobs[entry.job].if).toContain("github.event_name == 'workflow_dispatch'")
          continue
        }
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
