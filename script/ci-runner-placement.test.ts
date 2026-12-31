/// <reference types="bun-types" />

// Runner placement policy (#16412). This repository is public; its GitHub-hosted concurrency is small and shared, and
// release jobs starve behind ordinary CI when CI holds the hosted slots. So:
//
// 1. Fork safety: no event a fork can cause (a fork pull request, a fork's own push/dispatch/schedule, and every
//    workflow_run / pull_request_target / issues / issue_comment run) resolves any job to a dedicated runner.
// 2. Routine public jobs stay hosted. Dedicated Linux is reserved for release CI and keyless release work.
// 3. Keys stay on minimal hosted jobs: a job that reads a repository secret (signing, publish, deploy, write tokens)
//    runs on a literal GitHub-hosted `ubuntu-*` label and has no install, build or test step. The few that cannot are
//    listed with the reason; KEY_JOB_PENDING is the shrink-only list the release lane (#16569) empties.
//
// Every runner expression is evaluated with GitHub's own semantics (test-support/github-expression.ts) for each event the
// workflow declares, across both values of ci.yml's matrix-selection outputs.

import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { evaluate, interpolate } from "../test-support/github-expression"
import { POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"
import {
  REPOSITORY,
  type RunnerSwitch,
  SWITCH_LABELS,
  switchExpression,
  TRUSTED_AUTHOR_EVENT,
  RELEASE_CI,
  TRUSTED_EVENT,
} from "./ci-trusted-runner"

type Json = Record<string, unknown>
type Workflow = { concurrency?: unknown; on?: unknown; true?: unknown; jobs?: Record<string, Json> }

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
  /** Whether the macOS/Windows runner switches may apply (a trusted event, and for a pull request a trusted author). */
  readonly switchTrusted: boolean
  readonly github: Json
}

const base = (event_name: string, repository: string, extra: Json = {}): Json => ({
  event_name,
  repository,
  ref: "refs/heads/dev",
  sha: "a".repeat(40),
  workflow: "W",
  run_attempt: "1",
  event: {},
  ...extra,
})
const pr = (headRepository: string, author = "code-yeongyu"): Json =>
  base("pull_request", REPOSITORY, {
    ref: "refs/pull/1/merge",
    head_ref: "feature/change",
    event: {
      pull_request: { number: 1, labels: [], user: { login: author }, head: { repo: { full_name: headRepository } } },
    },
  })

/** Only events that run code from a branch of this repository, started by someone with write access, are trusted. */
const UNTRUSTED_ONLY = ["pull_request_target", "workflow_run", "issues", "issue_comment"]

