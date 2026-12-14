/// <reference types="bun-types" />

// Runner placement policy (#16412). This repository is public; its GitHub-hosted concurrency is small and shared, and
// release jobs starve behind ordinary CI when CI holds the hosted slots. So:
//
// 1. Fork safety: no event a fork can cause (a fork pull request, a fork's own push/dispatch/schedule, and every
//    workflow_run / pull_request_target / issues / issue_comment run) resolves any job to a dedicated runner.
// 2. Compute leaves the hosted pool: for a trusted event (see ci-trusted-runner.ts) a job resolves to a GitHub-hosted
//    label only when HOSTED is the reason it must (Windows, arm64 Linux, a pinned OS image, macOS until #16742, a key job).
//    A new hosted job, or an entry for a job that no longer runs hosted, fails here.
// 3. Keys stay on minimal hosted jobs: a job that reads a repository secret (signing, publish, deploy, write tokens)
//    runs on a literal GitHub-hosted `ubuntu-*` label and has no install, build or test step. The few that cannot are
//    listed with the reason; KEY_JOB_PENDING is the shrink-only list the release lane (#16569) empties.
//
// Every runner expression is evaluated with GitHub's own semantics (test-support/github-expression.ts) for each event the
// workflow declares, across both values of ci.yml's matrix-selection outputs.

import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { evaluate } from "../test-support/github-expression"
import { REPOSITORY, TRUSTED_EVENT } from "./ci-trusted-runner"

type Json = Record<string, unknown>
type Workflow = { on?: unknown; true?: unknown; jobs?: Record<string, Json> }

const DIR = new URL("../.github/workflows/", import.meta.url)
const FORK = "someone/oh-my-openagent"

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function loadWorkflows(): Map<string, Workflow> {
  const found = new Map<string, Workflow>()
  for (const file of readdirSync(DIR)
    .filter((name) => /\.ya?ml$/.test(name))
    .sort())
    found.set(file, Bun.YAML.parse(readFileSync(new URL(file, DIR), "utf8")) as Workflow)
  return found
}

function triggers(workflow: Workflow): string[] {
  const on = workflow.on ?? workflow.true
  if (typeof on === "string") return [on]
  if (Array.isArray(on)) return on.map(String)
  return isRecord(on) ? Object.keys(on) : []
}

// --- events -------------------------------------------------------------------------------------------------------

interface Event {
  readonly name: string
  readonly trusted: boolean
  readonly github: Json
}

const base = (event_name: string, repository: string, extra: Json = {}): Json => ({
  event_name,
  repository,
  ref: "refs/heads/dev",
  sha: "a".repeat(40),
  workflow: "W",
  event: {},
  ...extra,
})
const pr = (headRepository: string): Json =>
  base("pull_request", REPOSITORY, {
    ref: "refs/pull/1/merge",
    head_ref: "feature/change",
    event: { pull_request: { number: 1, labels: [], head: { repo: { full_name: headRepository } } } },
  })

/** Only events that run code from a branch of this repository, started by someone with write access, are trusted. */
const UNTRUSTED_ONLY = ["pull_request_target", "workflow_run", "issues", "issue_comment"]

function events(trigger: string): Event[] {
  switch (trigger) {
    case "pull_request":
      return [
        { name: "same-repo pull request", trusted: true, github: pr(REPOSITORY) },
        { name: "fork pull request", trusted: false, github: pr(FORK) },
      ]
    case "push":
    case "workflow_call":
      return [
        { name: "push to dev", trusted: true, github: base("push", REPOSITORY) },
        { name: "push to master", trusted: true, github: base("push", REPOSITORY, { ref: "refs/heads/master" }) },
        { name: "a fork's own push", trusted: false, github: base("push", FORK) },
      ]
    case "workflow_dispatch":
    case "schedule":
      return [
        { name: trigger, trusted: true, github: base(trigger, REPOSITORY) },
        {
          name: `${trigger} on release-ci/`,
          trusted: true,
          github: base(trigger, REPOSITORY, { ref: `refs/heads/release-ci/${"a".repeat(40)}-1-1` }),
        },
        { name: `a fork's own ${trigger}`, trusted: false, github: base(trigger, FORK) },
      ]
    default:
      return [{ name: trigger, trusted: false, github: base(trigger, REPOSITORY, { event: { pull_request: {} } }) }]
  }
}

