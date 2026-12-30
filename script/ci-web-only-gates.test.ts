/// <reference types="bun-types" />

// #16318: the root copy, format, oxlint and knip gates read packages/web, so a web-only pull request that skips them
// merges green and turns the next dev push red. This pins the CI contract between the classifier, the typecheck job
// and the root package scripts.
import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { load } from "js-yaml"
import { evaluate } from "../test-support/github-expression"
import { type CiMode, classifyCiMode } from "./ci-fast-path.mjs"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function readRecord(path: URL, parse: (text: string) => unknown): Record<string, unknown> {
  const parsed = parse(readFileSync(path, "utf8"))
  if (!isRecord(parsed)) throw new Error(`${path.pathname} must parse as an object`)
  return parsed
}

function stepRuns(condition: unknown, mode: CiMode): boolean {
  if (condition === undefined || condition === "always()") return true
  if (condition === "github.event_name != 'workflow_dispatch'")
    return evaluate(condition, { github: { event_name: "pull_request" } }) === true
  if (condition === "needs.ci-mode.outputs.run_heavy == 'true'") return mode.runHeavy
  throw new Error(`unmodeled typecheck step condition: ${String(condition)}`)
}

// Every command a `bun run <script>` reaches through package.json, with the reached script names.
function expandScripts(command: string, scripts: Record<string, unknown>, reached: Set<string>): string[] {
  const commands = [command]
  for (const match of command.matchAll(/\bbun run ([\w:-]+)/g)) {
    const name = match[1]
    if (name === undefined || reached.has(name)) continue
    const body = scripts[name]
    if (typeof body !== "string") throw new Error(`package.json must define script ${name}`)
    reached.add(name)
    commands.push(...expandScripts(body, scripts, reached))
  }
  return commands
}

describe("web-only pull request gates", () => {
  test("#given a packages/web-only pull request #then typecheck still runs the root copy, format, oxlint and knip gates", () => {
    const mode = classifyCiMode({
      eventName: "pull_request",
      headCommitMessage: "feat(web): legal pages",
      changedPaths: ["packages/web/lib/legal-pages.ts"],
      diffAvailable: true,
      mergeParentCount: 1,
    })
    expect(mode).toMatchObject({ webOnly: true, runHeavy: false })

    const jobs = readRecord(new URL("../.github/workflows/ci.yml", import.meta.url), load)["jobs"]
    if (!isRecord(jobs) || !isRecord(jobs["typecheck"])) throw new Error("CI must define the typecheck job")
    const typecheck = jobs["typecheck"]
    if (!Array.isArray(typecheck["steps"])) throw new Error("typecheck must define steps")
    expect(typecheck["if"]).toBeUndefined()

    const running = typecheck["steps"].filter(isRecord).filter((step) => stepRuns(step["if"], mode))
    expect(running.flatMap((step) => (typeof step["uses"] === "string" ? [step["uses"].split("@")[0]] : []))).toEqual([
      "actions/checkout",
      "actions/setup-node",
      "oven-sh/setup-bun",
      "actions/cache",
    ])
    const runs = running.map((step) => String(step["run"] ?? ""))
    expect(runs).toContain("bun install --frozen-lockfile --ignore-scripts")
    expect(runs).not.toContain("bun run typecheck")

    const scripts = readRecord(new URL("../package.json", import.meta.url), JSON.parse)["scripts"]
    if (!isRecord(scripts)) throw new Error("package.json must define scripts")
    const reached = new Set<string>()
    const commands = runs.flatMap((run) => expandScripts(run, scripts, reached))
    for (const gate of ["check:copy", "fmt:check", "knip:check"]) expect(reached).toContain(gate)
    expect(commands.some((command) => /\bbun lint --no-script\b.*\bpackages\/web\b/.test(command))).toBe(true)
  })
})

// #16739: a web-only pull request runs no root test job, so the root tests that read docs/** or packages/web/** run in
// web-doc-tests; a pull request that runs the root tests runs web-doc-guard, which keeps that selection complete. The
// required Linux test contexts fail with either job. Evaluated with the workflow's own expressions.
type WorkflowJob = { if?: string; steps?: { name?: string; if?: string; run?: string; env?: Record<string, string> }[] }
const workflowJobs = (
  load(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8")) as {
    jobs: Record<string, WorkflowJob>
  }
).jobs

function ciModeOutputs(mode: CiMode): Record<string, string> {
  return {
    web_only: String(mode.webOnly),
    run_heavy: String(mode.runHeavy),
    run_tests: String(mode.runTests),
    full_matrix: String(mode.fullMatrix),
    macos_matrix: String(mode.macosMatrix),
    windows_matrix: String(mode.windowsMatrix),
    web_doc_tests: String(mode.webDocTests),
    linux_runner: '"ubuntu-26.04"',
  }
}

