/// <reference types="bun-types" />

// Platform contract (#16077): a pull request runs every job of every workflow on Linux, with no label, body line or
// branch name that changes it. The matrix contexts keep their names because the leg still reports, but it runs on
// ubuntu with every heavy step skipped; a job with no Linux leg is skipped at the job level. macOS and Windows run on
// every push and dispatch, and a red dev push is answered by auto-revert.yml.

import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { load } from "js-yaml"
import { type ExpressionContext, evaluate } from "../test-support/github-expression"

const workflowsDir = new URL("../.github/workflows/", import.meta.url)
const NOT_FULL_MATRIX = "needs.ci-mode.outputs.full_matrix != 'true'"

type Workflow = Record<string, unknown>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function workflow(file: string): Workflow {
  const parsed: unknown = load(readFileSync(new URL(file, workflowsDir), "utf8"))
  if (!isRecord(parsed)) throw new Error(`${file} must parse as an object`)
  return parsed
}

function jobs(file: string): Record<string, unknown> {
  const found = workflow(file)["jobs"]
  if (!isRecord(found)) throw new Error(`${file} must define jobs`)
  return found
}

function job(file: string, name: string): Record<string, unknown> {
  const found = jobs(file)[name]
  if (!isRecord(found)) throw new Error(`${file} must define ${name}`)
  return found
}

function isExpression(value: unknown): boolean {
  return typeof value === "string" && value.includes("${{")
}

function matrixLegs(job: Record<string, unknown>, context: ExpressionContext): Record<string, unknown>[] {
  const strategy = job["strategy"]
  if (!isRecord(strategy)) return [{}]
  const raw = isExpression(strategy["matrix"]) ? evaluate(strategy["matrix"], context) : strategy["matrix"]
  if (!isRecord(raw)) throw new Error("matrix must resolve to an object")
  const resolved = Object.fromEntries(
    Object.entries(raw).map(([key, value]) => [key, isExpression(value) ? evaluate(value, context) : value]),
  )
  const { include = [], exclude, ...dimensions } = resolved
  if (exclude !== undefined) throw new Error("matrix exclude is not modelled here")
  if (!Array.isArray(include)) throw new Error("matrix include must resolve to a list")
  const keys = Object.keys(dimensions)
  let legs: Record<string, unknown>[] = keys.length === 0 ? [] : [{}]
  for (const [key, values] of Object.entries(dimensions)) {
    if (!Array.isArray(values)) throw new Error(`matrix ${key} must resolve to a list`)
    legs = legs.flatMap((leg) => values.map((value: unknown) => ({ ...leg, [key]: value })))
  }
  const base = [...legs]
  for (const row of include.filter(isRecord)) {
    const matches =
      keys.length === 0 ? [] : base.filter((leg) => keys.every((key) => !(key in row) || leg[key] === row[key]))
    if (matches.length === 0) legs.push({ ...row })
    for (const leg of matches) Object.assign(leg, row)
  }
  return legs
}

// A ci-mode runner output, computed from the workflow's own expression for this event.
function ciModeRunner(file: string, github: Record<string, unknown>, output: string): unknown {
  const ciMode = jobs(file)["ci-mode"]
  const outputs = isRecord(ciMode) ? ciMode["outputs"] : undefined
  const expression = isRecord(outputs) ? outputs[output] : undefined
  return expression === undefined ? undefined : evaluate(expression, { github })
}

