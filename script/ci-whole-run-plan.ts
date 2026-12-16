#!/usr/bin/env bun
// Replays the Linux legs of a commit's own .github/workflows/ci.yml as whole-run shards: one sandbox per shard, set
// up like a GitHub runner (the bun version ci.yml pins, node in a directory of its own, umask 022, runner variables).
// Every Linux leg ci.yml runs for a pull request is either replayed in a shard or named in NOT_REPLAYED with the
// reason, so a job added to ci.yml cannot silently drop out of a whole run used as a merge basis (#16760).
//
// Linux only: a whole run never replays the Windows or macOS legs. The planner runs ci.yml's own classifier
// (ci-fast-path.mjs) over the merge base with --base-ref and the head, and refuses a platform-sensitive pull request
// (fullMatrix): it needs its platform legs green, hosted or on a box of that platform. #16614 failed
// codex-compatibility (windows-latest, platform) and test-windows-2 (a) as well, which no Linux replay catches.
//
// usage: bun script/ci-whole-run-plan.ts --ref <sha> [--base dev] [--base-ref origin/<base>] [--repo owner/name]
//          [--timeout-minutes 90]
//          [--json <result.json>] [--runner <path to whole-run.ts>]
// Without --runner it prints the whole-run argument list as JSON; with it, it runs that runner and exits with its code.
// Run it from a trusted checkout of the base branch: the planner and the classifier it imports come from the working
// tree, and only ci.yml and the diff are read from the head under test.
import { $ } from "bun"

import type { CiMode } from "./ci-fast-path.mjs"
import { trustedRunner } from "./ci-trusted-runner"
import { classifyPullRequest } from "./ci-whole-run-mode"
import { ciModeOutputs, evaluateIf, type LegScope, type Matrix, substitute } from "./ci-workflow-expressions"

type Step = { name?: string; run?: string; if?: string; env?: Record<string, unknown>; "working-directory"?: string }
type Job = {
  "runs-on"?: string
  if?: string
  env?: Record<string, unknown>
  strategy?: { matrix?: { include?: Matrix[] } & Record<string, unknown> }
  steps?: Step[]
}
type Workflow = { env?: Record<string, unknown>; jobs: Record<string, Job> }

export const SHARDS: Record<string, readonly string[]> = {
  "t-omo-opencode": ["test-linux (omo-opencode)"],
  "t-memory-core": ["test-linux (memory-core)"],
  "t-remainder-1": ["test-linux (remainder-1)"],
  "t-remainder-2": ["test-linux (remainder-2)"],
  "senpi-one": ["senpi-tests-linux (one)"],
  "senpi-two": ["senpi-tests-linux (two)"],
  checks: ["typecheck", "lint-ratchet", "senpi-bundle-check"],
  build: ["build", "senpi-eq", "omo-ai-payload-check"],
  "codex-full": ["codex-compatibility (ubuntu-latest, full)"],
}

const NOT_REPLAYED = new Map(
  Object.entries({
    "ci-mode": "classifies the event; ci-workflow-expressions.ts models its pull request outputs",
    "block-master-pr": "checks the pull request's target branch on GitHub",
    "linux-test-status": "aggregates other jobs' results",
    "linux-senpi-status": "aggregates other jobs' results",
    "windows-test-1-status": "aggregates other jobs' results",
    "windows-test-2-status": "aggregates other jobs' results",
    "windows-senpi-status": "aggregates other jobs' results",
    "macos-test-1-status": "aggregates other jobs' results",
    "macos-test-2-status": "aggregates other jobs' results",
    "macos-codex-status": "aggregates other jobs' results",
    "macos-senpi-status": "aggregates other jobs' results",
    "save-shard-timings": "merges timing artifacts uploaded by other jobs",
    "lazycodex-published-smoke": "tests the already published npm package, not this commit",
    "draft-release": "runs only for a release",
    "web-doc-tests":
      "runs only for a web-only pull request, which a whole run (runHeavy) never is; the test shards run those root tests",
    "web-doc-guard": "diffs against the pull request's base sha and gates its steps on a step output (#16739)",
    "generated-artifacts":
      "regenerates every generated artifact in the checkout and fails on its git diff (#16952); a whole run builds those artifacts itself, so a replay proves nothing the shards do not",
  }),
)

// Historical workflows before #16806 have no watchdog. Keep required mappings
// checked for staleness, but account for this control job only when present.
const OPTIONAL_CONTROLS = new Map([
  ["macos-start-watchdog", "monitors macOS runner allocation and cancels the Actions run; runs no tests in Linux"],
])

// Steps that need GitHub itself: other steps' outcomes, uploaded artifacts, or the synthetic pull request merge commit.
const SKIPPED_STEPS = [
  /^Write job summary$/,
  /^Copy the timing snapshot for this shard$/,
  /^Check that this leg ran its tests$/,
  /^Verify release-written schema artifacts$/,
]

type Leg = { label: string; job: string; jobDef: Job; scope: LegScope }