// --- runner resolution ---------------------------------------------------------------------------------------------

const isExpression = (value: unknown) => typeof value === "string" && value.includes("${{")

function matrixLegs(job: Json, context: Parameters<typeof evaluate>[1]): Json[] {
  const strategy = job["strategy"]
  if (!isRecord(strategy) || strategy["matrix"] === undefined) return [{}]
  const raw = isExpression(strategy["matrix"]) ? evaluate(strategy["matrix"], context) : strategy["matrix"]
  if (!isRecord(raw)) throw new Error("matrix must resolve to an object")
  const resolved = Object.fromEntries(
    Object.entries(raw).map(([key, value]) => [key, isExpression(value) ? evaluate(value, context) : value]),
  )
  const { include = [], exclude: _exclude, ...dimensions } = resolved
  if (!Array.isArray(include)) return [{}]
  const keys = Object.keys(dimensions)
  let legs: Json[] = keys.length === 0 ? [] : [{}]
  for (const [key, values] of Object.entries(dimensions)) {
    // A dimension read from dispatch inputs (absent here) is one leg; a runner that depends on it then fails as unknown.
    const list: unknown[] = Array.isArray(values) ? values : [values]
    legs = legs.flatMap((leg) => list.map((value: unknown) => ({ ...leg, [key]: value })))
  }
  const product = [...legs]
  for (const row of include.filter(isRecord)) {
    const matches =
      keys.length === 0 ? [] : product.filter((leg) => keys.every((key) => !(key in row) || leg[key] === row[key]))
    if (matches.length === 0) legs.push({ ...row })
    for (const leg of matches) Object.assign(leg, row)
  }
  return legs.length === 0 ? [{}] : legs
}

/** needs.<job>.outputs for each variant of ci.yml's selection flags; runner outputs are evaluated from the workflow. */
function needsVariants(workflow: Workflow, github: Json): unknown[] {
  return ["true", "false"].map((flag) => {
    const outputs = (name: string) => {
      const declared = workflow.jobs?.[name]?.["outputs"]
      const values: Json = {}
      if (isRecord(declared))
        for (const [key, expression] of Object.entries(declared)) {
          if (!/_runner$/.test(key)) continue
          values[key] = evaluate(expression, { github, steps: new Proxy({}, { get: () => ({ outputs: {} }) }) })
        }
      return new Proxy(values, { get: (target, key) => (key in target ? Reflect.get(target, key) : flag) })
    }
    return new Proxy({}, { get: (_target, name) => ({ result: "success", outputs: outputs(String(name)) }) })
  })
}

function labelsOf(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String)
  if (isRecord(value) && value["labels"] !== undefined) return labelsOf(value["labels"])
  return [String(value)]
}

/**
 * Whether a job cannot run for this event: its `if`, read from the event alone, is false, or a job it needs is skipped
 * and its `if` keeps the implicit success() check. An `if` that reads job outputs, or that this evaluator cannot read,
 * counts as running, so the policy below sees every runner a job can take. For a fork event a dispatch input reads as
 * absent, which is what a repository guard next to it needs.
 */
function skipped(workflow: Workflow, job: Json, github: Json, trusted: boolean): boolean {
  const needs = job["needs"] === undefined ? [] : [job["needs"]].flat().map(String)
  const condition = job["if"] === undefined ? "" : String(job["if"])
  const implicit = !/\b(?:always|failure|cancelled)\(\)/.test(condition)
  const parentSkipped = (name: string) => {
    const parent = workflow.jobs?.[name]
    return parent !== undefined && skipped(workflow, parent, github, trusted)
  }
  if (implicit && needs.some(parentSkipped)) return true
  if (condition === "") return false
  // A top-level `&&` chain is false when any one conjunct is, so a readable conjunct (a repository guard) decides even
  // when another conjunct reads job outputs.
  return topLevelConjuncts(condition).some((conjunct) => {
    if (/\bneeds\.|\bsteps\./.test(conjunct) || (trusted && /\binputs\./.test(conjunct))) return false
    try {
      return !evaluate(conjunct, { github })
    } catch {
      return false
    }
  })
}

