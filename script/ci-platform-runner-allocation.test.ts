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
function ciModeRunner(
  file: string,
  github: Record<string, unknown>,
  output: string,
  inputs: unknown = {},
  steps: unknown = {},
): unknown {
  const ciMode = jobs(file)["ci-mode"]
  const outputs = isRecord(ciMode) ? ciMode["outputs"] : undefined
  const expression = isRecord(outputs) ? outputs[output] : undefined
  return expression === undefined ? undefined : evaluate(expression, { github, inputs, steps })
}

function scheduledRunners(
  file: string,
  github: Record<string, unknown>,
  fullMatrix: string,
  inputs: unknown = {},
  steps: unknown = {},
): string[] {
  const needs = new Proxy(
    {
      "ci-mode": {
        outputs: {
          full_matrix: fullMatrix,
          run_heavy: "true",
          // Where the Linux test jobs run when they run: a pull request, release CI, and on dev the newest commit's
          // platform run (a light dev push runs none, #16412, covered by ci-light-dev-push.test.ts).
          run_tests: "true",
          linux_runner: ciModeRunner(file, github, "linux_runner", inputs, steps),
          macos_runner: ciModeRunner(file, github, "macos_runner", inputs, steps),
          light_runner: ciModeRunner(file, github, "light_runner", inputs, steps),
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
    if (definition["if"] !== undefined && !evaluate(definition["if"], { github, needs, inputs })) continue
    for (const matrix of matrixLegs(definition, { github, needs, inputs })) {
      const label = isExpression(runsOn) ? evaluate(runsOn, { github, needs, matrix, inputs }) : runsOn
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

// This repository is public: its Actions jobs run on GitHub-hosted runners. A pull request runs the Linux legs, a push
// runs every OS (#16077). Only the publish workflows may use InstaBox, for a rare release run stuck in the hosted queue
// (#15898). Security and cost contract.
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

  // Free GitHub-hosted runners only: no self-hosted or InstaBox runner outside the publish workflows, and no paid
  // third-party runner anywhere.
  const PUBLISH_WORKFLOWS = new Set(["publish.yml", "publish-platform.yml"])
  const runsOnLines = (file: string) =>
    readFileSync(new URL(file, workflowsDir), "utf8")
      .split("\n")
      .filter((line) => /^\s*runs-on:/.test(line))

  // #16569: ci.yml may name InstaBox only for a release's own CI run (a dispatch on a release-ci/ ref), checked below.
  test("#then only the publish workflows and ci.yml's release routing may ask for a self-hosted or InstaBox runner", () => {
    const offenders = readdirSync(workflowsDir)
      .filter((file) => /\.ya?ml$/.test(file) && !PUBLISH_WORKFLOWS.has(file) && file !== "ci.yml")
      .filter((file) => runsOnLines(file).some((line) => /self-hosted|instabox/.test(line)))
    expect(offenders).toEqual([])
  })

  test("#then no workflow asks for a paid third-party runner", () => {
    const offenders = readdirSync(workflowsDir)
      .filter((file) => /\.ya?ml$/.test(file))
      .filter((file) =>
        runsOnLines(file).some((line) => /blacksmith|ubicloud|depot-|namespace-profile|warp-|runs-on=/.test(line)),
      )
    expect(offenders).toEqual([])
  })

  test.each([...PUBLISH_WORKFLOWS])(
    "#then %s never runs for a pull request, so fork code cannot reach InstaBox",
    (file) => {
      expect(pullRequestWorkflows()).not.toContain(file)
    },
  )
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

// #16412: dev's full verdict is the newest dev commit's ci-platform.yml run (ci.yml called with platform_run). Its macOS
// legs run on InstaBox's fresh-VM-per-job instabox-macos while ci-mode's limit check (script/ci-macos-runner.mjs) answers
// instabox-macos, and on hosted macOS once it answers macos-latest. Nothing a pull request starts can reach InstaBox.
// Release, security and cost contract.
describe("#given dev's platform run (ci-platform.yml calls ci.yml with platform_run)", () => {
  const platformPush = { ...push, ref: "refs/heads/dev" }
  const platformRun = { platform_run: true }
  const decided = (runner: string) => ({ pick_macos_runner: { outputs: { platform_macos_runner: runner } } })
  const macosLegs = (runner: string) =>
    scheduledRunners("ci.yml", platformPush, "true", platformRun, decided(runner)).filter(
      (entry) => /^(macos-combined-\d|native-binary-parity)/.test(entry) && !/windows/.test(entry),
    )

  test("#when the limit check answers instabox-macos #then every macOS leg runs there and none on hosted macOS", () => {
    expect(macosLegs("instabox-macos")).toEqual([
      "macos-combined-1: instabox-macos",
      "macos-combined-2: instabox-macos",
      "macos-combined-3: instabox-macos",
      "native-binary-parity: instabox-macos",
    ])
  })

  test("#when the limit check answers hosted macOS (a limit reached or the spend unreadable) #then every macOS leg is hosted", () => {
    expect(macosLegs("macos-latest")).toEqual([
      "macos-combined-1: macos-latest",
      "macos-combined-2: macos-latest",
      "macos-combined-3: macos-latest",
      "native-binary-parity: macos-15",
    ])
  })

  test("#then its Windows legs keep their hosted runners", () => {
    const all = scheduledRunners("ci.yml", platformPush, "true", platformRun, decided("instabox-macos"))
    expect(all).toContain("native-binary-parity: windows-latest")
    expect(
      all.filter((entry) => entry.startsWith("test-windows-")).every((entry) => entry.endsWith(": windows-latest")),
    ).toBe(true)
  })

  test.each([
    ["a pull request from a branch of this repository", pullRequest()],
    ["a fork pull request", pullRequest([], "someone/oh-my-openagent")],
    ["a push to master", { ...push, ref: "refs/heads/master" }],
    ["a dispatch on dev", { ...push, event_name: "workflow_dispatch" }],
  ])(
    "#when %s carries platform_run and a decided instabox-macos #then it still schedules no InstaBox runner",
    (_name, github) => {
      const runners = scheduledRunners("ci.yml", github, "true", platformRun, decided("instabox-macos"))
      expect(runners.filter((entry) => /instabox|self-hosted/.test(entry))).toEqual([])
    },
  )

  test("#then the limit check runs only in dev's platform run", () => {
    const step = (job("ci.yml", "ci-mode")["steps"] as Record<string, unknown>[]).find(
      (entry) => entry["id"] === "pick_macos_runner",
    )
    const runs = (github: Record<string, unknown>, inputs: unknown) =>
      Boolean(evaluate(step?.["if"], { github, inputs }))
    expect(runs(platformPush, platformRun)).toBe(true)
    expect(runs(platformPush, {})).toBe(false)
    expect(runs(pullRequest(), platformRun)).toBe(false)
  })

  // The dedicated macOS runner receives no signing material in this path: no secret, no keychain import, no
  // notarization, no identity codesign, in the job or in a repository script a step calls.
  test("#then no job it schedules on instabox-macos can reach a signing secret, keychain import or notarization", () => {
    const signing =
      /secrets\.|security\s+(import|create-keychain|unlock-keychain|set-key-partition-list)|notarytool|altool|codesign\s[^\n]*-s\s+(?!-)|APPLE_(ID|TEAM|CERT|DEVELOPER)|\.p12\b/
    const macJobs = macosLegs("instabox-macos").map((entry) => entry.split(":")[0] ?? "")
    expect(macJobs.length).toBeGreaterThan(0)
    for (const name of macJobs) {
      const text = JSON.stringify(job("ci.yml", name))
      expect({ name, signing: signing.exec(text)?.[0] ?? null }).toEqual({ name, signing: null })
      for (const script of new Set(
        [...text.matchAll(/(?:\.github\/scripts|script|packages)\/[\w./-]+\.(?:sh|mjs|ts)/g)].map((m) => m[0]),
      )) {
        const body = readFileSync(new URL(`../${script}`, import.meta.url), "utf8")
        expect({ name, script, signing: signing.exec(body)?.[0] ?? null }).toEqual({ name, script, signing: null })
      }
    }
  })
})

// Q's rule (2026-12-13): an outsider's pull request never runs on cloud we pay for. No job a pull_request or
// pull_request_target starts may select an InstaBox, E2B or self-hosted runner, or start a paid box from a step, under
// any value the workflow could compute for that event. Security and cost contract; the mutations below must fail it.
const PAID_RUNNER = /instabox|e2b|self-hosted|blacksmith/i
const PAID_BOX = /unibox|whole-run|\be2b\b|instabox\s+(run|create|ci)|INSTABOX_API_KEY|E2B_API_KEY/i

function paidOnPullRequest(file: string, parsed: Workflow): string[] {
  const found = parsed["jobs"]
  if (!isRecord(found)) return []
  const problems: string[] = []
  const contexts = [pullRequest(), pullRequest([], "someone/oh-my-openagent")].flatMap((github) => [
    { github, inputs: {} },
    { github, inputs: { platform_run: true } },
  ])
  for (const [name, definition] of Object.entries(found)) {
    if (!isRecord(definition)) continue
    if (PAID_BOX.test(JSON.stringify(definition["steps"] ?? ""))) problems.push(`${file}/${name} starts a paid box`)
    if (definition["uses"] !== undefined) continue
    for (const { github, inputs } of contexts) {
      const steps = { pick_macos_runner: { outputs: { platform_macos_runner: "instabox-macos" } } }
      // ci-mode's runner outputs, computed by the workflow's own expressions for this pull request.
      const ciMode = isRecord(found["ci-mode"]) ? found["ci-mode"] : {}
      const declared = isRecord(ciMode["outputs"]) ? ciMode["outputs"] : {}
      const outputs: Record<string, unknown> = { full_matrix: "true", run_heavy: "true", run_tests: "true" }
      for (const [key, expression] of Object.entries(declared)) {
        if (/runner/.test(key))
          outputs[key] = isExpression(expression) ? evaluate(expression, { github, inputs, steps }) : expression
      }
      const needs = new Proxy({}, { get: () => ({ result: "success", outputs }) })
      for (const matrix of matrixLegs(definition, { github, needs, inputs })) {
        const runsOn = definition["runs-on"]
        const label = isExpression(runsOn) ? evaluate(runsOn, { github, needs, matrix, inputs, steps }) : runsOn
        if (PAID_RUNNER.test(JSON.stringify(label ?? ""))) problems.push(`${file}/${name}: ${JSON.stringify(label)}`)
      }
    }
  }
  return problems
}

describe("#given every workflow a pull request can trigger (Q: no paid cloud for outsiders' PRs)", () => {
  test.each(pullRequestWorkflows())("#then %s selects no paid runner and starts no paid box", (file) => {
    expect(paidOnPullRequest(file, workflow(file))).toEqual([])
  })

  test.each([
    [
      "a job pinned to instabox-large",
      (jobsOf: Record<string, unknown>): void =>
        void (jobsOf["typecheck"] = { ...(jobsOf["typecheck"] as object), "runs-on": "instabox-large" }),
    ],
    [
      "a job pinned to an E2B label",
      (jobsOf: Record<string, unknown>): void =>
        void (jobsOf["build"] = { ...(jobsOf["build"] as object), "runs-on": "e2b-large" }),
    ],
    [
      "ci-mode answering InstaBox for every event",
      (jobsOf: Record<string, unknown>): void => {
        const ciMode = jobsOf["ci-mode"]
        if (isRecord(ciMode) && isRecord(ciMode["outputs"])) ciMode["outputs"]["macos_runner"] = "instabox-macos"
      },
    ],
    [
      "a step that starts a whole run",
      (jobsOf: Record<string, unknown>): void =>
        void (jobsOf["build"] = { ...(jobsOf["build"] as object), steps: [{ run: "bun whole-run.ts --repo x" }] }),
    ],
  ] as const)("#when ci.yml gets %s #then the audit fails", (_name, mutate) => {
    const parsed = structuredClone(workflow("ci.yml"))
    const jobsOf = parsed["jobs"]
    if (!isRecord(jobsOf)) throw new Error("ci.yml must define jobs")
    mutate(jobsOf)
    expect(paidOnPullRequest("ci.yml", parsed).length).toBeGreaterThan(0)
  })
})