function scheduledRunners(file: string, github: Record<string, unknown>, fullMatrix: string): string[] {
  const needs = new Proxy(
    {
      "ci-mode": {
        outputs: {
          full_matrix: fullMatrix,
          run_heavy: "true",
          // Where the Linux test jobs run when they run: a pull request, release CI, and on dev the newest commit's
          // platform run (a light dev push runs none, #16412, covered by ci-light-dev-push.test.ts).
          run_tests: "true",
          linux_runner: ciModeRunner(file, github, "linux_runner"),
          macos_runner: ciModeRunner(file, github, "macos_runner"),
          light_runner: ciModeRunner(file, github, "light_runner"),
        },
      },
    },
    { get: (target, key) => Reflect.get(target, key) ?? { result: "success", outputs: { full_matrix: fullMatrix } } },
  )
  const runners: string[] = []
  for (const [name, definition] of Object.entries(jobs(file))) {
    if (!isRecord(definition) || definition["uses"] !== undefined) continue
    const runsOn = definition["runs-on"]
    if (typeof runsOn === "string" && !isExpression(runsOn) && runsOn.startsWith("ubuntu-")) continue
    if (definition["if"] !== undefined && !evaluate(definition["if"], { github, needs })) continue
    for (const matrix of matrixLegs(definition, { github, needs })) {
      const label = isExpression(runsOn) ? evaluate(runsOn, { github, needs, matrix }) : runsOn
      runners.push(`${name}: ${String(label)}`)
    }
  }
  return runners
}

const nonLinux = (runners: string[]) => runners.filter((runner) => !/: ubuntu-/.test(runner))

function pullRequestWorkflows(): string[] {
  return readdirSync(workflowsDir)
    .filter((file) => /\.ya?ml$/.test(file))
    .filter((file) => {
      const parsed = workflow(file)
      const triggers = parsed["on"] ?? parsed["true"]
      const events = isRecord(triggers) ? Object.keys(triggers) : [triggers].flat().map(String)
      return events.includes("pull_request") || events.includes("pull_request_target")
    })
}

const REPOSITORY = "code-yeongyu/oh-my-openagent"
const pullRequest = (labels: readonly string[] = [], headRepository = REPOSITORY) => ({
  event_name: "pull_request",
  ref: "refs/pull/1/merge",
  head_ref: "feature/change",
  repository: REPOSITORY,
  event: {
    pull_request: {
      number: 1,
      labels: labels.map((name) => ({ name })),
      head: { repo: { full_name: headRepository } },
    },
  },
})
const push = { event_name: "push", ref: "refs/heads/dev", repository: REPOSITORY, event: {} }

describe("#given every workflow a pull request triggers", () => {
  test.each([
    ["no label", []],
    ["the former opt-in label", ["ci:full-matrix"]],
  ])("#then a pull request with %s schedules no macOS or Windows runner", (_name, labels) => {
    const scheduled = pullRequestWorkflows().flatMap((file) =>
      nonLinux(scheduledRunners(file, pullRequest(labels), "false")).map((runner) => `${file} ${runner}`),
    )
    expect(scheduled).toEqual([])
  })

  test("#then no workflow reads a platform label or a Platform-reason line", () => {
    const readers = readdirSync(workflowsDir)
      .filter((file) => /\.ya?ml$/.test(file))
      .filter((file) =>
        /ci:full-matrix|Platform-reason|pr-platform-decision/.test(readFileSync(new URL(file, workflowsDir), "utf8")),
      )
    expect(readers).toEqual([])
  })
})

describe("#given a push to dev", () => {
  test("#then ci.yml schedules macOS and Windows runners", () => {
    const runners = nonLinux(scheduledRunners("ci.yml", push, "true"))
    expect(runners.some((runner) => runner.endsWith(": macos-latest"))).toBe(true)
    expect(runners.some((runner) => runner.endsWith(": windows-latest"))).toBe(true)
  })

  test("#then auto-revert.yml answers a finished (red or green) CI or CI platform push run on dev and nothing else", () => {
    const triggers = workflow("auto-revert.yml")["on"]
    if (!isRecord(triggers) || !isRecord(triggers["workflow_run"]))
      throw new Error("auto-revert must run on workflow_run")
    expect(Object.keys(triggers)).toEqual(["workflow_run"])
    expect(triggers["workflow_run"]).toEqual({
      workflows: [workflow("ci.yml")["name"], workflow("ci-platform.yml")["name"]],
      types: ["completed"],
      branches: ["dev"],
    })
    const condition = job("auto-revert.yml", "revert")["if"]
    const runFor = (workflowRun: Record<string, unknown>) =>
      evaluate(condition, {
        github: {
          repository: REPOSITORY,
          event: {
            workflow_run: {
              event: "push",
              head_branch: "dev",
              conclusion: "failure",
              head_repository: { full_name: REPOSITORY },
              ...workflowRun,
            },
          },
        },
      })
    expect(runFor({})).toBe(true)
    // A green run settles a decision deferred while it was running (#16565 review).
    expect(runFor({ conclusion: "success" })).toBe(true)
    expect(runFor({ conclusion: "cancelled" })).toBe(false)
    expect(runFor({ event: "pull_request" })).toBe(false)
    expect(runFor({ head_branch: "master" })).toBe(false)
    expect(runFor({ head_repository: { full_name: "someone/oh-my-openagent" } })).toBe(false)
  })
})