/** Splits an expression at the `&&` operators outside parentheses and string literals; one part when there is none. */
function topLevelConjuncts(condition: string): string[] {
  const body = condition.trim().replace(/^\$\{\{([\s\S]*)\}\}$/, "$1")
  const parts: string[] = []
  let depth = 0
  let quoted = false
  let start = 0
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index]
    if (char === "'") quoted = !quoted
    else if (quoted) continue
    else if (char === "(") depth += 1
    else if (char === ")") depth -= 1
    else if (depth === 0 && char === "&" && body[index + 1] === "&") {
      parts.push(body.slice(start, index))
      start = index + 2
      index += 1
    }
  }
  parts.push(body.slice(start))
  return parts.map((part) => part.trim()).filter((part) => part !== "")
}

/** Every runner label a job can resolve to for one event. */
function resolve(workflow: Workflow, job: Json, github: Json, trusted = true): string[] {
  const found = new Set<string>()
  if (skipped(workflow, job, github, trusted)) return []
  for (const needs of needsVariants(workflow, github)) {
    for (const matrix of matrixLegs(job, { github, needs })) {
      const runsOn = job["runs-on"]
      const value = isExpression(runsOn) ? evaluate(runsOn, { github, needs, matrix }) : runsOn
      const parsed = typeof value === "string" && value.startsWith("[") ? JSON.parse(value) : value
      for (const label of labelsOf(parsed)) found.add(label)
    }
  }
  return [...found]
}

const DEDICATED = /^(?:instabox-|self-hosted$|e2b|blacksmith)/
const HOSTED = /^(?:ubuntu|macos|windows)-[\w.-]+$/

interface Placement {
  readonly id: string
  readonly event: Event
  readonly label: string
}

function placements(workflows: Map<string, Workflow>): Placement[] {
  const out: Placement[] = []
  for (const [file, workflow] of workflows)
    for (const [name, job] of Object.entries(workflow.jobs ?? {})) {
      if (job["uses"] !== undefined) continue
      for (const trigger of triggers(workflow))
        for (const event of events(trigger))
          for (const label of resolve(workflow, job, event.github, event.trusted))
            out.push({ id: `${file}/${name}`, event, label })
    }
  return out
}

// --- allow-lists ---------------------------------------------------------------------------------------------------

// Why a job may stay on a GitHub-hosted runner for a trusted event.
const WINDOWS = "Windows: InstaBox has no Windows runner"
const ARM64 = "arm64 Linux: no arm64 InstaBox label"
const PINNED_UBUNTU_2204 =
  "pins the Ubuntu 22.04 image (oldest supported glibc) for its native contract; InstaBox has one image"
const MACOS_CI =
  "macOS: moves to instabox-macos with #16742 (trust rule, start watchdog, hosted fallback) after the InstaBox macOS capacity window ends 2026-12-15T15:00Z"
const MACOS = "macOS: follows ci.yml's macOS routing (#16742) once it lands; until then hosted (#16412)"
const RELEASE_LANE =
  "release path: placed by the omo-release lane (#16569); hosted keeps npm provenance (OIDC) and publish keys"
const PR_EVENT_SIGNAL =
  "no checkout and no compute (two echo steps) on every pull request event, labels included; a machine start per event buys nothing"
const FORK_DATA_BOOKKEEPING =
  "workflow_run bookkeeping over pull request data, forks included; never on a dedicated runner"
const WRITE_TOKEN =
  "writes the draft release with a contents: write token; a write-scoped token stays off third-party runners"

const MUTATES_HOST =
  "loads a kernel module, adds an input device and starts Xorg; its probe refuses any runner but a GitHub-hosted one (xorg-uinput-probe.ts)"

/**
 * Jobs that resolve to a GitHub-hosted label for a trusted event, keyed `<file>/<job> <label>`, with the reason.
 * Removing the need removes the entry; an entry that no longer matches a hosted placement fails the stale check.
 */