function events(trigger: string): Event[] {
  switch (trigger) {
    case "pull_request":
      return [
        { name: "same-repo pull request", trusted: true, switchTrusted: true, github: pr(REPOSITORY) },
        {
          name: "same-repo pull request by the agent account",
          trusted: true,
          switchTrusted: true,
          github: pr(REPOSITORY, "doribot-ai"),
        },
        { name: "unknown author", trusted: false, switchTrusted: false, github: pr(REPOSITORY, "") },
        { name: "missing head repository", trusted: false, switchTrusted: false, github: pr("") },
        {
          name: "same-repo pull request by another author",
          trusted: true,
          switchTrusted: false,
          github: pr(REPOSITORY, "a-collaborator"),
        },
        { name: "fork pull request", trusted: false, switchTrusted: false, github: pr(FORK, "someone") },
        {
          name: "fork pull request under a trusted login",
          trusted: false,
          switchTrusted: false,
          github: pr(FORK, "code-yeongyu"),
        },
        {
          name: "fork pull request under the agent account's login",
          trusted: false,
          switchTrusted: false,
          github: pr(FORK, "doribot-ai"),
        },
      ]
    case "push":
    case "workflow_call":
      return [
        { name: "push to dev", trusted: true, switchTrusted: true, github: base("push", REPOSITORY) },
        {
          name: "push to master",
          trusted: true,
          switchTrusted: true,
          github: base("push", REPOSITORY, { ref: "refs/heads/master" }),
        },
        { name: "a fork's own push", trusted: false, switchTrusted: false, github: base("push", FORK) },
      ]
    case "workflow_dispatch":
    case "schedule":
      return [
        {
          name: trigger,
          trusted: true,
          switchTrusted: true,
          github: base(trigger, REPOSITORY, { ref_type: "branch", ref_name: "dev" }),
        },
        {
          name: `${trigger} on release-ci/`,
          trusted: true,
          switchTrusted: true,
          github: base(trigger, REPOSITORY, {
            ref: `refs/heads/release-ci/${"a".repeat(40)}-1-1`,
            ref_type: "branch",
            ref_name: `release-ci/${"a".repeat(40)}-1-1`,
          }),
        },
        { name: `a fork's own ${trigger}`, trusted: false, switchTrusted: false, github: base(trigger, FORK) },
      ]
    default:
      return [
        {
          name: trigger,
          trusted: false,
          switchTrusted: false,
          github: base(trigger, REPOSITORY, { event: { pull_request: {} } }),
        },
      ]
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

// ci-mode's step outputs a runner output reads. By default the InstaBox macOS spend cap is not reached, so every policy
// check below sees the widest placement the switches allow.
const WITHIN_CAP: Json = { macos_cap: { outputs: { within_cap: "true" } } }
const CAP_REACHED: Json = { macos_cap: { outputs: { within_cap: "false" } } }

/** needs.<job>.outputs for each variant of ci.yml's selection flags; runner outputs are evaluated from the workflow. */
function needsVariants(workflow: Workflow, github: Json, vars: Json = {}, steps: Json = WITHIN_CAP) {
  return ["true", "false"].map((flag) => {
    const pool = flag === "true" ? "instabox" : "hosted"
    const releaseSteps = {
      choose: {
        outputs: {
          small: pool === "instabox" ? "instabox-small" : "ubuntu-24.04",
          large: pool === "instabox" ? "instabox-large" : "ubuntu-24.04",
        },
      },
    }
    const outputs = (name: string) => {
      const job = workflow.jobs?.[name]
      const declared =
        job?.uses === "./.github/workflows/release-pool.yml"
          ? workflows.get("release-pool.yml")?.jobs?.select?.outputs
          : job?.outputs
      const values: Json = {}
      if (isRecord(declared))
        for (const [key, expression] of Object.entries(declared)) {
          if (name === "release-pool" && ["small", "large"].includes(key)) {
            values[key] = evaluate(expression, { github, steps: releaseSteps })
            continue
          }
          if (!/_runner$/.test(key)) continue
          values[key] = evaluate(expression, {
            github,
            vars,
            steps: new Proxy(steps, { get: (target, name) => Reflect.get(target, name) ?? { outputs: {} } }),
          })
        }
      return new Proxy(values, { get: (target, key) => (key in target ? Reflect.get(target, key) : flag) })
    }
    const needs = new Proxy({}, { get: (_target, name) => ({ result: "success", outputs: outputs(String(name)) }) })
    return { needs, inputs: { release_pool: pool } }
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
const PUBLIC_CI = "Routine public work uses standard GitHub-hosted Ubuntu (#17358)"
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
    else if (depth === 0 && char === "|" && body[index + 1] === "|") return [body.trim()]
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
function resolve(
  workflow: Workflow,
  job: Json,
  github: Json,
  trusted = true,
  vars: Json = {},
  steps: Json = WITHIN_CAP,
): string[] {
  const found = new Set<string>()
  if (skipped(workflow, job, github, trusted)) return []
  for (const { needs, inputs } of needsVariants(workflow, github, vars, steps)) {
    for (const matrix of matrixLegs(job, { github, needs, inputs })) {
      const runsOn = job["runs-on"]
      const value = isExpression(runsOn) ? evaluate(runsOn, { github, needs, matrix, vars, inputs }) : runsOn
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

function placements(workflows: Map<string, Workflow>, vars: Json = {}): Placement[] {
  const out: Placement[] = []
  for (const [file, workflow] of workflows)
    for (const [name, job] of Object.entries(workflow.jobs ?? {})) {
      if (job["uses"] !== undefined) continue
      for (const trigger of triggers(workflow))
        for (const event of events(
          file === "release-pool.yml" && trigger === "workflow_call" ? "workflow_dispatch" : trigger,
        ))
          for (const label of resolve(workflow, job, event.github, event.trusted, vars))
            out.push({ id: `${file}/${name}`, event, label })
    }
  return out
}

// --- allow-lists ---------------------------------------------------------------------------------------------------

// Why a job may stay on a GitHub-hosted runner for a trusted event.
const WINDOWS = "Windows: InstaBox has no Windows runner"
const WINDOWS_CI =
  "Windows: hosted unless the OMO_WINDOWS_RUNNER switch names a dedicated runner for a trusted run (#16412); unset by default"
const ARM64 = "arm64 Linux: no arm64 InstaBox label"
const PINNED_UBUNTU_2204 =
  "pins the Ubuntu 22.04 image (oldest supported glibc) for its native contract; InstaBox has one image"
const MACOS_CI =
  "macOS: hosted unless the OMO_MACOS_RUNNER switch names instabox-macos (start watchdog, hosted re-run) or Blacksmith for a trusted run (#16412, #16742); unset by default"
const MACOS =
  "macOS: hosted; the OMO_MACOS_RUNNER switch covers ci.yml's compute legs only, where the start watchdog runs (#16412)"
const RELEASE_LANE =
  "release path: placed by the omo-release lane (#16569); hosted keeps npm provenance (OIDC) and publish keys"
const RELEASE_PACK = "release builds, npm packaging and checksums run on fresh GitHub-hosted runners (#18204)"
const RELEASE_FALLBACK = "keyless release work uses hosted Ubuntu if the InstaBox probe misses its deadline (#18204)"
const RELEASE_SELECTOR = "the hosted selector can choose fallback even when no InstaBox runner starts (#18204)"
const RELEASE_DRY_RUN = "exercise the hosted upload checks without publishing credentials (#18204)"
const PR_EVENT_SIGNAL =
  "no checkout and no compute (two echo steps) on every pull request event, labels included; a machine start per event buys nothing"
const FORK_DATA_BOOKKEEPING =
  "workflow_run bookkeeping over pull request data, forks included; never on a dedicated runner"

const MUTATES_HOST =
  "loads a kernel module, adds an input device and starts Xorg; its probe refuses any runner but a GitHub-hosted one (xorg-uinput-probe.ts)"
const OWN_DESKTOP =
  "installs a window manager and an X server with apt and runs a whole desktop session; the live rows need a host no other job shares"
const REAL_FILESYSTEMS =
  "loop-mounts btrfs and ext4 images and loads the zfs module; the InstaBox VM kernel has no btrfs (#16872)"
const DEPLOY_DRY_RUN =
  "proves the hosted deploy job's exact path (digest check, unpack, wrangler) with --dry-run and no token; dispatch with dry_run only"

/**
 * Jobs that resolve to a GitHub-hosted label for a trusted event, keyed `<file>/<job> <label>`, with the reason.
 * Removing the need removes the entry; an entry that no longer matches a hosted placement fails the stale check.
 */
const HOSTED_ALLOWED: Readonly<Record<string, string>> = {
  "changelog-gate.yml/changelog-gate ubuntu-26.04": PUBLIC_CI,
  "ci.yml/block-master-pr ubuntu-26.04": PUBLIC_CI,
  "ci.yml/build ubuntu-26.04": PUBLIC_CI,
  "ci.yml/ci-mode ubuntu-26.04": PUBLIC_CI,
  "ci.yml/codex-compatibility ubuntu-26.04": PUBLIC_CI,
  "ci.yml/generated-artifacts ubuntu-26.04": PUBLIC_CI,
  "ci.yml/lazycodex-published-smoke ubuntu-26.04": PUBLIC_CI,
  "ci.yml/lint-ratchet ubuntu-26.04": PUBLIC_CI,
  "ci.yml/linux-senpi-status ubuntu-26.04": PUBLIC_CI,
  "ci.yml/linux-test-status ubuntu-26.04": PUBLIC_CI,
  "ci.yml/macos-codex-status ubuntu-26.04": PUBLIC_CI,
  "ci.yml/macos-senpi-status ubuntu-26.04": PUBLIC_CI,
  "ci.yml/macos-start-watchdog ubuntu-26.04": PUBLIC_CI,
  "ci.yml/macos-test-1-status ubuntu-26.04": PUBLIC_CI,
  "ci.yml/macos-test-2-status ubuntu-26.04": PUBLIC_CI,
  "ci.yml/native-binary-parity ubuntu-26.04":
    "Only reports status for the unselected OS on a single-platform PR (#18156)",
  "ci.yml/omo-ai-payload-check ubuntu-26.04": PUBLIC_CI,
  "ci.yml/save-shard-timings ubuntu-26.04": PUBLIC_CI,
  "ci.yml/senpi-bundle-check ubuntu-26.04": PUBLIC_CI,
  "ci.yml/senpi-eq ubuntu-26.04": PUBLIC_CI,
  "ci.yml/senpi-tests-linux ubuntu-26.04": PUBLIC_CI,
  "ci.yml/test-linux ubuntu-26.04": PUBLIC_CI,
  "ci.yml/typecheck ubuntu-26.04": PUBLIC_CI,
  "ci.yml/web-doc-guard ubuntu-26.04": PUBLIC_CI,
  "ci.yml/web-doc-tests ubuntu-26.04": PUBLIC_CI,
  "ci.yml/windows-senpi-status ubuntu-26.04": PUBLIC_CI,
  "ci.yml/windows-test-1-status ubuntu-26.04": PUBLIC_CI,
  "ci.yml/windows-test-2-status ubuntu-26.04": PUBLIC_CI,
  "compiled-worker.yml/relocated-worker ubuntu-26.04": PUBLIC_CI,
  "computer-fixtures.yml/electron-linux ubuntu-26.04": PUBLIC_CI,
  "computer-fixtures.yml/native-linux ubuntu-26.04": PUBLIC_CI,
  "computer-fixtures.yml/webview-linux ubuntu-26.04": PUBLIC_CI,
  "computer-live-macos-probe.yml/ledger ubuntu-26.04": PUBLIC_CI,
  "computer-live-windows-full.yml/ledger ubuntu-26.04": PUBLIC_CI,
  "desktop-bench.yml/desktop-bench ubuntu-26.04": PUBLIC_CI,
  "desktop-linux-qa.yml/linux-desktop-qa ubuntu-26.04": PUBLIC_CI,
  "get-worker-ci.yml/install-alpine ubuntu-26.04": PUBLIC_CI,
  "get-worker-ci.yml/install-unix ubuntu-26.04": PUBLIC_CI,
  "get-worker-ci.yml/worker ubuntu-26.04": PUBLIC_CI,
  "get-worker-deploy.yml/build ubuntu-26.04": PUBLIC_CI,
  "get-worker-deploy.yml/smoke ubuntu-26.04": PUBLIC_CI,
  "lint-workflows.yml/actionlint ubuntu-26.04": PUBLIC_CI,
  "linux-trust-containers.yml/linux-trust ubuntu-26.04": PUBLIC_CI,
  "pin-bump-goldens.yml/record ubuntu-26.04": PUBLIC_CI,
  "pin-guard.yml/pin-guard ubuntu-26.04": PUBLIC_CI,
  "computer-live-windows-lease.yml/ledger ubuntu-26.04": PUBLIC_CI,
  "computer-p2-pid-route.yml/compare ubuntu-26.04": PUBLIC_CI,
  "pr-ci-cleanup.yml/cancel ubuntu-26.04": PUBLIC_CI,
  "release-state-inventory-boundary.yml/inventory-boundary ubuntu-26.04": PUBLIC_CI,
  "refresh-model-capabilities.yml/refresh ubuntu-26.04": PUBLIC_CI,
  "refresh-release-state.yml/alert ubuntu-26.04": PUBLIC_CI,
  "refresh-release-state.yml/generate ubuntu-26.04": PUBLIC_CI,
  "review-evidence.yml/review-evidence ubuntu-26.04": PUBLIC_CI,
  "review-evidence.yml/tla-mutations ubuntu-26.04": PUBLIC_CI,
  "sdk-parity.yml/sdk-parity ubuntu-26.04": PUBLIC_CI,
  "stats.yml/stats ubuntu-26.04": PUBLIC_CI,
  "trust-mutations.yml/mutations ubuntu-26.04": PUBLIC_CI,
  "web-ci.yml/e2e ubuntu-26.04": PUBLIC_CI,
  "web-ci.yml/format-lint-typecheck-build ubuntu-26.04": PUBLIC_CI,
  "web-deploy.yml/build ubuntu-26.04": PUBLIC_CI,
  "web-deploy.yml/verify ubuntu-26.04": PUBLIC_CI,
  "computer-live-linux.yml/xorg-uinput ubuntu-26.04": MUTATES_HOST,
  "computer-live-linux.yml/xvnc-scenarios ubuntu-26.04": OWN_DESKTOP,
  "isolation-linux-fs.yml/linux-fs ubuntu-26.04": REAL_FILESYSTEMS,
  "get-worker-deploy.yml/deploy-dry-run ubuntu-24.04": DEPLOY_DRY_RUN,
  "web-deploy.yml/deploy-dry-run ubuntu-24.04": DEPLOY_DRY_RUN,
  "bundled-shell-arm64.yml/bundled-shell windows-11-arm": WINDOWS,
  "ci.yml/codex-compatibility windows-latest": WINDOWS_CI,
  "ci.yml/macos-combined-1 macos-latest": MACOS_CI,
  "ci.yml/macos-combined-2 macos-latest": MACOS_CI,
  "ci.yml/macos-combined-3 macos-latest": MACOS_CI,
  "ci.yml/native-binary-parity macos-15": MACOS_CI,
  "ci.yml/native-binary-parity windows-latest": WINDOWS_CI,
  "ci.yml/senpi-tests-windows windows-latest": WINDOWS_CI,
  "ci.yml/test-windows-1 windows-latest": WINDOWS_CI,
  "ci.yml/test-windows-2 windows-latest": WINDOWS_CI,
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
  "computer-p2-pid-route.yml/probe macos-15": MACOS,
  "computer-p2-pid-route.yml/probe macos-26": MACOS,
  "computer-live-windows-full.yml/host windows-latest": WINDOWS,
  "computer-live-windows-full.yml/session windows-latest": WINDOWS,
  "computer-live-windows-lease.yml/lease windows-11-arm": WINDOWS,
  "computer-live-windows-lease.yml/lease windows-latest": WINDOWS,
  "computer-live-windows-lease.yml/placement-reader windows-latest": WINDOWS,
  "computer-live-windows-lease.yml/capture windows-latest": WINDOWS,
  "computer-live-windows-lease.yml/presence windows-11-arm": WINDOWS,
  "computer-live-windows-lease.yml/presence windows-latest": WINDOWS,
  "computer-uia-settle.yml/uia-settle windows-11-arm": WINDOWS,
  "computer-uia-settle.yml/uia-settle windows-latest": WINDOWS,
  "computer-sentinel-macos.yml/sentinel-selftest macos-15": MACOS,
  "computer-sentinel-macos.yml/sentinel-selftest macos-26": MACOS,
  "desktop-engine.yml/native-contract macos-15": RELEASE_LANE,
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
  "pr-automation-signal.yml/signal ubuntu-latest": PR_EVENT_SIGNAL,
  "pr-automation.yml/automation ubuntu-26.04": FORK_DATA_BOOKKEEPING,
  "publish-platform.yml/attest-darwin ubuntu-24.04": RELEASE_LANE,
  "publish-platform.yml/build windows-latest": WINDOWS,
  "publish-platform.yml/build ubuntu-24.04": RELEASE_FALLBACK,
  "publish-platform.yml/build-darwin ubuntu-24.04": RELEASE_PACK,
  "publish-platform.yml/darwin-helpers macos-26": RELEASE_PACK,
  "publish-platform.yml/desktop-engine-darwin macos-26": RELEASE_PACK,
  "publish-platform.yml/instabox-start-watch ubuntu-24.04": RELEASE_LANE,
  "publish.yml/shipped-runner-guard ubuntu-24.04": RELEASE_LANE,
  "publish-platform.yml/shipped-runner-guard ubuntu-24.04": RELEASE_LANE,
  "publish-platform.yml/pack-platform ubuntu-24.04": RELEASE_PACK,
  "publish-platform.yml/standalone-ready ubuntu-24.04": RELEASE_FALLBACK,
  "release-pool.yml/select ubuntu-24.04": RELEASE_SELECTOR,
  "publish-platform.yml/verify-platform-upload ubuntu-24.04": RELEASE_DRY_RUN,
  "publish-platform.yml/desktop-engine ubuntu-22.04": PINNED_UBUNTU_2204,
  "publish-platform.yml/desktop-engine ubuntu-22.04-arm": ARM64,
  "publish-platform.yml/desktop-engine windows-11-arm": WINDOWS,
  "publish-platform.yml/desktop-engine windows-latest": WINDOWS,
  "publish-platform.yml/operator-darwin ubuntu-24.04": RELEASE_LANE,
  "publish-platform.yml/publish ubuntu-24.04": RELEASE_LANE,
  "publish-platform.yml/smoke-linux-arm64 ubuntu-24.04-arm": ARM64,
  "publish.yml/beta-alert ubuntu-24.04": RELEASE_LANE,
  "publish.yml/beta-from-green-dev ubuntu-24.04": RELEASE_LANE,
  "publish.yml/beta-pick ubuntu-24.04": RELEASE_LANE,
  "publish.yml/dispatch-provenance-safe-publish ubuntu-24.04": RELEASE_LANE,
  "publish.yml/dry-pack ubuntu-24.04": RELEASE_PACK,
  "publish.yml/dry-verify ubuntu-24.04": RELEASE_DRY_RUN,
  "publish.yml/emergency-verify ubuntu-24.04": RELEASE_LANE,
  "publish.yml/omo-ai-readiness ubuntu-24.04": RELEASE_FALLBACK,
  "publish.yml/pack-main ubuntu-24.04": RELEASE_PACK,
  "publish.yml/pack-main-early ubuntu-24.04": RELEASE_PACK,
  "publish.yml/platform-ready ubuntu-24.04": RELEASE_FALLBACK,
  "publish.yml/wrapper-ready ubuntu-24.04": RELEASE_FALLBACK,
  "publish.yml/gate-reuse ubuntu-24.04": RELEASE_LANE,
  "publish.yml/generate-release-state ubuntu-24.04": RELEASE_PACK,
  "publish.yml/release-build ubuntu-24.04": RELEASE_PACK,
  "publish.yml/land-release-state ubuntu-24.04": RELEASE_LANE,
  "publish.yml/landing-alert ubuntu-24.04": RELEASE_LANE,
  "publish.yml/pin-ci ubuntu-24.04": RELEASE_LANE,
  "publish.yml/publish-main ubuntu-24.04": RELEASE_LANE,
  "publish.yml/post-publish-verify ubuntu-24.04": RELEASE_FALLBACK,
  "publish.yml/publish-wrapper ubuntu-24.04": RELEASE_LANE,
  "publish.yml/registry-wait ubuntu-24.04": RELEASE_FALLBACK,
  "publish.yml/release-announce-recovery ubuntu-24.04": RELEASE_LANE,
  "publish.yml/release-metadata ubuntu-24.04": RELEASE_LANE,
  "publish.yml/tag-prepared-source ubuntu-24.04": RELEASE_LANE,
  "publish.yml/unpin-ci ubuntu-24.04": RELEASE_LANE,
  "publish.yml/verify-exact-pinned-stamp ubuntu-24.04": RELEASE_LANE,
  "rebuild-darwin-hosted.yml/attest ubuntu-24.04": RELEASE_PACK,
  "rebuild-darwin-hosted.yml/build ubuntu-24.04": RELEASE_PACK,
  "rebuild-darwin-hosted.yml/engine macos-26": RELEASE_PACK,
  "rebuild-darwin-hosted.yml/helpers macos-26": RELEASE_PACK,
  "rebuild-darwin-hosted.yml/validate ubuntu-24.04": RELEASE_PACK,
  "windows-flake-soak.yml/soak windows-latest": WINDOWS,
}

/** Key jobs that may run somewhere other than a literal hosted ubuntu-* label, or with build steps, and why. */
const KEY_JOB_EXCEPTIONS: Readonly<Record<string, string>> = {}

/**
 * Shrink-only: key jobs still being moved to minimal hosted jobs. Delete an entry in the PR that moves its job; an entry
 * whose job already complies fails. A job listed here may also still resolve to InstaBox for a fork's own push or dispatch.
 */
const KEY_JOB_PENDING: Readonly<Record<string, string>> = {}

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
  test("#then successive commits cancel within a PR but never across PRs", () => {
    for (const [file, workflow] of workflows) {
      if (!triggers(workflow).includes("pull_request")) continue
      // A workflow that runs only when a pull request closes has no superseded run to cancel (pr-ci-cleanup.yml).
      const pullRequest = isRecord(workflow.on) ? workflow.on["pull_request"] : undefined
      if (isRecord(pullRequest) && Bun.deepEquals(pullRequest["types"], ["closed"])) continue
      const groups = workflow.concurrency
        ? [workflow.concurrency]
        : Object.values(workflow.jobs ?? {}).map((job) => job.concurrency)
      for (const group of groups) {
        if (!isRecord(group)) throw new Error(file + " must cancel superseded PR runs")
        const context = (number: number, sha: string) => ({
          github: {
            workflow: file,
            event_name: "pull_request",
            ref: `refs/pull/${number}/merge`,
            sha,
            event: { pull_request: { number } },
          },
        })
        expect(evaluate(group["cancel-in-progress"], context(1, "b"))).toBe(true)
        const key = interpolate(group.group, context(1, "a"))
        expect(interpolate(group.group, context(1, "b"))).toBe(key)
        expect(interpolate(group.group, context(2, "a"))).not.toBe(key)
      }
    }
  })

  test("#then ordinary workflows never allocate dedicated Linux capacity, even for team PRs", () => {
    const paid = all.filter(
      ({ id, event, label }) =>
        /^instabox-(small|medium|large)$/.test(label) &&
        !(
          (/^publish(?:-platform)?\.yml\//.test(id) || id === "release-probe.yml/release-probe") &&
          event.github.repository === REPOSITORY &&
          event.github.event_name === "workflow_dispatch"
        ) &&
        !(id.startsWith("ci.yml/") && event.name === "workflow_dispatch on release-ci/"),
    )
    expect([...new Set(paid.map(({ id }) => id))]).toEqual([])
  })

  test("#then every job resolves to a known hosted or dedicated label for every event", () => {
    const unknown = all.filter(({ label }) => !DEDICATED.test(label) && !HOSTED.test(label))
    expect(unknown.map(({ id, event, label }) => `${id} [${event.name}] -> ${label}`)).toEqual([])
  })

  test("#then no pull request reaches a dedicated runner (security)", () => {
    const leaks = all.filter(
      ({ event, label }) => event.github["event_name"] === "pull_request" && DEDICATED.test(label),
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

  test("#then release jobs can select dedicated runners only on a dispatch in this repository", () => {
    for (const file of ["publish.yml", "publish-platform.yml", "release-probe.yml"]) {
      const workflow = workflows.get(file)
      if (!workflow) throw new Error(file + " missing")
      for (const [name, job] of Object.entries(workflow.jobs ?? {})) {
        if (
          !/instabox|self-hosted|e2b|blacksmith|needs\.release-pool\.outputs\./i.test(
            JSON.stringify([job["runs-on"], job.strategy]),
          )
        )
          continue
        const guards = topLevelConjuncts(String(job["if"] ?? ""))
        expect(guards, file + "/" + name).toContain(`github.repository == '${REPOSITORY}'`)
        expect(guards, file + "/" + name).toContain("github.event_name == 'workflow_dispatch'")
        for (const event of ["pull_request", ...UNTRUSTED_ONLY, "schedule", "push", "workflow_dispatch"].flatMap(
          events,
        )) {
          if (event.trusted && event.github.event_name === "workflow_dispatch") continue
          expect(resolve(workflow, job, event.github, event.trusted), file + "/" + name + " " + event.name).toEqual([])
        }
      }
    }
  })

  test("#given a skipped prerequisite and a top-level OR #then always() can bypass the release guard", () => {
    const guard = `github.repository == '${REPOSITORY}' && github.event_name == 'workflow_dispatch'`
    const prerequisite = { if: guard, "runs-on": "ubuntu-24.04" }
    const workflow = { jobs: { prerequisite } }
    const job = { needs: "prerequisite", "runs-on": "instabox-small" }
    const fork = pr(FORK, "someone")
    expect(resolve(workflow, { ...job, if: `always() && ${guard}` }, fork, false)).toEqual([])
    expect(resolve(workflow, { ...job, if: `${guard} || always()` }, fork, false)).toEqual(["instabox-small"])
  })

  test("#then other workflows a fork can start through workflow_run, pull_request_target or issue events name no dedicated runner", () => {
    const offenders = [...workflows]
      .filter(
        ([file, workflow]) =>
          file !== "publish.yml" && triggers(workflow).some((trigger) => UNTRUSTED_ONLY.includes(trigger)),
      )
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

  test("#then only the release dispatch expression can pick InstaBox in a pull request workflow", () => {
    const offenders: string[] = []
    for (const [file, workflow] of workflows) {
      if (!triggers(workflow).includes("pull_request")) continue
      for (const [name, job] of Object.entries(workflow.jobs ?? {})) {
        const text = JSON.stringify([job["runs-on"], job["strategy"]])
        if (/instabox/.test(text) && !text.includes(RELEASE_CI) && !/needs\.ci-mode\.outputs\./.test(text))
          offenders.push(`${file}/${name}`)
      }
      for (const [key, expression] of Object.entries(workflow.jobs?.["ci-mode"]?.["outputs"] ?? {}))
        if (/_runner$/.test(key) && /instabox-/.test(String(expression)))
          if (!String(expression).includes(RELEASE_CI)) offenders.push(`${file}/ci-mode.outputs.${key}`)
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
    expect(onMinimalHostedLinux(job(`\${{ inputs.x && 'ubuntu-24.04' || 'instabox-small' }}`, "true"))).toBe(false)
    expect(onMinimalHostedLinux(job("macos-15", "true"))).toBe(false)
    for (const run of ["bun install --frozen-lockfile", "npm ci", "bun run build", "cargo build --release", "bun test"])
      expect(onMinimalHostedLinux(job("ubuntu-24.04", run))).toBe(false)
    expect(secretsOf({ env: { A: `\${{ secrets.NPM_TOKEN }}`, B: `\${{ secrets.GITHUB_TOKEN }}` } })).toEqual([
      "NPM_TOKEN",
    ])
  })

  test("#then the fork check sees a predicate that trusts every pull request", () => {
    const workflow: Workflow = { on: { pull_request: null }, jobs: {} }
    const loose = {
      "runs-on": `\${{ github.repository == 'code-yeongyu/oh-my-openagent' && 'instabox-large' || 'ubuntu-26.04' }}`,
    }
    const strict = { "runs-on": `\${{ ${TRUSTED_EVENT} && 'instabox-large' || 'ubuntu-26.04' }}` }
    const fork = pr(FORK, "someone")
    expect(resolve(workflow, loose, fork, false)).toEqual(["instabox-large"])
    expect(resolve(workflow, strict, fork, false)).toEqual(["ubuntu-26.04"])
  })
})

describe("macOS and Windows runner switches (#16412, #16742)", () => {
  const switches = Object.keys(SWITCH_LABELS) as RunnerSwitch[]
  const variants: Json[] = [
    ...switches.flatMap((name) => SWITCH_LABELS[name].map((label) => ({ [name]: label }))),
    Object.fromEntries(switches.flatMap((name) => SWITCH_LABELS[name].slice(0, 1).map((label) => [name, label]))),
  ]
  const unset = new Map<string, string[]>()
  for (const { id, event, label } of all)
    unset.set(`${id} [${event.name}]`, [...(unset.get(`${id} [${event.name}]`) ?? []), label])
  const resolvedWith = (vars: Json) => {
    const found = new Map<string, string[]>()
    for (const { id, event, label } of placements(workflows, vars))
      found.set(`${id} [${event.name}]`, [...(found.get(`${id} [${event.name}]`) ?? []), label])
    return found
  }
  const changed = (vars: Json, keep: (key: string) => boolean) =>
    [...resolvedWith(vars)]
      .filter(([key]) => keep(key))
      .filter(([key, labels]) => JSON.stringify(labels) !== JSON.stringify(unset.get(key)))
      .map(([key, labels]) => `${key} -> ${labels.join(",")}`)
  const untrusted = new Set(
    [...workflows].flatMap(([file, workflow]) =>
      Object.keys(workflow.jobs ?? {}).flatMap((name) =>
        triggers(workflow)
          .flatMap(events)
          .filter((event) => !event.switchTrusted)
          .map((event) => `${file}/${name} [${event.name}]`),
      ),
    ),
  )

  test("#then no switch value changes any runner for a fork, another author's pull request or a fork's own run (security)", () => {
    for (const vars of variants)
      expect({ vars, changed: changed(vars, (key) => untrusted.has(key)) }).toEqual({ vars, changed: [] })
  })

  test("#then even a formerly allowed switch changes no runner for any event", () => {
    for (const vars of variants) expect(changed(vars, () => true)).toEqual([])
  })

  test("#then a value off the allow-list changes nothing anywhere", () => {
    for (const bogus of ["self-hosted", "ubuntu-latest", "instabox-large", "macos-latest; echo"])
      expect(changed({ OMO_MACOS_RUNNER: bogus, OMO_WINDOWS_RUNNER: bogus }, () => true)).toEqual([])
  })

  test("#then every switched placement resolves to a known label", () => {
    for (const vars of variants) {
      const unknown = placements(workflows, vars).filter(({ label }) => !DEDICATED.test(label) && !HOSTED.test(label))
      expect(unknown.map(({ id, event, label }) => `${id} [${event.name}] -> ${label}`)).toEqual([])
    }
  })

  const ci = workflows.get("ci.yml")
  if (ci === undefined) throw new Error("ci.yml missing")
  const labelsOfJob = (name: string, github: Json, vars: Json, steps: Json = WITHIN_CAP) => {
    const job = ci.jobs?.[name]
    if (job === undefined) throw new Error(`ci.yml/${name} missing`)
    return resolve(ci, job, github, true, vars, steps)
  }
  const push = base("push", REPOSITORY)
  const ownPr = pr(REPOSITORY)
  const agentPr = pr(REPOSITORY, "doribot-ai")

  test.each([
    ["instabox-macos", ["macos-combined-1", "macos-combined-2", "macos-combined-3", "native-binary-parity"]],
    ["blacksmith-6vcpu-macos-15", ["macos-combined-1", "native-binary-parity"]],
  ] as const)("#given OMO_MACOS_RUNNER=%s #then pushes and team PRs stay on hosted macOS", (label, jobs) => {
    for (const github of [push, ownPr, agentPr])
      for (const name of jobs) {
        const labels = labelsOfJob(name, github, { OMO_MACOS_RUNNER: label })
        expect(labels).not.toContain(label)
        expect(labels).toContain(name === "native-binary-parity" ? "macos-15" : "macos-latest")
      }
  })

  test("#given OMO_WINDOWS_RUNNER #then ci.yml's Windows legs stay hosted for a push and for our own pull request", () => {
    const label = "blacksmith-8vcpu-windows-2025"
    for (const github of [push, ownPr, agentPr])
      for (const name of [
        "test-windows-1",
        "test-windows-2",
        "senpi-tests-windows",
        "codex-compatibility",
        "native-binary-parity",
      ]) {
        const labels = labelsOfJob(name, github, { OMO_WINDOWS_RUNNER: label })
        expect(labels).not.toContain(label)
        expect(labels).toContain("windows-latest")
      }
  })

  test("#given instabox-macos #then a re-run (run_attempt > 1) routes macOS to hosted, even with a Blacksmith override", () => {
    const rerun = { ...ownPr, run_attempt: "2" }
    expect(labelsOfJob("macos-combined-1", rerun, { OMO_MACOS_RUNNER: "instabox-macos" })).toEqual(["macos-latest"])
    expect(labelsOfJob("native-binary-parity", rerun, { OMO_MACOS_RUNNER: "instabox-macos" })).toContain("macos-15")
    expect(labelsOfJob("macos-combined-1", rerun, { OMO_MACOS_RUNNER: "blacksmith-6vcpu-macos-15" })).toEqual([
      "macos-latest",
    ])
  })

  test("#given instabox-macos #when the spend cap is reached or unknown #then every macOS leg is hosted, even with a Blacksmith override (#16672, #16742)", () => {
    const instabox = { OMO_MACOS_RUNNER: "instabox-macos" }
    const unknown: Json = {}
    for (const steps of [CAP_REACHED, unknown])
      for (const github of [push, ownPr]) {
        for (const name of ["macos-combined-1", "macos-combined-2", "macos-combined-3"])
          expect(labelsOfJob(name, github, instabox, steps)).toEqual(["macos-latest"])
        const parity = labelsOfJob("native-binary-parity", github, instabox, steps)
        expect(parity).toContain("macos-15")
        expect(parity).not.toContain("instabox-macos")
      }
    expect(
      labelsOfJob("macos-combined-1", push, { OMO_MACOS_RUNNER: "blacksmith-6vcpu-macos-15" }, CAP_REACHED),
    ).toEqual(["macos-latest"])
  })

  test("#then a release's own CI keeps instabox-macos whatever the switch or the spend cap says (#16569)", () => {
    const release = base("workflow_dispatch", REPOSITORY, { ref: `refs/heads/release-ci/${"a".repeat(40)}-1-1` })
    for (const vars of [{}, { OMO_MACOS_RUNNER: "blacksmith-6vcpu-macos-15" }, { OMO_MACOS_RUNNER: "instabox-macos" }])
      expect(labelsOfJob("macos-combined-1", release, vars, CAP_REACHED)).toEqual(["instabox-macos"])
  })

  test("#then every expression that reads a switch carries the trusted-author predicate and the allow-list verbatim", () => {
    const offenders: string[] = []
    for (const [file, workflow] of workflows)
      for (const [name, job] of Object.entries(workflow.jobs ?? {})) {
        const outputs = isRecord(job["outputs"]) ? Object.values(job["outputs"]).map(String) : []
        const texts = [String(job["runs-on"] ?? ""), ...outputs]
        for (const text of texts)
          for (const name2 of switches)
            if (text.includes(`vars.${name2}`) && !text.includes(switchExpression(name2).replace(/ && vars\.\w+$/, "")))
              offenders.push(`${file}/${name} reads vars.${name2} without the guarded expression`)
      }
    expect(offenders).toEqual([])
    expect(switchExpression("OMO_MACOS_RUNNER").startsWith(TRUSTED_AUTHOR_EVENT)).toBe(true)
  })

  test("#then the fork check sees a switch read without the trusted-author predicate", () => {
    const workflow: Workflow = { on: { pull_request: null }, jobs: {} }
    const loose = { "runs-on": `\${{ ${TRUSTED_EVENT} && vars.OMO_MACOS_RUNNER || 'macos-latest' }}` }
    const outsider = pr(REPOSITORY, "a-collaborator")
    expect(resolve(workflow, loose, outsider, true, { OMO_MACOS_RUNNER: "instabox-macos" })).toEqual(["instabox-macos"])
    const strict = { "runs-on": `\${{ ${switchExpression("OMO_MACOS_RUNNER")} || 'macos-latest' }}` }
    expect(resolve(workflow, strict, outsider, true, { OMO_MACOS_RUNNER: "instabox-macos" })).toEqual(["macos-latest"])
  })

  test("#then the opt-in placement-reader workflow requires exactly one passing native test", () => {
    const workflow = workflows.get("computer-live-windows-lease.yml")
    if (workflow === undefined) throw new Error("computer-live-windows-lease.yml missing")
    const dispatch = workflow.on ?? workflow.true
    const inputs =
      isRecord(dispatch) && isRecord(dispatch["workflow_dispatch"])
        ? dispatch["workflow_dispatch"]["inputs"]
        : undefined
    if (!isRecord(inputs) || !isRecord(inputs["run_placement_reader"]))
      throw new Error("run_placement_reader input missing")
    expect(inputs["run_placement_reader"]["default"]).toBe(false)
    expect(inputs["run_placement_reader"]["required"]).toBe(true)

    const job = workflow.jobs?.["placement-reader"]
    if (job === undefined) throw new Error("placement-reader job missing")
    expect(job["if"]).toBe("inputs.run_placement_reader")
    expect(job["runs-on"]).toBe("windows-latest")
    const probe = Array.isArray(job["steps"])
      ? job["steps"].find((step) => isRecord(step) && step["name"] === "Owned HWND placement reader probe")
      : undefined
    if (!isRecord(probe)) throw new Error("placement-reader probe step missing")
    const run = String(probe["run"] ?? "")
    expect(run).toContain("./script/qa/computer/pool/windows-placement-reader-guard.sh")
  })

  test("#then the opt-in capture legs are graded by the one shared single-test guard", () => {
    const workflow = workflows.get("computer-live-windows-lease.yml")
    const dispatch = workflow?.on ?? workflow?.true
    const inputs = isRecord(dispatch) && isRecord(dispatch["workflow_dispatch"]) ? dispatch["workflow_dispatch"] : {}
    expect(inputs["inputs"]).toMatchObject({ run_capture: { type: "boolean", required: true, default: false } })

    const job = workflow?.jobs?.["capture"]
    expect(job).toMatchObject({
      if: "inputs.run_capture",
      env: { GUARD: "./script/qa/computer/pool/windows-placement-reader-guard.sh" },
    })
    const steps = Array.isArray(job?.["steps"]) ? job["steps"].filter(isRecord) : []
    const graded = steps.flatMap((step) => String(step["run"] ?? "").match(/^"\$GUARD" "\$log" \S+$/gm) ?? [])
    expect(graded).toEqual(['"$GUARD" "$log" capture_marker_pixels', '"$GUARD" "$log" capture_session0_refused'])
  })

  test.skipIf(POSIX_WORKFLOW_ONLY)(
    "#then the placement-reader guard accepts one CRLF pass and rejects zero or wrong tests",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "placement-reader-guard-"))
      try {
        const log = join(dir, "cargo.log")
        const passing = [
          "running 1 test\r\n",
          "test owned_fixture_current_and_unavailable_are_classified_without_foreground_changes ... ok\r\n",
          "test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 14 filtered out; finished in 0.00s\r\n",
        ].join("")
        writeFileSync(log, passing)
        const guard = "script/qa/computer/pool/windows-placement-reader-guard.sh"
        const expected = "owned_fixture_current_and_unavailable_are_classified_without_foreground_changes"
        const accepted = Bun.spawnSync(["bash", guard, log, expected])
        expect(accepted.exitCode).toBe(0)

        const wrong_name = Bun.spawnSync(["bash", guard, log, "wrong_test_name"])
        expect(wrong_name.exitCode).not.toBe(0)

        writeFileSync(
          log,
          "running 0 tests\n" +
            "test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 1 filtered out; finished in 0.00s\n",
        )
        const zero_tests = Bun.spawnSync(["bash", guard, log, expected])
        expect(zero_tests.exitCode).not.toBe(0)

        writeFileSync(
          log,
          "running 1 test\n" +
            "test another_test ... ok\n" +
            "test owned_fixture_current_and_unavailable_are_classified_without_foreground_changes ... ok\n" +
            "test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 13 filtered out; finished in 0.00s\n",
        )
        const multiple_tests = Bun.spawnSync(["bash", guard, log, expected])
        expect(multiple_tests.exitCode).not.toBe(0)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  )
})
