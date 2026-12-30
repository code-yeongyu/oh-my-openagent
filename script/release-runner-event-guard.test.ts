/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { z } from "zod"
import { commandsOf } from "./fixtures/publish-workflow-graph"
import { releaseRunner, TRUSTED_EVENT } from "./ci-trusted-runner"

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

  test("#then no job that can run on a dedicated runner has a write permission", () => {
    for (const { file, job, workflow } of allDedicated) {
      const definition = workflow.jobs[job]
      // A pull-request-only job cannot take the workflow_dispatch branch of releaseRunner.
      if (
        definition.if === "github.event_name == 'pull_request'" &&
        (["small", "medium", "large"] as const).some((size) => definition["runs-on"] === releaseRunner(size))
      )
        continue
      const permissions = definition.permissions ?? workflow.permissions
      expect(permissions, file + "/" + job).toBeDefined()
      expect(permissions, file + "/" + job).not.toBe("write-all")
      if (typeof permissions === "object") expect(Object.values(permissions), file + "/" + job).not.toContain("write")
    }
  })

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

const releaseSteps = z.array(
  z.object({
    uses: z.string().optional(),
    run: z.string().optional(),
    with: z.record(z.string(), z.unknown()).optional(),
    env: z.record(z.string(), z.unknown()).optional(),
  }),
)
const cacheSettings = /type\s*=\s*gha\b|SCCACHE_GHA/i
function cacheRisk(step: z.infer<typeof releaseSteps>[number]): boolean {
  if (cacheSettings.test([step.run, JSON.stringify(step.env), JSON.stringify(step.with)].join(" "))) return true
  const action = step.uses?.split("@")[0].toLowerCase()
  if (!action) return false
  const inputs = step.with ?? {}
  return (
    action.startsWith("./") ||
    /^actions\/cache(?:\/|$)|\/rust-cache(?:\/|$)/.test(action) ||
    (action === "oven-sh/setup-bun" && inputs["no-cache"] !== true) ||
    (action === "actions/setup-node" && inputs["package-manager-cache"] !== false) ||
    (/^actions\/setup-(node|python|java)$/.test(action) && "cache" in inputs) ||
    (action.endsWith("/setup-go") && inputs.cache !== false) ||
    (action.endsWith("/setup-uv") && inputs["enable-cache"] !== false) ||
    (action.endsWith("/setup-ruby") &&
      Object.entries(inputs).some(([key, value]) => key.includes("cache") && value !== false))
  )
}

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

  test("#then every release job has the reviewed effective permission map", () => {
    const read = { contents: "read" }
    const publish = { ...read, "id-token": "write" }
    const refs = { actions: "write", contents: "write" }
    const grants = Object.fromEntries(
      Array.from(releaseWorkflows, ([file, workflow]) => [
        file,
        Object.fromEntries(
          Object.entries(workflow.jobs).map(([name, job]) => [name, job.permissions ?? workflow.permissions]),
        ),
      ]),
    )
    expect(grants).toStrictEqual({
      "publish.yml": {
        "beta-pick": { ...read, actions: "read", statuses: "read" },
        "beta-from-green-dev": { ...read, actions: "write", statuses: "write" },
        "pin-ci": refs,
        "gate-reuse": { ...read, actions: "read" },
        "unpin-ci": refs,
        "preflight-trust": publish,
        "release-metadata": { ...read, "pull-requests": "read" },
        "generate-release-state": read,
        "prepare-release-state": read,
        "verify-exact-pinned-stamp": read,
        "dispatch-provenance-safe-publish": refs,
        "tag-prepared-source": { contents: "write" },
        "publish-main": publish,
        "publish-wrapper": publish,
        "verify-release-notes": read,
        "release-notes": read,
        "publish-platform": { ...refs, "id-token": "write" },
        "release-build": read,
        release: { contents: "write" },
        "release-announce": read,
        "release-announce-recovery": {},
        "installer-mirror-assets": read,
        "installer-mirror": read,
        "installer-mirror-beta": read,
        "registry-wait": read,
        "move-omo-ai-beta": read,
        "post-publish-verify": read,
        "land-release-state": { actions: "write" },
        "landing-alert": { issues: "write" },
        "emergency-verify": { ...read, actions: "write", issues: "write" },
        promote: publish,
        "promote-installer": read,
        "promote-finish": refs,
        "beta-alert": { issues: "write", statuses: "write" },
      },
      "publish-platform.yml": {
        "desktop-engine": read,
        "instabox-start-watch": { ...read, actions: "write" },
        "darwin-helpers": read,
        "sign-capture-helpers": read,
        "sign-keychain-helper": read,
        "desktop-engine-darwin": read,
        "sign-desktop-engine-darwin": read,
        "operator-darwin": { contents: "write" },
        build: read,
        "build-darwin": read,
        "sign-darwin": read,
        "darwin-smoke": read,
        publish,
        "smoke-linux-arm64": read,
      },
      "installer-mirror.yml": { mirror: read, "channel-maintenance": read },
      "release-announce.yml": { announce: read },
    })
  })

  test("#then every npm package install in a release job disables lifecycle scripts", () => {
    const installs: string[] = []
    for (const [file, workflow] of releaseWorkflows) {
      for (const [name, job] of Object.entries(workflow.jobs)) {
        for (const step of releaseSteps.parse(job.steps ?? [])) {
          for (const { bare } of commandsOf(step.run ?? "")) {
            if (!/^npm\s(?:.*\s)?ci(?:\s|$)/.test(bare)) continue
            installs.push(file + "/" + name)
            expect(bare.split(/\s+/), file + "/" + name).toContain("--ignore-scripts")
          }
        }
      }
    }
    expect(installs.sort()).toEqual(["publish.yml/publish-main", "publish.yml/release-build"])
  })

  test("#then a job with a publishing identity that builds packages turns lifecycle scripts off for all of it", () => {
    const builders: string[] = []
    for (const [file, workflow] of releaseWorkflows) {
      for (const [name, job] of Object.entries(workflow.jobs)) {
        if (!canRequestOidc(workflow, job)) continue
        const commands = releaseSteps.parse(job.steps ?? []).flatMap((step) => commandsOf(step.run ?? ""))
        if (!commands.some(({ bare }) => /^bun\s+run\b.*\bbuild\b/.test(bare))) continue
        builders.push(file + "/" + name)
        expect(job.env, file + "/" + name).toMatchObject({ npm_config_ignore_scripts: "true" })
      }
    }
    expect(builders).toEqual(["publish.yml/publish-main"])
  })

  test("#then every npm upload with a publishing identity disables lifecycle scripts", () => {
    const uploads: string[] = []
    for (const [file, workflow] of releaseWorkflows) {
      for (const [name, job] of Object.entries(workflow.jobs)) {
        if (!canRequestOidc(workflow, job)) continue
        for (const step of releaseSteps.parse(job.steps ?? [])) {
          for (const { bare } of commandsOf(step.run ?? "")) {
            if (!/\b(?:npm\s+publish|release_npm_publish)\b/.test(bare)) continue
            uploads.push(file + "/" + name)
            expect(
              bare.split(/\s+/).filter((arg) => /^--(?:no-)?ignore-scripts\b/.test(arg)),
              file + "/" + name,
            ).toEqual(["--ignore-scripts"])
          }
        }
      }
    }
    expect(uploads.sort()).toEqual([
      "publish-platform.yml/publish",
      "publish.yml/publish-main",
      "publish.yml/publish-main",
      "publish.yml/publish-main",
      "publish.yml/publish-wrapper",
    ])
  })

  test.each([
    { uses: "actions/setup-go@v6" },
    { uses: "actions/setup-go@v6", with: { cache: true } },
    { uses: "astral-sh/setup-uv@v7" },
    { uses: "astral-sh/setup-uv@v7", with: { "enable-cache": "auto" } },
    { uses: "actions/setup-java@v5", with: { cache: "gradle" } },
    { uses: "ruby/setup-ruby@v1", with: { "bundler-cache": true } },
    { uses: "./.github/actions/setup" },
    { run: "docker buildx build --cache-from type=gha ." },
    { run: "export SCCACHE_GHA_ENABLED=true" },
    { run: "cargo build", env: { SCCACHE_GHA_ENABLED: "true" } },
  ])("#given %j #then release cache checks refuse the step", (step) => {
    expect(cacheRisk(step)).toBe(true)
  })
  test.each([
    { uses: "actions/setup-go@v6", with: { cache: false } },
    { uses: "astral-sh/setup-uv@v7", with: { "enable-cache": false } },
    { uses: "actions/setup-java@v5" },
    { uses: "ruby/setup-ruby@v1", with: { "bundler-cache": false } },
  ])("#given %j #then explicitly uncached setup is allowed", (step) => {
    expect(cacheRisk(step)).toBe(false)
  })

  test("#then release workflows and their local callees disable action caches", () => {
    const cached: string[] = []
    for (const [file, workflow] of releaseWorkflows) {
      for (const [name, job] of Object.entries(workflow.jobs)) {
        expect(JSON.stringify([workflow.env, job.env]), file + "/" + name).not.toMatch(cacheSettings)
        for (const step of releaseSteps.parse(job.steps ?? [])) {
          if (cacheRisk(step)) cached.push(`${file}/${name}: ${step.uses ?? "run"}`)
        }
      }
    }
    expect(cached).toEqual([])
  })
})