const HOSTED_ALLOWED: Readonly<Record<string, string>> = {
  "computer-live-linux.yml/xorg-uinput ubuntu-26.04": MUTATES_HOST,
  "ci.yml/codex-compatibility windows-latest": WINDOWS,
  "ci.yml/draft-release ubuntu-24.04": WRITE_TOKEN,
  "ci.yml/macos-combined-1 macos-latest": MACOS_CI,
  "ci.yml/macos-combined-2 macos-latest": MACOS_CI,
  "ci.yml/macos-combined-3 macos-latest": MACOS_CI,
  "ci.yml/native-binary-parity macos-15": MACOS_CI,
  "ci.yml/native-binary-parity windows-latest": WINDOWS,
  "ci.yml/senpi-tests-windows windows-latest": WINDOWS,
  "ci.yml/test-windows-1 windows-latest": WINDOWS,
  "ci.yml/test-windows-2 windows-latest": WINDOWS,
  "compiled-worker.yml/relocated-worker macos-latest": MACOS,
  "compiled-worker.yml/relocated-worker windows-latest": WINDOWS,
  "computer-engine.yml/native-contract macos-15": MACOS,
  "computer-engine.yml/native-contract macos-26": MACOS,
  "computer-engine.yml/native-contract ubuntu-22.04": PINNED_UBUNTU_2204,
  "computer-engine.yml/native-contract ubuntu-22.04-arm": ARM64,
  "computer-engine.yml/native-contract windows-11-arm": WINDOWS,
  "computer-engine.yml/native-contract windows-latest": WINDOWS,
  "computer-fixtures.yml/electron-macos macos-15": MACOS,
  "computer-fixtures.yml/electron-windows windows-latest": WINDOWS,
  "computer-fixtures.yml/native-macos macos-15": MACOS,
  "computer-fixtures.yml/native-windows windows-latest": WINDOWS,
  "computer-fixtures.yml/webview-macos macos-15": MACOS,
  "computer-fixtures.yml/webview-windows windows-latest": WINDOWS,
  "computer-live-macos-probe.yml/probe macos-15": MACOS,
  "computer-live-macos-probe.yml/probe macos-26": MACOS,
  "computer-live-windows-full.yml/host windows-latest": WINDOWS,
  "computer-live-windows-full.yml/session windows-latest": WINDOWS,
  "computer-sentinel-macos.yml/sentinel-selftest macos-15": MACOS,
  "computer-sentinel-macos.yml/sentinel-selftest macos-26": MACOS,
  "desktop-engine.yml/native-contract macos-14": RELEASE_LANE,
  "desktop-engine.yml/native-contract ubuntu-22.04": RELEASE_LANE,
  "desktop-engine.yml/native-contract ubuntu-22.04-arm": ARM64,
  "desktop-engine.yml/native-contract windows-11-arm": WINDOWS,
  "desktop-engine.yml/native-contract windows-latest": WINDOWS,
  "desktop-windows-qa.yml/windows-desktop-qa windows-latest": WINDOWS,
  "engine-trust-helper.yml/windows-helper windows-11-arm": WINDOWS,
  "engine-trust-helper.yml/windows-helper windows-latest": WINDOWS,
  "eq-goldens-darwin.yml/record macos-15": MACOS,
  "get-worker-ci.yml/install-unix macos-latest": MACOS,
  "get-worker-ci.yml/install-unix ubuntu-24.04-arm": ARM64,
  "get-worker-ci.yml/install-windows windows-latest": WINDOWS,
  "git-job-helper.yml/windows-helper windows-11-arm": WINDOWS,
  "git-job-helper.yml/windows-helper windows-latest": WINDOWS,
  "memory-takeover-trace.yml/trace macos-latest": MACOS,
  "memory-takeover-trace.yml/trace windows-latest": WINDOWS,
  "pr-automation-signal.yml/signal ubuntu-latest": PR_EVENT_SIGNAL,
  "pr-automation.yml/automation ubuntu-26.04": FORK_DATA_BOOKKEEPING,
  "publish-platform.yml/build windows-latest": WINDOWS,
  "publish-platform.yml/desktop-engine ubuntu-22.04": PINNED_UBUNTU_2204,
  "publish-platform.yml/desktop-engine ubuntu-22.04-arm": ARM64,
  "publish-platform.yml/desktop-engine windows-11-arm": WINDOWS,
  "publish-platform.yml/desktop-engine windows-latest": WINDOWS,
  "publish-platform.yml/operator-darwin ubuntu-24.04": RELEASE_LANE,
  "publish-platform.yml/publish ubuntu-24.04": RELEASE_LANE,
  "publish-platform.yml/smoke-linux-arm64 ubuntu-24.04-arm": ARM64,
  "publish.yml/beta-alert ubuntu-24.04": RELEASE_LANE,
  "publish.yml/dispatch-provenance-safe-publish ubuntu-24.04": RELEASE_LANE,
  "publish.yml/emergency-verify ubuntu-24.04": RELEASE_LANE,
  "publish.yml/gate-reuse ubuntu-24.04": RELEASE_LANE,
  "publish.yml/landing-alert ubuntu-24.04": RELEASE_LANE,
  "publish.yml/pin-ci ubuntu-24.04": RELEASE_LANE,
  "publish.yml/publish-main ubuntu-24.04": RELEASE_LANE,
  "publish.yml/publish-wrapper ubuntu-24.04": RELEASE_LANE,
  "publish.yml/registry-wait ubuntu-24.04": RELEASE_LANE,
  "publish.yml/release-announce-recovery ubuntu-24.04": RELEASE_LANE,
  "publish.yml/release-metadata ubuntu-24.04": RELEASE_LANE,
  "publish.yml/tag-prepared-source ubuntu-24.04": RELEASE_LANE,
  "publish.yml/unpin-ci ubuntu-24.04": RELEASE_LANE,
  "publish.yml/verify-exact-pinned-stamp ubuntu-24.04": RELEASE_LANE,
  "publish.yml/verify-release-notes ubuntu-24.04": RELEASE_LANE,
  "windows-flake-soak.yml/soak windows-latest": WINDOWS,
}