function legsOf(job: string, jobDef: Job, ciModeOutputs: ReadonlyMap<string, string>): Leg[] {
  const matrix = jobDef.strategy?.matrix
  if (matrix === undefined) return [{ label: job, job, jobDef, scope: { matrix: {}, ciModeOutputs } }]
  const axes = Object.entries(matrix).filter(([key]) => key !== "include" && key !== "exclude")
  let combos: Matrix[] = [{}]
  for (const [key, values] of axes) {
    const list = Array.isArray(values) ? values : [values]
    combos = combos.flatMap((combo) => list.map((value) => ({ ...combo, [key]: String(value) })))
  }
  if (matrix.include !== undefined) {
    combos = axes.length === 0 ? [] : combos
    for (const entry of matrix.include)
      combos.push(Object.fromEntries(Object.entries(entry).map(([k, v]) => [k, String(v)])))
  }
  return combos.map((combo) => ({
    label: `${job} (${Object.values(combo).join(", ")})`,
    job,
    jobDef,
    scope: { matrix: combo, ciModeOutputs },
  }))
}

const TRUSTED_LINUX_RUNNERS = new Set([trustedRunner("small"), trustedRunner("medium"), trustedRunner("large")])

function isLinuxLeg(leg: Leg): boolean {
  if (Object.hasOwn(leg.scope.matrix, "os")) return /^ubuntu/.test(leg.scope.matrix.os ?? "")
  const runsOn = String(leg.jobDef["runs-on"] ?? "")
  if (runsOn.includes("linux_runner")) return true
  if (runsOn.includes("macos_runner")) return false
  return /^ubuntu/.test(runsOn) || TRUSTED_LINUX_RUNNERS.has(runsOn)
}

function exportsOf(
  env: Record<string, unknown> | undefined,
  scope: LegScope,
  problems: string[],
  where: string,
): string[] {
  return Object.entries(env ?? {}).map(
    ([key, value]) => `export ${key}=${JSON.stringify(substitute(String(value), scope, problems, where))}`,
  )
}

// Each step runs in a bash process of its own, as GitHub runs it (`bash --noprofile --norc -eo pipefail`), and a
// failed step ends the job explicitly: errexit is ignored inside a subshell whose status a `||` list tests, so steps
// inlined into one `( ... ) || fail` block would let every step but the last fail unnoticed.
export function jobScript(label: string, preamble: string, steps: readonly { name: string; body: string }[]): string {
  const lines = steps.map(
    ({ name, body }, index) =>
      `echo ${JSON.stringify(`::step:: ${name}`)}\n` +
      `echo ${Buffer.from(body).toString("base64")} | base64 -d > "$RUNNER_TEMP/step-${index}.sh" && ` +
      `bash --noprofile --norc -eo pipefail "$RUNNER_TEMP/step-${index}.sh" || exit 1`,
  )
  return `echo ${JSON.stringify(`=== JOB ${label}`)}\n(\n${preamble}\n${lines.join("\n")}\n) || { echo ${JSON.stringify(`=== JOB ${label} FAILED`)}; fail=1; }`
}

function legSteps(workflow: Workflow, leg: Leg, problems: string[]): { name: string; body: string }[] {
  const jobEnv = [
    ...exportsOf(workflow.env, leg.scope, problems, leg.label),
    ...exportsOf(leg.jobDef.env, leg.scope, problems, leg.label),
  ]
  const steps: { name: string; body: string }[] = []
  for (const step of leg.jobDef.steps ?? []) {
    const name = step.name ?? ""
    const where = `${leg.label} / ${name}`
    if (step.run === undefined || SKIPPED_STEPS.some((pattern) => pattern.test(name))) continue
    if (!evaluateIf(step.if, leg.scope, problems, where)) continue
    const body = [
      ...jobEnv,
      ...(step["working-directory"] === undefined
        ? []
        : [`cd ${JSON.stringify(substitute(step["working-directory"], leg.scope, problems, where))}`]),
      ...exportsOf(step.env, leg.scope, problems, where),
      substitute(step.run, leg.scope, problems, where),
    ].join("\n")
    steps.push({ name, body })
  }
  return steps
}

export type WholeRunPlan = { bunVersion: string; shards: Record<string, string>; setup: string }

