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
const NOT_WINDOWS_MATRIX = "needs.ci-mode.outputs.windows_matrix != 'true'"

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
  if (expression === undefined) return undefined
  // The trust step's own `if` decides, per event, whether the run may use dedicated macOS runners (#16737).
  const decided = isRecord(steps) ? steps : {}
  const trust = decided["trust"] ?? { outputs: { dedicated: trustStepRuns(file, github, inputs) ? "true" : "" } }
  return evaluate(expression, { github, inputs, steps: { ...decided, trust } })
}

function trustStepRuns(file: string, github: Record<string, unknown>, inputs: unknown): boolean {
  const ciMode = jobs(file)["ci-mode"]
  const steps = isRecord(ciMode) && Array.isArray(ciMode["steps"]) ? ciMode["steps"] : []
  const step = steps.find((entry: unknown) => isRecord(entry) && entry["id"] === "trust")
  return isRecord(step) && Boolean(evaluate(step["if"], { github, inputs }))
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
          // A full-matrix run sets both OS flags; a pull request's per-OS split has its own tests (ci-platform-rules).
          macos_matrix: fullMatrix,
          windows_matrix: fullMatrix,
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
// Opened by an account outside the InstaBox trust list unless `author` says otherwise (#16737).
const pullRequest = (labels: readonly string[] = [], headRepository = REPOSITORY, author = "outside-contributor") => ({
  event_name: "pull_request",
  ref: "refs/pull/1/merge",
  head_ref: "feature/change",
  repository: REPOSITORY,
  event: {
    pull_request: {
      number: 1,
      labels: labels.map((name) => ({ name })),
      head: { repo: { full_name: headRepository } },
      user: { login: author },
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
    "#then %s allocates a Windows runner only for a run that needs the Windows legs (#16737)",
    (name) => {
      const runsOn = String(job("ci.yml", name)["runs-on"])
      expect(runsOn).toContain(NOT_WINDOWS_MATRIX)
      const resolve = (os: string, windowsMatrix: string) =>
        evaluate(runsOn, {
          github: push,
          matrix: { os },
          // The hosted Linux runner (a fork PR or a merge group); the InstaBox routing has its own tests below.
          needs: { "ci-mode": { outputs: { windows_matrix: windowsMatrix, linux_runner: '"ubuntu-26.04"' } } },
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
  test.each([
    ["native-binary-parity", "full_matrix"],
    ["test-windows-1", "windows_matrix"],
    ["test-windows-2", "windows_matrix"],
    ["senpi-tests-windows", "windows_matrix"],
  ])("#then %s is skipped outside heavy validation and its %s flag (#16737)", (name, flag) => {
    const condition = String(job("ci.yml", name)["if"])
    expect(condition).toBe(`needs.ci-mode.outputs.run_heavy == 'true' && needs.ci-mode.outputs.${flag} == 'true'`)
  })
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
  const repositoryGuard = `github.repository == '${REPOSITORY}'`
  const worker = {
    environment: "omo-production",
    guard: repositoryGuard,
    command: /^\s*bunx (wrangler|opennextjs-cloudflare) deploy\b/m,
    credentials: { CLOUDFLARE_API_TOKEN: `\${{ secrets.CLOUDFLARE_API_TOKEN }}` },
    count: 1,
  }
  const channel = {
    environment: "omo-releases-sl",
    guard: "needs.retag.outputs.installer_channels != '' && needs.retag.outputs.installer_channels != '[]'",
    command: /^bun script\/installer\/channel-maintenance\.ts\b/m,
    credentials: {
      R2_ACCESS_KEY_ID: `\${{ secrets.R2_RELEASES_ACCESS_KEY_ID }}`,
      R2_SECRET_ACCESS_KEY: `\${{ secrets.R2_RELEASES_SECRET_ACCESS_KEY }}`,
    },
    count: 1,
  }
  const deployJobs = [
    ["web-deploy.yml", "deploy", { ...worker, guard: `${repositoryGuard} && github.ref != 'refs/heads/master'` }],
    ["get-worker-deploy.yml", "deploy", worker],
    [
      "cutover-target-deploy.yml",
      "deploy",
      {
        ...worker,
        environment: "cutover-target",
        credentials: { CLOUDFLARE_API_TOKEN: `\${{ secrets.CF_DEST_API_TOKEN }}` },
        count: 2,
      },
    ],
    [
      "installer-mirror.yml",
      "mirror",
      {
        ...channel,
        guard: `${repositoryGuard} && inputs.op != 'head' && inputs.op != 'recreate'`,
        command: /^bun script\/installer\/mirror-release-to-r2\.ts\b/m,
        credentials: { ...channel.credentials, GH_TOKEN: `\${{ github.token }}` },
      },
    ],
    [
      "installer-mirror.yml",
      "channel-maintenance",
      {
        ...channel,
        guard: `${repositoryGuard} && github.event_name == 'workflow_dispatch' && (inputs.op == 'head' || inputs.op == 'recreate')`,
      },
    ],
    ["npm-dist-tag-rollback.yml", "installer-channel", channel],
  ] as const

  // Require a literal Linux label. A conditional with a hosted fallback still competes with ordinary CI.
  const onDedicatedLinux = (definition: Record<string, unknown>) => {
    const label = definition["runs-on"]
    return typeof label === "string" && /^instabox-(small|medium|large)$/.test(label)
  }

  for (const [file, name, policy] of deployJobs) {
    const { jobs, ...globals } = workflow(file)
    if (!isRecord(jobs)) throw new Error(`${file} must define jobs`)
    const definition = jobs[name]
    if (!isRecord(definition) || !Array.isArray(definition.steps) || !definition.steps.every(isRecord))
      throw new Error(`${file} must define ${name} with steps`)
    const steps: Record<string, unknown>[] = definition.steps
    const id = `${file} / ${name}`

    test(`#then ${id} runs only on dedicated Linux`, () => {
      expect(onDedicatedLinux(definition)).toBe(true)
      for (const label of [
        "ubuntu-24.04",
        "ubuntu-latest",
        `\${{ inputs.manual && 'instabox-large' || 'ubuntu-26.04' }}`,
      ]) {
        expect(onDedicatedLinux({ ...definition, "runs-on": label })).toBe(false)
      }
    })

    test(`#then ${id} keeps its environment and repository guard`, () => {
      const retag = jobs.retag
      const guarded = (job: Workflow, parent = retag) => {
        const environment = isRecord(job.environment) ? job.environment.name : job.environment
        if (environment !== policy.environment || job.if !== policy.guard) return false
        // A skipped retag skips installer-channel through the implicit success() check.
        return (
          name !== "installer-channel" || (job.needs === "retag" && isRecord(parent) && parent.if === repositoryGuard)
        )
      }
      expect(guarded(definition)).toBe(true)
      expect(guarded({ ...definition, environment: undefined })).toBe(false)
      expect(guarded({ ...definition, environment: { name: "other" } })).toBe(false)
      expect(guarded({ ...definition, if: undefined })).toBe(false)
      expect(guarded({ ...definition, if: `${policy.guard} || true` })).toBe(false)
      if (name === "installer-channel" && isRecord(retag)) {
        expect(guarded({ ...definition, needs: undefined })).toBe(false)
        expect(guarded(definition, { ...retag, if: undefined })).toBe(false)
      }
    })

    test(`#then ${id} keeps dispatch inputs and event data out of every run script`, () => {
      const interpolatesInput = (scripts: Record<string, unknown>[]) =>
        scripts.some(({ run }) =>
          String(run)
            .match(/\$\{\{(?:'[^']*'|[^'}]|\}(?!\}))*\}\}/g)
            ?.some((expr) => /\binputs\b|\bgithub\s*(?:\.\s*event\b|\[\s*'event'\s*\])/i.test(expr)),
        )
      expect(interpolatesInput(steps)).toBe(false)
      for (const run of [`echo \${{ inputs.tag }}`, `echo \${{ format('{0}',\n github.event.sender.login) }}`]) {
        expect(interpolatesInput([...steps, { run }])).toBe(true)
      }
    })

    test(`#then ${id} passes its tokens only through deploy step environments`, () => {
      const credentials = Object.entries(policy.credentials)
      const deployKey =
        /\b(?:CLOUDFLARE_API_TOKEN|CF_DEST_API_TOKEN|R2_(?:RELEASES_)?(?:ACCESS_KEY_ID|SECRET_ACCESS_KEY))\b/i
      // Other deploy jobs have their own cases. Hosted jobs like retag may have npm credentials, but never deploy keys.
      for (const [other, sibling] of Object.entries(jobs)) {
        if (!deployJobs.some(([path, job]) => path === file && job === other))
          expect(JSON.stringify(sibling)).not.toMatch(deployKey)
      }
      const consumes = (step: Workflow) => policy.command.test(String(step.run))
      const scoped = (job: Workflow, workflowFields = globals) => {
        const copy = structuredClone(job)
        if (!Array.isArray(copy.steps)) return false
        const consumers = copy.steps.filter(isRecord).filter(consumes)
        if (consumers.length !== policy.count) return false
        for (const step of consumers) {
          const run = String(step.run)
          if (!isRecord(step.env) || /\bset\s+-(?:\w*x\w*|o\s+xtrace)\b/.test(run)) return false
          if (name === "deploy" && !run.startsWith("set +x\n")) return false
          const env = { ...step.env }
          for (const [key, value] of credentials) {
            if (env[key] !== value) return false
            delete env[key]
          }
          step.env = env
        }
        // After stripping only approved bindings, no other field (including shell argv) may reference a credential.
        const rest = JSON.stringify([workflowFields, copy]).replace(/\\[rnt]/g, " ")
        const credential = /\bGH_TOKEN\b|\bsecrets\s*[.[]|\bgithub\s*(?:\.\s*token\b|\[\s*'token'\s*\])/i
        return !deployKey.test(rest) && !credential.test(rest)
      }
      const withStep = (step: Workflow) => ({ ...definition, steps: [...steps, step] })
      const changeConsumer = (change: (step: Workflow) => Workflow) => ({
        ...definition,
        steps: steps.map((step) => (consumes(step) ? change(step) : step)),
      })
      expect(scoped(definition)).toBe(true)
      for (const [key, value] of credentials) {
        const env = { [key]: value }
        expect(scoped(definition, { ...globals, env })).toBe(false)
        expect(scoped({ ...definition, env })).toBe(false)
        expect(scoped(withStep({ run: "true", env }))).toBe(false)
        expect(scoped(withStep({ with: { token: value } }))).toBe(false)
        const wrong = { ...policy.credentials, [key]: "wrong" }
        expect(scoped(changeConsumer((step) => ({ ...step, env: wrong })))).toBe(false)
        expect(scoped(changeConsumer((step) => ({ ...step, run: `${step.run}\necho "$${key}"` })))).toBe(false)
      }
      expect(scoped(changeConsumer((step) => ({ ...step, run: `${step.run}\nset -x` })))).toBe(false)
    })
  }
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

  // The trust rule (#16737): dev's platform run, or a pull request whose head branch lives in this repository AND whose
  // author is an account our lanes push as. Security contract: a fork or an outsider's pull request never qualifies.
  test.each([
    ["dev's platform run", platformPush, platformRun, true],
    ["a plain dev push", platformPush, {}, false],
    ["a same-repository pull request by code-yeongyu", pullRequest([], REPOSITORY, "code-yeongyu"), {}, true],
    ["a same-repository pull request by sisyphus-dev-ai", pullRequest([], REPOSITORY, "sisyphus-dev-ai"), {}, true],
    ["a same-repository pull request by anyone else", pullRequest(), {}, false],
    ["a fork pull request by a trusted login", pullRequest([], "someone/oh-my-openagent", "code-yeongyu"), {}, false],
    [
      "a release's own CI run (routed to InstaBox by its own rule)",
      { ...push, event_name: "workflow_dispatch", ref: "refs/heads/release-ci/x" },
      {},
      false,
    ],
  ] as const)("#then the trust step for %s runs: %p", (_name, github, inputs, runs) => {
    expect(trustStepRuns("ci.yml", github, inputs)).toBe(runs)
    const step = (job("ci.yml", "ci-mode")["steps"] as Record<string, unknown>[]).find(
      (entry) => entry["id"] === "pick_macos_runner",
    )
    expect(evaluate(step?.["if"], { github, steps: { trust: { outputs: { dedicated: runs ? "true" : "" } } } })).toBe(
      runs,
    )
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

describe("#given a trusted pull request (#16737: same repository, author on the trust list)", () => {
  const trusted = pullRequest([], REPOSITORY, "code-yeongyu")
  const decided = (runner: string) => ({ pick_macos_runner: { outputs: { platform_macos_runner: runner } } })
  const macosLegs = (runner: string) =>
    scheduledRunners("ci.yml", trusted, "true", {}, decided(runner)).filter(
      (entry) => /^(macos-combined-\d|native-binary-parity)/.test(entry) && !/windows/.test(entry),
    )

  test("#when the limit check answers instabox-macos #then every macOS leg runs there", () => {
    expect(macosLegs("instabox-macos")).toEqual([
      "macos-combined-1: instabox-macos",
      "macos-combined-2: instabox-macos",
      "macos-combined-3: instabox-macos",
      "native-binary-parity: instabox-macos",
    ])
  })

  test("#when the limit check answers hosted macOS #then every macOS leg is hosted", () => {
    expect(macosLegs("macos-latest").every((entry) => /: macos-(latest|15)$/.test(entry))).toBe(true)
  })

  test("#then a pull request reads dev's ledger and never writes it", () => {
    const steps = job("ci.yml", "ci-mode")["steps"] as Record<string, unknown>[]
    const pick = steps.find((entry) => entry["id"] === "pick_macos_runner")
    const env = pick?.["env"] as Record<string, unknown>
    expect(evaluate(env["MACOS_LEDGER_MODE"], { github: trusted })).toBe("read")
    expect(evaluate(env["MACOS_LEDGER_MODE"], { github: { ...push, ref: "refs/heads/dev" } })).toBe("write")
    const save = steps.find((entry) => String(entry["name"]).startsWith("Save the InstaBox macOS job ledger"))
    expect(Boolean(evaluate(save?.["if"], { github: trusted, inputs: {} }))).toBe(false)
  })
})

// Q's rule (2026-12-13), with Won's decision (2026-12-14, #16737): an outsider's pull request never runs on cloud we
// pay for. No job a fork pull request, or a same-repository pull request by an account outside the trust list, starts
// may select an InstaBox, E2B or self-hosted runner, or start a paid box from a step, under any value the workflow
// could compute for that event. Security and cost contract; the mutations below must fail it.
const PAID_RUNNER = /instabox|e2b|self-hosted|blacksmith/i
const PAID_BOX = /unibox|whole-run|\be2b\b|instabox\s+(run|create|ci)|INSTABOX_API_KEY|E2B_API_KEY/i

function paidOnPullRequest(file: string, parsed: Workflow): string[] {
  const found = parsed["jobs"]
  if (!isRecord(found)) return []
  const problems: string[] = []
  const contexts = [
    pullRequest(),
    pullRequest([], "someone/oh-my-openagent"),
    pullRequest([], "someone/oh-my-openagent", "code-yeongyu"),
  ].flatMap((github) => [
    { github, inputs: {} },
    { github, inputs: { platform_run: true } },
  ])
  for (const [name, definition] of Object.entries(found)) {
    if (!isRecord(definition)) continue
    if (PAID_BOX.test(JSON.stringify(definition["steps"] ?? ""))) problems.push(`${file}/${name} starts a paid box`)
    if (definition["uses"] !== undefined) continue
    for (const { github, inputs } of contexts) {
      const ciModeSteps =
        isRecord(found["ci-mode"]) && Array.isArray(found["ci-mode"]["steps"]) ? found["ci-mode"]["steps"] : []
      const trustStep = ciModeSteps.find((entry: unknown) => isRecord(entry) && entry["id"] === "trust")
      const trusted = isRecord(trustStep) && Boolean(evaluate(trustStep["if"], { github, inputs }))
      const steps = {
        pick_macos_runner: { outputs: { platform_macos_runner: "instabox-macos" } },
        trust: { outputs: { dedicated: trusted ? "true" : "" } },
      }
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
      "a trust step that trusts every pull request",
      (jobsOf: Record<string, unknown>): void => {
        const ciMode = jobsOf["ci-mode"]
        if (!isRecord(ciMode) || !Array.isArray(ciMode["steps"])) return
        for (const step of ciMode["steps"]) if (isRecord(step) && step["id"] === "trust") step["if"] = "true"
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

// #16672: the start watcher of dev's platform run expects exactly the legs this run sends to instabox-macos, and the
// script it runs is the release lane's file byte for byte (shared design; #16657 owns it, this PR carries a copy until
// #16657 is on dev).
describe("#given the start watcher of dev's platform run", () => {
  test("#then its --expect equals the number of instabox-macos legs the run schedules", () => {
    const platformPush = { ...push, ref: "refs/heads/dev" }
    const steps = { pick_macos_runner: { outputs: { platform_macos_runner: "instabox-macos" } } }
    const legs = scheduledRunners("ci.yml", platformPush, "true", { platform_run: true }, steps).filter((entry) =>
      entry.endsWith(": instabox-macos"),
    )
    const watch = (job("ci.yml", "macos-start-watchdog")["steps"] as Record<string, unknown>[]).find((step) =>
      String(step["run"] ?? "").includes("instabox-start-watch.mjs"),
    )
    expect(Number(/--expect=(\d+)/.exec(String(watch?.["run"]))?.[1])).toBe(legs.length)
  })

  // fail mode cancels and exits 1 inside the script, so the expired output and this job's own cancel step would not run.
  test("#then it watches in fallback mode", () => {
    const watch = (job("ci.yml", "macos-start-watchdog")["steps"] as Record<string, unknown>[]).find((step) =>
      String(step["run"] ?? "").includes("instabox-start-watch.mjs"),
    )
    expect(/--on-expire=(\w+)/.exec(String(watch?.["run"]))?.[1]).toBe("fallback")
  })

  // It holds actions: write and can cancel its own run: a pull request's run and a release's own CI run (which has its
  // own watcher in publish-platform.yml, #16657) must never start it, even when ci-mode answered instabox-macos.
  test.each([
    ["dev's platform run", { ...push, ref: "refs/heads/dev" }, { platform_run: true }, true],
    // ci-mode answers instabox-macos on a pull request only for a trusted one, whose run the watcher then guards.
    ["a trusted pull request", pullRequest([], REPOSITORY, "code-yeongyu"), {}, true],
    [
      "a release's own CI run (release-ci dispatch)",
      {
        ...push,
        event_name: "workflow_dispatch",
        ref: "refs/heads/release-ci/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-1-1",
      },
      {},
      false,
    ],
    ["a plain dev push", { ...push, ref: "refs/heads/dev" }, {}, false],
  ] as const)("#then the watchdog for %s runs: %p", (_name, github, inputs, runs) => {
    const needs = {
      "ci-mode": { result: "success", outputs: { macos_runner: "instabox-macos", macos_matrix: "true" } },
    }
    expect(Boolean(evaluate(job("ci.yml", "macos-start-watchdog")["if"], { github, needs, inputs }))).toBe(runs)
  })

  test("#then the shared start-watch script is the release lane's file byte for byte", () => {
    const bytes = readFileSync(new URL("../.github/scripts/instabox-start-watch.mjs", import.meta.url))
    expect(new Bun.CryptoHasher("sha256").update(bytes).digest("hex")).toBe(
      "6e90c90ae43dec85ae706b5edd5cad5636ca0ef1067822948d7b85356d427e5d",
    )
  })
})