/** Key jobs that may run somewhere other than a literal hosted ubuntu-* label, or with build steps, and why. */
const KEY_JOB_EXCEPTIONS: Readonly<Record<string, string>> = {}

const KEY_PENDING_RELEASE = "omo-release lane, #16569"
const KEY_PENDING_DEPLOY = "build on InstaBox, deploy with the key on a minimal hosted job (#16412)"
/**
 * Shrink-only: key jobs still being moved to minimal hosted jobs. Delete an entry in the PR that moves its job; an entry
 * whose job already complies fails. A job listed here may also still resolve to InstaBox for a fork's own push or dispatch.
 */
const KEY_JOB_PENDING: Readonly<Record<string, string>> = {
  "cutover-target-deploy.yml/deploy": KEY_PENDING_DEPLOY,
  "get-worker-deploy.yml/deploy": KEY_PENDING_DEPLOY,
  "publish.yml/prepare-release-state": KEY_PENDING_RELEASE,
  "publish.yml/release": KEY_PENDING_RELEASE,
  "publish.yml/post-publish-verify": KEY_PENDING_RELEASE,
  "refresh-model-capabilities.yml/refresh": KEY_PENDING_DEPLOY,
  "release-announce.yml/announce": KEY_PENDING_RELEASE,
  "web-deploy.yml/deploy": KEY_PENDING_DEPLOY,
}

// --- key jobs ------------------------------------------------------------------------------------------------------

const NOT_A_KEY = new Set(["GITHUB_TOKEN"])
const BUILD_STEP =
  /\b(?:bun|npm|pnpm|yarn)\s+(?:install|ci|i|test)\b|\bbun\s+run\s+(?:build|test)|\bnpm\s+run\s+(?:build|test)|\bcargo\s+(?:build|test)\b|\bbunx\s+tsc\b/

function secretsOf(job: Json): string[] {
  return [
    ...new Set([...JSON.stringify(job).matchAll(/secrets\s*\.\s*([A-Za-z0-9_]+)/g)].map((match) => match[1] ?? "")),
  ]
    .filter((name) => !NOT_A_KEY.has(name))
    .sort()
}