describe("#given the OS matrix jobs that report required contexts", () => {
  test.each(["codex-compatibility"])(
    "#then %s allocates a macOS or Windows runner only for the full matrix",
    (name) => {
      const runsOn = String(job("ci.yml", name)["runs-on"])
      expect(runsOn).toContain(NOT_FULL_MATRIX)
      const resolve = (os: string, fullMatrix: string) =>
        evaluate(runsOn, {
          github: push,
          matrix: { os },
          // The hosted Linux runner (a fork PR or a merge group); the InstaBox routing has its own tests below.
          needs: { "ci-mode": { outputs: { full_matrix: fullMatrix, linux_runner: '"ubuntu-26.04"' } } },
        })
      for (const os of ["macos-latest", "windows-latest"]) {
        expect(resolve(os, "false")).toBe("ubuntu-26.04")
        expect(resolve(os, "")).toBe("ubuntu-26.04")
        expect(resolve(os, "true")).toBe(os)
      }
      expect(resolve("ubuntu-latest", "true")).toBe("ubuntu-26.04")
      expect(resolve("ubuntu-latest", "false")).toBe("ubuntu-26.04")
    },
  )
})

describe("#given the platform jobs that have no ubuntu leg (native binary parity, the split Windows jobs)", () => {
  test.each(["native-binary-parity", "test-windows-1", "test-windows-2", "senpi-tests-windows"])(
    "#then %s is skipped outside the full matrix and heavy validation",
    (name) => {
      const condition = String(job("ci.yml", name)["if"])
      expect(condition).toBe("needs.ci-mode.outputs.run_heavy == 'true' && needs.ci-mode.outputs.full_matrix == 'true'")
    },
  )
})

describe("#given ci-platform.yml, the newest-only full matrix on dev (#16412)", () => {
  // The newest-only mechanism: one concurrency group for every dev push and no cancel-in-progress, so GitHub supersedes
  // a still-pending full run with the newer one and never cancels a full run that has started.
  test("#then every dev push shares one group and a started run is never cancelled", () => {
    const concurrency = workflow("ci-platform.yml")["concurrency"]
    if (!isRecord(concurrency)) throw new Error("ci-platform.yml must define concurrency")
    const group = (github: unknown) =>
      String(concurrency["group"]).replace(/\$\{\{\s*(.+?)\s*\}\}/g, (_match, body: string) =>
        String(evaluate(body, { github })),
      )
    const pushAt = (sha: string) => ({
      workflow: "CI platform",
      event_name: "push",
      event: {},
      ref: "refs/heads/dev",
      sha,
    })
    expect(group(pushAt("a".repeat(40)))).toBe(group(pushAt("b".repeat(40))))
    expect(evaluate(String(concurrency["cancel-in-progress"]), { github: pushAt("a".repeat(40)) })).toBe(false)
  })
})

