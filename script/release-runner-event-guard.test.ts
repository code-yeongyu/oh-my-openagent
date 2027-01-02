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

  test("#then release jobs that can request OIDC cannot install, build, sign or use Apple material", () => {
    const holders: string[] = []
    for (const { name, workflow } of workflows) {
      if (!["publish.yml", "publish-platform.yml"].includes(name)) continue
      for (const [id, job] of Object.entries(workflow.jobs)) {
        // A reusable call only delegates permissions. Its runner jobs are checked in the called workflow.
        if (job.uses || !canRequestOidc(workflow, job)) continue
        holders.push(name + "/" + id)
        expect(JSON.stringify([workflow.env, job]), id).not.toMatch(/\b(?:CSC|APPLE)_|secrets\s*\[/i)
        for (const step of z.array(z.object({ run: z.string().optional() })).parse(job.steps)) {
          expect(step.run ?? "", id).not.toMatch(
            /\b(?:bun|npm|pnpm|yarn|cargo|pip|apt(?:-get)?|brew)\s+(?:run\s+)?(?:install|ci|i|build)\b|\b(?:rcodesign|codesign)\b|sign-and-notarize|install-rcodesign|build-omo-binary/,
          )
        }
      }
    }
    expect(holders.sort()).toEqual([
      "publish-platform.yml/attest-darwin",
      "publish-platform.yml/publish",
      "publish.yml/preflight-trust",
      "publish.yml/promote",
      "publish.yml/publish-main",
      "publish.yml/publish-wrapper",
    ])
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

  test("#then dedicated release jobs only test or wait and hand off no files or decisions", () => {
    const invalid = dedicated.filter(({ file, job, workflow }) => {
      const definition = workflow.jobs[job]
      return (
        ![
          "macos-signing-canary.yml/verify-macos",
          "publish-platform.yml/darwin-smoke",
          "publish-platform.yml/standalone-ready",
          "publish.yml/omo-ai-readiness",
          "publish.yml/platform-ready",
          "publish.yml/post-publish-verify",
          "publish.yml/registry-wait",
          "publish.yml/wrapper-ready",
          "release-probe.yml/release-probe",
        ].includes(file + "/" + job) ||
        definition.outputs !== undefined ||
        JSON.stringify(definition.steps).includes("actions/upload-artifact")
      )
    })
    const violations = new Set(invalid.map(({ file, job }) => file + "/" + job))
    for (const { name, workflow } of workflows.filter(({ name }) => publishers.includes(name))) {
      for (const [job, definition] of Object.entries(workflow.jobs)) {
        if (
          definition.uses ||
          (!definition.outputs && !JSON.stringify(definition.steps).includes("actions/upload-artifact"))
        )
          continue
        const runner = definition["runs-on"]
        const labels =
          runner === "$" + "{{ matrix.runner }}"
            ? z
                .object({ matrix: z.object({ include: z.array(z.object({ runner: z.string() })) }) })
                .parse(definition.strategy)
                .matrix.include.map((row) => row.runner)
            : [runner]
        if (
          !labels.length ||
          labels.some(
            (label) => typeof label !== "string" || !/^(ubuntu|windows|macos)-(?:latest|[0-9.]+)(?:-arm)?$/.test(label),
          )
        )
          violations.add(name + "/" + job)
      }
    }
    expect([...violations].sort()).toEqual([])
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
        expect(job.needs).toEqual(["shipped-runner-guard", "promote"])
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
    for (const step of releaseSteps.parse(job.steps ?? [])) {
      const run = step.run ?? ""
      const dispatch = /(?:gh\s+workflow\s+run\s+["']?([\w.-]+\.ya?ml)|workflows\/([\w.-]+\.ya?ml)\/dispatches)/g
      for (const match of run.matchAll(dispatch)) visitRelease(match[1] ?? match[2])
      if (run.includes("instabox-start-watch.mjs --release-pool")) visitRelease("release-probe.yml")
    }
  }
}

const releaseSteps = z.array(
  z.object({
    uses: z.string().optional(),
    run: z.string().optional(),
    if: z.string().optional(),
    with: z.record(z.string(), z.unknown()).optional(),
    env: z.record(z.string(), z.unknown()).optional(),
  }),
)
publishers.forEach(visitRelease)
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
      "publish-platform.yml/attest-darwin",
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
    const selector = { ...read, actions: "write" }
    const guard = { ...read, actions: "read" }
    const upload = { "id-token": "write" }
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
        "shipped-runner-guard": guard,
        "release-pool": selector,
        "dry-pack": read,
        "dry-verify": {},
        "platform-ready": {},
        "pack-main": read,
        "pack-main-early": read,
        "wrapper-ready": read,
        "omo-ai-readiness": {},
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
        "publish-main": upload,
        "publish-wrapper": upload,
        "verify-release-notes": read,
        "release-notes": read,
        "publish-platform": { ...refs, attestations: "write", "id-token": "write" },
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
      "release-pool.yml": { select: selector },
      "release-probe.yml": { "release-probe": {} },
      "refresh-release-state.yml": {
        generate: { ...guard, "pull-requests": "read" },
        writer: { ...selector, "pull-requests": "read" },
        alert: { issues: "write" },
      },
      "ci.yml": {
        "lint-ratchet": read,
        "ci-mode": guard,
        "block-master-pr": { "pull-requests": "write" },
        "test-windows-2": read,
        "windows-test-2-status": read,
        "test-linux": read,
        "linux-test-status": read,
        "macos-start-watchdog": selector,
        "macos-combined-1": read,
        "macos-combined-2": read,
        "macos-combined-3": read,
        "macos-test-1-status": read,
        "macos-test-2-status": read,
        "macos-codex-status": read,
        "macos-senpi-status": read,
        "test-windows-1": read,
        "windows-test-1-status": read,
        typecheck: read,
        "web-doc-tests": read,
        "web-doc-guard": read,
        "codex-compatibility": read,
        "senpi-tests-windows": read,
        "windows-senpi-status": read,
        "senpi-bundle-check": read,
        "generated-artifacts": read,
        "senpi-eq": read,
        "senpi-tests-linux": read,
        "linux-senpi-status": read,
        "save-shard-timings": read,
        "lazycodex-published-smoke": read,
        build: read,
        "omo-ai-payload-check": read,
        "native-binary-parity": read,
        "draft-release": { contents: "write" },
      },
      "publish-platform.yml": {
        "shipped-runner-guard": guard,
        "release-pool": selector,
        "pack-platform": read,
        "standalone-ready": read,
        "verify-platform-upload": {},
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
        publish: upload,
        "smoke-linux-arm64": read,
        "attest-darwin": { ...read, attestations: "write", "id-token": "write" },
        "sign-darwin-addons": read,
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
    expect(installs.sort()).toEqual([
      "ci.yml/omo-ai-payload-check",
      "ci.yml/senpi-eq",
      "publish.yml/pack-main",
      "publish.yml/pack-main-early",
      "publish.yml/release-build",
    ])
  })

  test("#then every job that builds or uploads npm packages turns lifecycle scripts off, and none with a publishing identity builds", () => {
    const builders: string[] = []
    for (const [file, workflow] of releaseWorkflows) {
      for (const [name, job] of Object.entries(workflow.jobs)) {
        const commands = releaseSteps.parse(job.steps ?? []).flatMap((step) => commandsOf(step.run ?? ""))
        if (!commands.some(({ bare }) => /^bun\s+run\b.*\bbuild\b/.test(bare))) continue
        if (!/pack|publish/.test(name)) continue
        builders.push(file + "/" + name)
        expect(canRequestOidc(workflow, job), file + "/" + name).toBe(false)
        expect(job.env, file + "/" + name).toMatchObject({ npm_config_ignore_scripts: "true" })
      }
    }
    expect(builders.sort()).toEqual(["publish.yml/dry-pack", "publish.yml/pack-main", "publish.yml/pack-main-early"])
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
            if (/^release_npm_publish --packed(?: |$)/.test(bare)) {
              const helper = readFileSync(new URL("../.github/scripts/release-npm-publish.sh", import.meta.url), "utf8")
              expect(helper).toContain(
                'set -- --ignore-scripts --access public --provenance --tag "$tag" "./$upload_name-$upload_version.tgz"',
              )
              expect(helper.match(/^\s*npm publish .*$/gm)?.map((line) => line.trim())).toEqual([
                'npm publish "$@" > "$log" 2>&1 || status=$?',
              ])
              continue
            }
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
          if (file === "ci.yml") {
            if (
              step.uses?.startsWith("actions/cache") &&
              /^github.event_name != 'workflow_dispatch'(?: && \(.+\))?$/.test(step.if ?? "")
            )
              continue
            if (step.with?.["no-cache"] === "$" + "{{ github.event_name == 'workflow_dispatch' }}")
              step.with["no-cache"] = true
            if (step.with?.["package-manager-cache"] === "$" + "{{ github.event_name != 'workflow_dispatch' }}")
              step.with["package-manager-cache"] = false
          }
          if (cacheRisk(step)) cached.push(`${file}/${name}: ${step.uses ?? "run"}`)
        }
      }
    }
    expect(cached).toEqual([])
  })
})