interface KeyJob {
  readonly id: string
  readonly secrets: string[]
  readonly runsOn: unknown
  readonly buildSteps: string[]
}

function keyJobs(workflows: Map<string, Workflow>): KeyJob[] {
  const out: KeyJob[] = []
  for (const [file, workflow] of workflows)
    for (const [name, job] of Object.entries(workflow.jobs ?? {})) {
      if (job["uses"] !== undefined) continue // the called workflow's own jobs are checked where they are defined
      const secrets = secretsOf(job)
      if (secrets.length === 0) continue
      const steps = Array.isArray(job["steps"]) ? job["steps"].filter(isRecord) : []
      const buildSteps = steps
        .filter((step) => BUILD_STEP.test(String(step["run"] ?? "")))
        .map((step) => String(step["name"] ?? String(step["run"]).split("\n")[0]))
      out.push({ id: `${file}/${name}`, secrets, runsOn: job["runs-on"], buildSteps })
    }
  return out
}

const onMinimalHostedLinux = (job: KeyJob) =>
  typeof job.runsOn === "string" && /^ubuntu-[\w.]+$/.test(job.runsOn) && job.buildSteps.length === 0

// --- tests ---------------------------------------------------------------------------------------------------------

const workflows = loadWorkflows()
const all = placements(workflows)

describe("runner placement (#16412)", () => {
  test("#then every job resolves to a known hosted or dedicated label for every event", () => {
    const unknown = all.filter(({ label }) => !DEDICATED.test(label) && !HOSTED.test(label))
    expect(unknown.map(({ id, event, label }) => `${id} [${event.name}] -> ${label}`)).toEqual([])
  })

  test("#then no fork pull request reaches a dedicated runner (security)", () => {
    const leaks = all.filter(
      ({ event, label }) => !event.trusted && event.github["event_name"] === "pull_request" && DEDICATED.test(label),
    )
    expect(leaks.map(({ id, event, label }) => `${id} [${event.name}] -> ${label}`)).toEqual([])
  })

  test("#then a fork's own push, dispatch or schedule asks for no dedicated runner (it would wait forever there)", () => {
    const leaks = all
      .filter(
        ({ event, label }) => !event.trusted && event.github["event_name"] !== "pull_request" && DEDICATED.test(label),
      )
      .filter(({ id }) => KEY_JOB_PENDING[id] === undefined)
    expect(leaks.map(({ id, event, label }) => `${id} [${event.name}] -> ${label}`)).toEqual([])
  })

  test("#then a workflow a fork can start through workflow_run, pull_request_target or issue events names no dedicated runner", () => {
    const offenders = [...workflows]
      .filter(([, workflow]) => triggers(workflow).some((trigger) => UNTRUSTED_ONLY.includes(trigger)))
      .filter(([file]) => /instabox|self-hosted|e2b|blacksmith/.test(readFileSync(new URL(file, DIR), "utf8")))
      .map(([file]) => file)
    expect(offenders).toEqual([])
  })

  test("#then a trusted event runs a job on a GitHub-hosted label only for a listed reason", () => {
    // A key job is hosted by rule 3; the key-placement tests below hold its shape (or its listed exception).
    const minimalKeyJobs = new Set(
      keyJobs(workflows)
        .filter(
          (job) =>
            onMinimalHostedLinux(job) ||
            KEY_JOB_EXCEPTIONS[job.id] !== undefined ||
            KEY_JOB_PENDING[job.id] !== undefined,
        )
        .map((job) => job.id),
    )
    const hosted = new Set(
      all
        .filter(({ event, label }) => event.trusted && HOSTED.test(label))
        .filter(({ id }) => !minimalKeyJobs.has(id))
        .map(({ id, label }) => `${id} ${label}`),
    )
    const unlisted = [...hosted].filter((key) => HOSTED_ALLOWED[key] === undefined).sort()
    const stale = Object.keys(HOSTED_ALLOWED)
      .filter((key) => !hosted.has(key))
      .sort()
    expect({ unlisted, stale }).toEqual({ unlisted: [], stale: [] })
  })

  test("#then every runner expression that can pick InstaBox for a pull request carries the one trust predicate", () => {
    const offenders: string[] = []
    for (const [file, workflow] of workflows) {
      if (!triggers(workflow).includes("pull_request")) continue
      for (const [name, job] of Object.entries(workflow.jobs ?? {})) {
        const text = JSON.stringify([job["runs-on"], job["strategy"]])
        if (/instabox/.test(text) && !text.includes(TRUSTED_EVENT) && !/needs\.ci-mode\.outputs\./.test(text))
          offenders.push(`${file}/${name}`)
      }
      for (const [key, expression] of Object.entries(workflow.jobs?.["ci-mode"]?.["outputs"] ?? {}))
        if (/_runner$/.test(key) && /instabox-(?:small|medium|large)/.test(String(expression)))
          if (!String(expression).includes(TRUSTED_EVENT)) offenders.push(`${file}/ci-mode.outputs.${key}`)
    }
    expect(offenders).toEqual([])
  })
})