describe("#given the path-filtered workflows that also run macOS/Windows on dev pushes", () => {
  test.each([
    "computer-engine.yml",
    "computer-fixtures.yml",
    "desktop-engine.yml",
    "desktop-windows-qa.yml",
    "desktop-linux-qa.yml",
    "engine-trust-helper.yml",
    "get-worker-ci.yml",
    "git-job-helper.yml",
  ])("#then %s cancels a superseded PR run but lets a dev run finish and collapses pending dev runs", (file) => {
    const concurrency = workflow(file)["concurrency"]
    if (!isRecord(concurrency)) throw new Error(`${file} must define concurrency`)
    const group = (github: unknown) =>
      String(concurrency["group"]).replace(/\$\{\{\s*(.+?)\s*\}\}/g, (_match, body: string) =>
        String(evaluate(body, { github })),
      )
    const pr = { workflow: "W", event_name: "pull_request", event: { pull_request: { number: 7 } }, sha: "a" }
    const pushAt = (sha: string) => ({ workflow: "W", event_name: "push", event: {}, ref: "refs/heads/dev", sha })

    expect(group(pr)).toBe("W-7")
    expect(evaluate(concurrency["cancel-in-progress"], { github: pr })).toBe(true)
    expect(group(pushAt("a"))).toBe(group(pushAt("b")))
    expect(evaluate(concurrency["cancel-in-progress"], { github: pushAt("a") })).toBe(false)
  })
})

// Ordinary CI stays hosted. release-runner-event-guard.test.ts limits dedicated runners to trusted release and deploy jobs.
describe("#given the heavy Linux jobs routed by ci-mode's linux_runner", () => {
  const testLinux = (github: Record<string, unknown>) =>
    scheduledRunners("ci.yml", github, "false").filter((runner) => runner.startsWith("test-linux:"))

  test.each([
    ["a pull request from a branch of this repository", pullRequest()],
    ["a fork pull request", pullRequest([], "someone/oh-my-openagent")],
    ["a dev push", push],
    ["a master push", { ...push, ref: "refs/heads/master" }],
  ])("#then %s runs them on GitHub-hosted runners", (_name, github) => {
    expect(new Set(testLinux(github))).toEqual(new Set(["test-linux: ubuntu-26.04"]))
  })

  const runsOnLines = (file: string) =>
    readFileSync(new URL(file, workflowsDir), "utf8")
      .split("\n")
      .filter((line) => /^\s*runs-on:/.test(line))

  test("#then no workflow asks for a paid third-party runner", () => {
    const offenders = readdirSync(workflowsDir)
      .filter((file) => /\.ya?ml$/.test(file))
      .filter((file) =>
        runsOnLines(file).some((line) => /blacksmith|ubicloud|depot-|namespace-profile|warp-|runs-on=/.test(line)),
      )
    expect(offenders).toEqual([])
  })

  test.each(["publish.yml", "publish-platform.yml"])(
    "#then %s never runs for a pull request, so fork code cannot reach InstaBox",
    (file) => {
      expect(pullRequestWorkflows()).not.toContain(file)
    },
  )
})

