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

const parsedWorkflows = new Map<string, Workflow>()
function workflow(file: string): Workflow {
  const cached = parsedWorkflows.get(file)
  if (cached) return cached
  const parsed: unknown = load(readFileSync(new URL(file, workflowsDir), "utf8"))
  if (!isRecord(parsed)) throw new Error(`${file} must parse as an object`)
  parsedWorkflows.set(file, parsed)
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
          // A full-matrix run sets both OS flags; a pull request's per-OS split has its own tests (ci-platform-rules).
          macos_matrix: fullMatrix,
          windows_matrix: fullMatrix,
          run_heavy: "true",
          // Where the Linux test jobs run when they run: a pull request, release CI, and on dev the newest commit's
          // platform run (a light dev push runs none, #16412, covered by ci-light-dev-push.test.ts).
          run_tests: "true",
          linux_runner: ciModeRunner(file, github, "linux_runner"),
          macos_runner: ciModeRunner(file, github, "macos_runner"),
          macos_15_runner: ciModeRunner(file, github, "macos_15_runner"),
          windows_runner: ciModeRunner(file, github, "windows_runner"),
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

// InstaBox's Linux sizes are Linux too (#16412); instabox-macos is not.
const nonLinux = (runners: string[]) =>
  runners.filter((runner) => !/: (?:ubuntu-|instabox-(?:small|medium|large)$)/.test(runner))

function workflowsFor(matches: (trigger: string) => boolean): string[] {
  return readdirSync(workflowsDir)
    .filter((file) => /\.ya?ml$/.test(file))
    .filter((file) => {
      const parsed = workflow(file)
      const triggers = parsed["on"] ?? parsed["true"]
      const events = isRecord(triggers) ? Object.keys(triggers) : [triggers].flat().map(String)
      return events.some(matches)
    })
}

const pullRequestWorkflows = () =>
  workflowsFor((trigger) => trigger === "pull_request" || trigger === "pull_request_target")

// Reusable workflows inherit the caller's event. A new intermediate workflow must not
// give a PR or issue event a route to a release runner (#18204).
function publicEventWorkflows() {
  const reachable = new Set(workflowsFor((trigger) => /^(?:pull_request|issue)/.test(trigger)))
  for (const file of reachable) {
    for (const job of Object.values(jobs(file))) {
      if (!isRecord(job) || typeof job["uses"] !== "string") continue
      const called = /^(?:\.|code-yeongyu\/oh-my-openagent)\/\.github\/workflows\/([^@]+)(?:@.*)?$/i.exec(
        job["uses"],
      )?.[1]
      if (called) reachable.add(called)
    }
  }
  return reachable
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
  ])("#then a Linux-only pull request with %s schedules only hosted Ubuntu", (_name, labels) => {
    const scheduled = pullRequestWorkflows().flatMap((file) =>
      scheduledRunners(file, pullRequest(labels), "false")
        .filter((runner) => !/: ubuntu-/.test(runner))
        .map((runner) => `${file} ${runner}`),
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
    if (name === "native-binary-parity") {
      expect(condition).toContain("always()")
      expect(condition).toContain("!cancelled()")
      expect(condition).toContain("needs.ci-mode.outputs.run_heavy == 'true'")
      expect(condition).toContain("needs.ci-mode.outputs.full_matrix == 'true'")
      expect(condition).toContain("needs.macos-combined-3.result != 'cancelled'")
    } else {
      expect(condition).toBe(`needs.ci-mode.outputs.run_heavy == 'true' && needs.ci-mode.outputs.${flag} == 'true'`)
    }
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

// Routine Linux checks always use pinned hosted Ubuntu; the release dispatch is tested separately.
describe("#given the heavy Linux jobs routed by ci-mode's linux_runner", () => {
  const testLinux = (github: Record<string, unknown>) =>
    scheduledRunners("ci.yml", github, "false").filter((runner) => runner.startsWith("test-linux:"))

  test.each([
    ["a pull request from a branch of this repository", pullRequest()],
    ["a dev push", push],
    ["a master push", { ...push, ref: "refs/heads/master" }],
    ["a dispatch on dev", { ...push, event_name: "workflow_dispatch" }],
  ])("#then %s runs them on GitHub-hosted Ubuntu", (_name, github) => {
    expect(new Set(testLinux(github))).toEqual(new Set(["test-linux: ubuntu-26.04"]))
  })

  test.each([
    ["a fork pull request", pullRequest([], "someone/oh-my-openagent")],
    ["a fork's own push", { ...push, repository: "someone/oh-my-openagent" }],
    ["a fork's own dispatch", { ...push, event_name: "workflow_dispatch", repository: "someone/oh-my-openagent" }],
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

  const publicPaths = publicEventWorkflows()
  test.each(["publish.yml", "publish-platform.yml", "release-pool.yml", "release-probe.yml"])(
    "#then %s never runs for a pull request, so fork code cannot reach InstaBox",
    (file) => {
      expect(pullRequestWorkflows()).not.toContain(file)
      expect(publicPaths.has(file)).toBe(false)
    },
  )
})

describe("#given production Cloudflare Workers and R2 deploys", () => {
  const repositoryGuard = `github.repository == '${REPOSITORY}'`
  // #16412: a Worker is built on hosted Ubuntu without the key; only the deploy, from the build's archive by sha256, holds it,
  // on a hosted job. `inputs.dry_run` proves that path without the token and must keep the keyed job from running.
  const worker = {
    environment: "omo-production",
    guard: `${repositoryGuard} && inputs.dry_run != true`,
    command: /^\s*bash \.github\/scripts\/cloudflare-worker-bundle\.sh deploy\b/m,
    credentials: { CLOUDFLARE_API_TOKEN: `\${{ secrets.CLOUDFLARE_API_TOKEN }}` },
    count: 1,
    hosted: true,
  }
  // The R2 release-bucket key is a deploy credential: those jobs run on a literal hosted Ubuntu label (#16569).
  const channel = {
    hosted: true,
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
    [
      "web-deploy.yml",
      "deploy",
      { ...worker, guard: `${repositoryGuard} && github.ref != 'refs/heads/master' && inputs.dry_run != true` },
    ],
    ["get-worker-deploy.yml", "deploy", worker],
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
  // A keyed Worker deploy runs on a pinned hosted image and installs nothing from the repository.
  const onMinimalHosted = (definition: Record<string, unknown>) => {
    const label = definition["runs-on"]
    const steps = Array.isArray(definition.steps) ? definition.steps.filter(isRecord) : []
    return (
      typeof label === "string" &&
      /^ubuntu-\d+\.\d+$/.test(label) &&
      steps.every(({ run }) => !/\b(?:bun|npm|pnpm|yarn)\s+(?:install|ci|i|run)\b/.test(String(run ?? "")))
    )
  }

  // A reusable workflow must name the secrets it reads under on.workflow_call.secrets for its caller to pass them
  // (#16794). Such a declaration holds names and `required`/`description` only, no value, so it is not a credential
  // reference; anything else in it (an expression, a default) still counts.
  const withoutSecretDeclarations = (globals: Record<string, unknown>) => {
    const on = globals.on
    if (!isRecord(on) || !isRecord(on.workflow_call) || !isRecord(on.workflow_call.secrets)) return globals
    const { secrets, ...call } = on.workflow_call
    const namesOnly = Object.values(secrets).every(
      (entry) =>
        isRecord(entry) &&
        Object.entries(entry).every(
          ([key, value]) =>
            (key === "required" && typeof value === "boolean") ||
            (key === "description" && typeof value === "string" && !value.includes("${{")),
        ),
    )
    return namesOnly ? { ...globals, on: { ...on, workflow_call: call } } : globals
  }

  for (const [file, name, policy] of deployJobs) {
    const { jobs, ...declared } = workflow(file)
    const globals = withoutSecretDeclarations(declared)
    if (!isRecord(jobs)) throw new Error(`${file} must define jobs`)
    const definition = jobs[name]
    if (!isRecord(definition) || !Array.isArray(definition.steps) || !definition.steps.every(isRecord))
      throw new Error(`${file} must define ${name} with steps`)
    const steps: Record<string, unknown>[] = definition.steps
    const id = `${file} / ${name}`

    test(`#then ${id} runs on a minimal pinned hosted image`, () => {
      expect(policy.hosted).toBe(true)
      expect(onMinimalHosted(definition)).toBe(true)
      expect(onDedicatedLinux(definition)).toBe(false)
      for (const label of [
        "instabox-small",
        "ubuntu-latest",
        `\${{ inputs.manual && 'instabox-large' || 'ubuntu-24.04' }}`,
      ])
        expect(onMinimalHosted({ ...definition, "runs-on": label })).toBe(false)
      expect(onMinimalHosted({ ...definition, steps: [...steps, { run: "bun install --frozen-lockfile" }] })).toBe(
        false,
      )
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
      const deployKey = /\b(?:CLOUDFLARE_API_TOKEN|R2_(?:RELEASES_)?(?:ACCESS_KEY_ID|SECRET_ACCESS_KEY))\b/i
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

  test("#given the release selected hosted Linux #then no Linux job can queue on InstaBox", () => {
    const fallback = { ...releaseDispatch, event: { inputs: { hosted_linux: "true" } } }
    const runners = scheduledRunners("ci.yml", fallback, "true")
    expect(runners).toContain("ci-mode: ubuntu-26.04")
    expect(runners).toContain("test-linux: ubuntu-26.04")
    expect(dedicated(fallback).filter((label) => !label.endsWith(": instabox-macos"))).toEqual([])
  })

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
    ["a fork pull request", pullRequest([], "someone/oh-my-openagent")],
    [
      "a fork pull request whose branch is named release-ci/x",
      { ...pullRequest([], "someone/oh-my-openagent"), ref: "refs/heads/release-ci/x" },
    ],
    ["a fork's own dispatch on release-ci/x", { ...releaseDispatch, repository: "someone/oh-my-openagent" }],
  ])("#then %s schedules no InstaBox runner", (_name, github) => {
    expect(dedicated(github)).toEqual([])
  })

  // Outside a release's own CI run the macOS legs stay hosted (dev's platform run and trusted pull requests: #16742).
  test.each([
    ["a pull request from a branch of this repository", pullRequest()],
    ["a dev push", push],
    ["a master push", { ...push, ref: "refs/heads/master" }],
    ["a dispatch on dev", { ...push, event_name: "workflow_dispatch" }],
  ])("#then %s uses no dedicated runner by default", (_name, github) => {
    const runners = dedicated(github)
    expect(runners).toEqual([])
  })
})

describe("single-platform PR parity rows", () => {
  test.each(["macos-15", "windows-latest"])("#given only %s #then the other row only reports on Linux", (selected) => {
    const parity = job("ci.yml", "native-binary-parity")
    const outputs = {
      macos_matrix: String(selected === "macos-15"),
      windows_matrix: String(selected === "windows-latest"),
      macos_selected: String(selected === "macos-15"),
      windows_selected: String(selected === "windows-latest"),
      macos_15_runner: "macos-15",
      windows_runner: "windows-latest",
      linux_runner: '"ubuntu-26.04"',
    }
    const needs = { "ci-mode": { outputs } }
    for (const matrix of matrixLegs(parity, { github: pullRequest(), needs })) {
      const label = evaluate(parity["runs-on"], { github: pullRequest(), needs, matrix })
      expect(label).toBe(matrix["os"] === selected ? selected : "ubuntu-26.04")
      const env = parity["env"]
      if (!isRecord(env)) throw new Error("missing parity scope")
      const scope = (full: boolean) => {
        const input = {
          ...outputs,
          macos_matrix: String(full && selected === "macos-15"),
          windows_matrix: String(full && selected === "windows-latest"),
        }
        return evaluate(env["FULL_SUITE"], { github: pullRequest(), needs: { "ci-mode": { outputs: input } }, matrix })
      }
      const steps = parity["steps"]
      if (!Array.isArray(steps)) throw new Error("missing parity steps")
      const build = steps.filter(isRecord).find((step) => step["name"] === "Build the desktop engine the binary embeds")
      for (const full of [true, false]) {
        const shouldBuild = full && matrix["os"] === selected
        expect(scope(full)).toBe(shouldBuild)
        const condition = String(build?.["if"]).replace("env.FULL_SUITE", "'" + String(scope(full)) + "'")
        expect(evaluate(condition, { github: pullRequest(), needs, matrix })).toBe(shouldBuild)
      }
    }
  })
})

describe("release package allocation", () => {
  test.each([
    ["publish.yml", "dry-pack", `\${{ github.sha }}`],
    ["publish.yml", "pack-main-early", `\${{ inputs.prepared_release_sha }}`],
    ["publish.yml", "pack-main", `\${{ inputs.prepared_release_sha }}`],
    ["publish-platform.yml", "pack-platform", `\${{ inputs.prepared_release_sha || github.sha }}`],
    ["publish.yml", "release-build", `\${{ inputs.prepared_release_sha }}`],
  ])("#given %s/%s #then a hosted checkout at the release revision prepares the handoff", (file, name, ref) => {
    const producer = job(file, name)
    expect(producer["runs-on"]).toBe("ubuntu-24.04")
    expect(producer.permissions).toEqual({ contents: "read" })
    const steps = producer.steps
    if (!Array.isArray(steps)) throw new Error("missing producer steps")
    expect(steps[0]).toMatchObject({ run: `test "\${{ runner.environment }}" = github-hosted` })
    expect(steps[1]).toMatchObject({
      uses: expect.stringMatching(/^actions\/checkout@/),
      with: { ref, "persist-credentials": false },
    })
  })

  test("#then only hosted producers pack npm tarballs and neither release workflow shares build caches", () => {
    const packers: string[] = []
    for (const file of ["publish.yml", "publish-platform.yml"]) {
      for (const [name, config] of Object.entries(jobs(file))) {
        if (!isRecord(config) || !Array.isArray(config.steps)) continue
        const steps = config.steps.filter(isRecord)
        if (steps.some((step) => /\brelease_(pack|manifest)\b/.test(String(step.run)))) packers.push(name)
        for (const step of steps) {
          expect(String(step.uses)).not.toMatch(/^actions\/cache/)
          if (String(step.uses).startsWith("actions/setup-node@"))
            expect(step.with).toMatchObject({ "package-manager-cache": false })
        }
      }
    }
    expect(packers.sort()).toEqual(["dry-pack", "pack-main", "pack-main-early", "pack-platform"])
    for (const name of ["platform-ready", "wrapper-ready", "registry-wait", "post-publish-verify"]) {
      expect(job("publish.yml", name)["runs-on"]).toMatch(/needs\.release-pool\.outputs\./)
    }
  })
})

test("related PR tests run after prepare and use the native Windows shell and temp directory", () => {
  const parity = job("ci.yml", "native-binary-parity")
  const steps = parity["steps"]
  if (!Array.isArray(steps)) throw new Error("missing parity steps")
  const runs = steps.filter(isRecord)
  const install = runs.findIndex((step) => step["run"] === "bun install --frozen-lockfile")
  const related = runs.findIndex((step) => step["run"] === "node script/ci-fast-path.mjs run-related")
  expect(install).toBeGreaterThanOrEqual(0)
  expect(related).toBeGreaterThan(install)
  expect(parity["defaults"]).toBeUndefined()
  expect(runs[related]?.["shell"]).toBeUndefined()
  expect(runs[related]?.["env"]).toEqual({ TEMP: "${{ runner.temp }}", TMP: "${{ runner.temp }}" })
})