export function planWholeRun(
  ciYml: string,
  options: { sha: string; base: string; repo: string; mode: CiMode },
): WholeRunPlan {
  const workflow = Bun.YAML.parse(ciYml) as Workflow
  const bunVersion = /bun-version:\s*"?([0-9.]+)"?/.exec(ciYml)?.[1]
  if (bunVersion === undefined) throw new Error("ci.yml pins no bun-version")

  const problems: string[] = []
  const linuxLegs = new Map<string, Leg>()
  const outputs = ciModeOutputs(options.mode)
  if (options.mode.fullMatrix)
    problems.push(
      "platform-sensitive pull request: ci-fast-path.mjs classifies base...head as fullMatrix, so the selected platform legs must run; a whole run replays Linux legs only and cannot be the merge basis",
    )
  for (const [job, jobDef] of Object.entries(workflow.jobs)) {
    for (const leg of legsOf(job, jobDef, outputs)) if (isLinuxLeg(leg)) linuxLegs.set(leg.label, leg)
  }
  const mapped = new Set(Object.values(SHARDS).flat())
  for (const [label, leg] of linuxLegs) {
    if (!mapped.has(label) && !NOT_REPLAYED.has(leg.job) && !OPTIONAL_CONTROLS.has(leg.job))
      problems.push(`Linux leg "${label}" is neither in a shard nor in NOT_REPLAYED`)
  }
  for (const label of mapped)
    if (!linuxLegs.has(label)) problems.push(`shard leg "${label}" is not a Linux leg of ci.yml`)
  for (const job of NOT_REPLAYED.keys())
    if (!Object.hasOwn(workflow.jobs, job)) problems.push(`NOT_REPLAYED job "${job}" is not in ci.yml`)

  const preamble = [
    "umask 022",
    'export RUNNER_TEMP="$(mktemp -d)"',
    "export RUNNER_OS=Linux CI=true GITHUB_ACTIONS=true GITHUB_EVENT_NAME=pull_request",
    'export GITHUB_STEP_SUMMARY="$RUNNER_TEMP/summary.md" GITHUB_OUTPUT="$RUNNER_TEMP/output" GITHUB_ENV="$RUNNER_TEMP/env"',
    `export GITHUB_SHA=${options.sha} GITHUB_BASE_REF=${options.base} GITHUB_REPOSITORY=${options.repo} GITHUB_RUN_ID=0 GITHUB_RUN_ATTEMPT=1`,
    'export PATH="$HOME/ci-node/bin:$PATH"',
  ].join("\n")
  const shards: Record<string, string> = {}
  for (const [shard, labels] of Object.entries(SHARDS)) {
    const jobs = labels.flatMap((label) => {
      const leg = linuxLegs.get(label)
      if (leg === undefined) return []
      if (!evaluateIf(leg.jobDef.if, leg.scope, problems, label)) {
        problems.push(`shard leg "${label}" does not run for a pull request`)
        return []
      }
      return [jobScript(label, preamble, legSteps(workflow, leg, problems))]
    })
    shards[shard] = `fail=0\n${jobs.join("\n")}\nexit $fail\n`
  }
  if (problems.length > 0) throw new Error(`ci.yml cannot be replayed as a whole run:\n${problems.join("\n")}`)

  const setup = [
    "set -e",
    "umask 022",
    `curl -fsSL https://bun.sh/install | bash -s "bun-v${bunVersion}" >/dev/null`,
    `[ "$(bun --version)" = "${bunVersion}" ] || { echo "bun pin failed: $(bun --version)"; exit 1; }`,
    'mkdir -p "$HOME/ci-node/bin" && cp "$(readlink -f "$(command -v node)")" "$HOME/ci-node/bin/node"',
    "bun install --frozen-lockfile",
  ].join(" && ")
  return { bunVersion, shards, setup }
}

export function wholeRunArguments(
  plan: WholeRunPlan,
  options: { sha: string; repo: string; timeoutMinutes: string; json?: string },
): string[] {
  const args = ["--repo", options.repo, "--ref", options.sha, "--timeout-minutes", options.timeoutMinutes]
  if (options.json !== undefined) args.push("--json", options.json)
  args.push("--setup", plan.setup)
  for (const [shard, script] of Object.entries(plan.shards)) {
    args.push("--shard", `${shard}=echo ${Buffer.from(script).toString("base64")} | base64 -d | bash`)
  }
  return args
}

if (import.meta.main) {
  const flags = new Map<string, string>()
  const argv = process.argv.slice(2)
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index]
    const value = argv[index + 1]
    if (flag === undefined || !flag.startsWith("--") || value === undefined)
      throw new Error(`bad argument near ${flag}`)
    flags.set(flag.slice(2), value)
  }
  const sha = flags.get("ref")
  if (sha === undefined || !/^[0-9a-f]{40}$/.test(sha)) throw new Error("--ref <full 40-character sha> is required")
  const repo = flags.get("repo") ?? "code-yeongyu/oh-my-openagent"
  const base = flags.get("base") ?? "dev"
  const ciYml = await $`git show ${sha}:.github/workflows/ci.yml`.text()
  const mode = await classifyPullRequest(process.cwd(), flags.get("base-ref") ?? `origin/${base}`, sha)
  const plan = planWholeRun(ciYml, { sha, base, repo, mode })
  const args = wholeRunArguments(plan, {
    sha,
    repo,
    timeoutMinutes: flags.get("timeout-minutes") ?? "90",
    json: flags.get("json"),
  })
  const runner = flags.get("runner")
  if (runner === undefined) {
    console.log(JSON.stringify(args))
  } else {
    const child = Bun.spawn(["bun", runner, ...args], { stdout: "inherit", stderr: "inherit" })
    process.exit(await child.exited)
  }
}