function context(mode: CiMode, eventName: string) {
  return { github: { event_name: eventName }, needs: { "ci-mode": { outputs: ciModeOutputs(mode) } } }
}

function jobRuns(id: string, mode: CiMode, eventName = "pull_request"): boolean {
  const condition = workflowJobs[id]?.if
  return condition === undefined || Boolean(evaluate(condition, context(mode, eventName)))
}

const classify = (eventName: string, changedPaths: string[], ref = "") =>
  classifyCiMode({ eventName, ref, headCommitMessage: "x", changedPaths, diffAvailable: true, mergeParentCount: 1 })
const docsOnlyPullRequest = classify("pull_request", [
  "docs/reference/remote-sessions.md",
  "packages/web/messages/en.json",
])
const runtimePullRequest = classify("pull_request", ["packages/omo-native/src/cli.ts"])
const docsOnlyDevPush = classify("push", ["docs/guide/overview.md"], "refs/heads/dev")

describe("web-only pull request root tests (#16739)", () => {
  test("#given a web dependency PR #then the required platform jobs run rather than reporting missing tests", () => {
    const mode = classify("pull_request", ["packages/web/bun.lock", "packages/web/package.json"])

    expect(mode).toMatchObject({ webOnly: true, fullMatrix: true, runHeavy: true, runTests: true, webDocTests: false })
    for (const id of ["test-linux", "test-windows-1", "macos-combined-1", "web-doc-guard"]) {
      expect(workflowJobs[id]?.if).toBeDefined()
      expect(jobRuns(id, mode)).toBe(true)
    }
    expect(jobRuns("web-doc-tests", mode)).toBe(false)
  })

  test("#given a docs-only pull request #then web-doc-tests runs the selected root tests and every heavy leg stays skipped", () => {
    expect(docsOnlyPullRequest).toMatchObject({ webOnly: true, runHeavy: false, runTests: false, webDocTests: true })
    expect(jobRuns("web-doc-tests", docsOnlyPullRequest)).toBe(true)
    const runs = (workflowJobs["web-doc-tests"]?.steps ?? []).map((step) => step.run ?? "")
    expect(runs).toContain("bun script/ci-web-doc-tests.ts")

    const heavy = Object.entries(workflowJobs)
      .filter(([, job]) => /outputs\.run_(?:heavy|tests)\b/.test(job.if ?? ""))
      .map(([id]) => id)
    expect(heavy).toContain("test-linux")
    expect(heavy.filter((id) => jobRuns(id, docsOnlyPullRequest))).toEqual([])
  })

  test.each([
    ["a runtime pull request", runtimePullRequest, "pull_request"],
    ["a docs-only dev push", docsOnlyDevPush, "push"],
  ])("#given %s #then web-doc-tests is skipped", (_name, mode, eventName) => {
    expect(mode.webDocTests).toBe(false)
    expect(jobRuns("web-doc-tests", mode, eventName)).toBe(false)
  })

  test("#given a pull request that runs the root tests #then web-doc-guard runs, and nothing else runs it", () => {
    expect(jobRuns("web-doc-guard", runtimePullRequest)).toBe(true)
    expect(jobRuns("web-doc-guard", docsOnlyPullRequest)).toBe(false)
    expect(jobRuns("web-doc-guard", docsOnlyDevPush, "push")).toBe(false)
    const runs = (workflowJobs["web-doc-guard"]?.steps ?? []).map((step) => step.run ?? "")
    expect(runs).toContain('bun script/ci-web-doc-guard.ts check "$BASE_SHA"')
  })

  describe.skipIf(process.platform === "win32").each([
    ["web-doc-tests", "WEB_DOC_TESTS_RESULT", docsOnlyPullRequest],
    ["web-doc-guard", "WEB_DOC_GUARD_RESULT", runtimePullRequest],
  ])("#given the required Linux test contexts and %s", (_job, resultVariable, mode) => {
    const gate = workflowJobs["linux-test-status"]?.steps?.find((step) => step.env?.[resultVariable] !== undefined)
    const judge = (result: string) =>
      spawnSync("bash", ["-c", gate?.run ?? "exit 0"], {
        env: { ...process.env, [resultVariable]: result },
        encoding: "utf8",
      }).status

    test("#when the pull request that runs it is judged #then the gate applies", () => {
      expect(gate?.if).toBeDefined()
      expect(evaluate(gate?.if, context(mode, "pull_request"))).toBe(true)
    })

    test.each(["failure", "skipped", "cancelled", ""])("#when it ended %p #then the contexts fail", (result) => {
      expect(judge(result)).not.toBe(0)
    })

    test("#when it succeeded #then the contexts pass", () => {
      expect(judge("success")).toBe(0)
    })
  })
})