describe("key placement (#16412, #16569)", () => {
  const keys = keyJobs(workflows)

  test("#then a job that reads a repository secret runs on a literal hosted ubuntu label with no install, build or test step", () => {
    const offenders = keys
      .filter((job) => !onMinimalHostedLinux(job))
      .filter((job) => KEY_JOB_EXCEPTIONS[job.id] === undefined && KEY_JOB_PENDING[job.id] === undefined)
      .map((job) => `${job.id} runs-on=${JSON.stringify(job.runsOn)} build=${JSON.stringify(job.buildSteps)}`)
    expect(offenders).toEqual([])
  })

  test("#then every exception and pending entry still names a key job that needs it (the lists only shrink)", () => {
    const needing = new Set(keys.filter((job) => !onMinimalHostedLinux(job)).map((job) => job.id))
    const stale = [...Object.keys(KEY_JOB_EXCEPTIONS), ...Object.keys(KEY_JOB_PENDING)].filter((id) => !needing.has(id))
    expect(stale).toEqual([])
    const both = Object.keys(KEY_JOB_EXCEPTIONS).filter((id) => KEY_JOB_PENDING[id] !== undefined)
    expect(both).toEqual([])
  })

  test("#then the guard catches the regressions it exists for", () => {
    const job = (runsOn: unknown, run: string): KeyJob => ({
      id: "x.yml/x",
      secrets: ["CLOUDFLARE_API_TOKEN"],
      runsOn,
      buildSteps: BUILD_STEP.test(run) ? [run] : [],
    })
    expect(onMinimalHostedLinux(job("ubuntu-24.04", "bunx wrangler@4 deploy --no-bundle"))).toBe(true)
    expect(onMinimalHostedLinux(job("instabox-large", "bunx wrangler@4 deploy"))).toBe(false)
    expect(onMinimalHostedLinux(job("${{ inputs.x && 'ubuntu-24.04' || 'instabox-small' }}", "true"))).toBe(false)
    expect(onMinimalHostedLinux(job("macos-15", "true"))).toBe(false)
    for (const run of ["bun install --frozen-lockfile", "npm ci", "bun run build", "cargo build --release", "bun test"])
      expect(onMinimalHostedLinux(job("ubuntu-24.04", run))).toBe(false)
    expect(secretsOf({ env: { A: "${{ secrets.NPM_TOKEN }}", B: "${{ secrets.GITHUB_TOKEN }}" } })).toEqual([
      "NPM_TOKEN",
    ])
  })

  test("#then the fork check sees a predicate that trusts every pull request", () => {
    const workflow: Workflow = { on: { pull_request: null }, jobs: {} }
    const loose = {
      "runs-on": "${{ github.repository == 'code-yeongyu/oh-my-openagent' && 'instabox-large' || 'ubuntu-26.04' }}",
    }
    const strict = { "runs-on": `\${{ ${TRUSTED_EVENT} && 'instabox-large' || 'ubuntu-26.04' }}` }
    const fork = events("pull_request").find((event) => !event.trusted)
    if (fork === undefined) throw new Error("no fork event")
    expect(resolve(workflow, loose, fork.github, false)).toEqual(["instabox-large"])
    expect(resolve(workflow, strict, fork.github, false)).toEqual(["ubuntu-26.04"])
  })
})