describe("release inputs and shipped files", () => {
  const main = releaseWorkflows.get("publish.yml")?.jobs
  const platform = releaseWorkflows.get("publish-platform.yml")?.jobs
  if (!main || !platform) throw Error("Missing publisher jobs")
  test.each(["gate-reuse", "release-metadata", "verify-exact-pinned-stamp"])(
    "#then %s makes its decision on hosted Ubuntu",
    (name) => {
      expect(main[name]["runs-on"]).toBe("ubuntu-24.04")
    },
  )

  test("#then binary smoke and version probes have no publishing or signing identity", () => {
    for (const table of [main, platform]) {
      for (const [name, job] of Object.entries(table)) {
        const steps = JSON.stringify(job.steps)
        if (
          !steps ||
          !/(?:--selftest|omo-native-eval-smoke|\$BIN.*--version|release-binaries\/omo-\S+ --version)/.test(steps)
        )
          continue
        expect(job.permissions, name).toEqual({ contents: "read" })
        expect(steps, name).not.toMatch(/secrets\.(?!GITHUB_TOKEN)/)
      }
    }
  })

  for (const [file, table, consumers] of [
    [
      "publish.yml",
      main,
      [
        "dry-pack",
        "pack-main",
        "pack-main-early",
        "publish-main",
        "publish-wrapper",
        "release",
        "installer-mirror",
        "installer-mirror-assets",
        "installer-mirror-beta",
        "promote-installer",
      ],
    ],
    ["publish-platform.yml", platform, ["pack-platform", "publish"]],
  ] as const) {
    test(`#then ${file} checks the run attempt before shipping`, () => {
      const guard = table["shipped-runner-guard"]
      expect(guard?.["runs-on"]).toBe("ubuntu-24.04")
      expect(guard.permissions).toEqual({ contents: "read", actions: "read" })
      expect(JSON.stringify(guard.steps)).toContain("shipped-runner-guard.mjs")
      for (const name of consumers) {
        expect(table[name].needs, name).toContain("shipped-runner-guard")
        expect(table[name].if, name).toContain("needs.shipped-runner-guard.result == 'success'")
      }
    })
  }

  test("#then release assets and helper archives have producer IDs and digests", () => {
    for (const name of ["operator-darwin", "sign-keychain-helper"]) {
      expect(platform[name].outputs).toMatchObject({
        keychain_id: expect.stringContaining("artifact-id"),
        keychain_sha256: expect.stringContaining("sha256"),
      })
    }
    expect(main["pack-main"].env).toMatchObject({
      KEYCHAIN_ID: `\${{ needs.publish-platform.outputs.keychain_id }}`,
      KEYCHAIN_SHA256: `\${{ needs.publish-platform.outputs.keychain_sha256 }}`,
    })
    expect(main["pack-main-early"].needs).not.toContain("publish-platform")
    for (const job of [platform["pack-platform"], main["pack-main"], platform["build-darwin"]]) {
      const steps = z
        .array(z.object({ with: z.record(z.string(), z.unknown()).optional(), run: z.string().optional() }))
        .parse(job.steps)
      const index = steps.findIndex((s) => String(s.with?.["artifact-ids"]).toLowerCase().includes("keychain_id"))
      expect(index).toBeGreaterThan(0)
      expect(steps.slice(index + 1).find((s) => s.run)?.run).toContain("KEYCHAIN_SHA256")
    }
    const release = JSON.stringify(main.release.steps)
    expect(release).toContain("artifact-ids")
    expect(release).not.toMatch(/"pattern":"(?:release-binary|desktop-engine)-\*/)
    expect(release).toContain("release-artifacts.mjs")
    expect(JSON.stringify(main["release-notes"].outputs) ?? "").toContain("sha256")
    expect(JSON.stringify(main["release-build"].steps)).toContain("needs.release-notes.outputs.sha256")
  })
})