describe("#given production Cloudflare Workers and R2 deploys", () => {
  // Require a literal Linux label. A conditional with a hosted fallback still competes with ordinary CI.
  const deployJobs = [
    ["web-deploy.yml", "deploy"],
    ["get-worker-deploy.yml", "deploy"],
    ["cutover-target-deploy.yml", "deploy"],
    ["installer-mirror.yml", "mirror"],
    ["installer-mirror.yml", "channel-maintenance"],
    ["npm-dist-tag-rollback.yml", "installer-channel"],
  ]
  const onDedicatedLinux = (definition: Record<string, unknown>) => {
    const label = definition["runs-on"]
    return typeof label === "string" && /^instabox-(small|medium|large)$/.test(label)
  }

  test.each(deployJobs)("#then %s / %s runs only on dedicated Linux", (file, name) => {
    const definition = job(file, name)
    expect(onDedicatedLinux(definition)).toBe(true)
    for (const label of [
      "ubuntu-24.04",
      "ubuntu-latest",
      `\${{ inputs.manual && 'instabox-large' || 'ubuntu-26.04' }}`,
    ]) {
      expect(onDedicatedLinux({ ...definition, "runs-on": label })).toBe(false)
    }
  })

  test.each([
    ["web-deploy.yml", "CLOUDFLARE_API_TOKEN", 1],
    ["get-worker-deploy.yml", "CLOUDFLARE_API_TOKEN", 1],
    ["cutover-target-deploy.yml", "CF_DEST_API_TOKEN", 2],
  ] as const)("#then %s passes its token only through deploy step environments", (file, secret, count) => {
    const parsed = workflow(file)
    const steps = isRecord(parsed.jobs) && isRecord(parsed.jobs.deploy) && parsed.jobs.deploy.steps
    if (!Array.isArray(steps)) throw new Error(`${file} must have deploy steps`)
    const deploys = steps
      .filter(isRecord)
      .filter((step) => /\bbunx (wrangler|opennextjs-cloudflare) deploy\b/.test(String(step.run)))
    expect(deploys).toHaveLength(count)
    for (const step of deploys) {
      expect(step.run).toMatch(/^set \+x\n/)
      expect(step.run).not.toMatch(/\bset\s+-(?:\w*x\w*|o\s+xtrace)\b/)
      if (!isRecord(step.env)) throw new Error(`${file} must set a deploy environment`)
      expect(step.env.CLOUDFLARE_API_TOKEN).toBe("${{ secrets." + secret + " }}")
      delete step.env.CLOUDFLARE_API_TOKEN
    }
    // After accounting for the deploy environments, no other field (including shell commands) can use the token.
    expect(JSON.stringify(parsed)).not.toMatch(/CLOUDFLARE_API_TOKEN|CF_DEST_API_TOKEN/)
  })
})

// #16569: a release's own CI run (pin-ci dispatches ci.yml on release-ci/<sha>-<run>-<attempt>) runs on InstaBox, so PR
// CI in the hosted pool cannot starve it; every other event, a fork pull request above all, stays GitHub-hosted. Security
// and release contract.
describe("#given ci.yml's runner routing for a release's own CI run", () => {
  const releaseDispatch = {
    event_name: "workflow_dispatch",
    ref: "refs/heads/release-ci/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-1-1",
    repository: "code-yeongyu/oh-my-openagent",
  }
  const dedicated = (github: Record<string, unknown>) =>
    scheduledRunners("ci.yml", github, "true").filter((runner) => /instabox|self-hosted/.test(runner))

  test("#then the release run's Linux and macOS jobs leave the hosted pool and Windows stays hosted", () => {
    const runners = scheduledRunners("ci.yml", releaseDispatch, "true")
    expect(runners).toContain("test-linux: instabox-large")
    expect(runners.filter((runner) => runner.startsWith("macos-combined-"))).toEqual([
      "macos-combined-1: instabox-macos",
      "macos-combined-2: instabox-macos",
      "macos-combined-3: instabox-macos",
    ])
    expect(runners).toContain("ci-mode: instabox-small")
    expect(
      runners
        .filter((runner) => /windows/.test(runner) && !runner.includes("-status"))
        .every((runner) => runner.endsWith(": windows-latest") || runner.endsWith(": windows-11-arm")),
    ).toBe(true)
  })

  test.each([
    ["a pull request from a branch of this repository", pullRequest()],
    ["a fork pull request", pullRequest([], "someone/oh-my-openagent")],
    [
      "a fork pull request whose branch is named release-ci/x",
      { ...pullRequest([], "someone/oh-my-openagent"), ref: "refs/heads/release-ci/x" },
    ],
    ["a dev push", push],
    ["a master push", { ...push, ref: "refs/heads/master" }],
    ["a dispatch on dev", { ...push, event_name: "workflow_dispatch" }],
  ])("#then %s schedules no InstaBox runner", (_name, github) => {
    expect(dedicated(github)).toEqual([])
  })
})
