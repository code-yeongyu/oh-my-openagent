/// <reference types="bun-types" />

// Security and cost contract of ci-platform-rerun.yml (#16672, the LEAD's conditions): it acts only on a CI platform
// run of a dev push of this repository, reruns once, never checks out or executes repository code, and reruns only
// when an instabox-macos leg ended with no runner and no step at least the start timeout after it was queued. The
// decision step runs for real against a fake `gh` on PATH; no network, no real clock.

import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { INSTABOX_START_TIMEOUT_MINUTES } from "../.github/scripts/instabox-start-watch.mjs"
import { evaluate } from "../test-support/github-expression"

type Step = { uses?: string; run?: string; env?: Record<string, string> }
type Job = { if?: string; steps: Step[] }
type Workflow = { permissions?: Record<string, string>; jobs: Record<string, Job> }

const FILE = new URL("../.github/workflows/ci-platform-rerun.yml", import.meta.url)
const parse = (): Workflow => Bun.YAML.parse(readFileSync(FILE, "utf8")) as Workflow
const REPOSITORY = "code-yeongyu/oh-my-openagent"

const run = (over: Record<string, unknown> = {}) => ({
  repository: REPOSITORY,
  event: {
    workflow_run: {
      event: "push",
      head_branch: "dev",
      head_repository: { full_name: REPOSITORY },
      conclusion: "cancelled",
      run_attempt: 1,
      ...over,
    },
  },
})

// Each run the workflow must never act on, named by the condition that refuses it.
const REFUSED: readonly [string, ReturnType<typeof run>][] = [
  ["a pull_request-triggered CI platform run", run({ event: "pull_request" })],
  ["a run of another branch", run({ head_branch: "feature/x" })],
  ["a run from a fork", run({ head_repository: { full_name: "someone/oh-my-openagent" } })],
  ["a second attempt", run({ run_attempt: 2 })],
  ["a run that succeeded", run({ conclusion: "success" })],
]

function admitted(workflow: Workflow): string[] {
  const condition = workflow.jobs["rerun"]?.if
  return REFUSED.filter(([, github]) => Boolean(evaluate(condition, { github }))).map(([name]) => name)
}

const REPOSITORY_CODE =
  /(^|[\s;&|(])(\.\/|script\/|\.github\/scripts\/|packages\/|node\s|bun\s|bunx\s|npm\s|npx\s|source\s|\.\s+\S)/m
function runsRepositoryCode(workflow: Workflow): string[] {
  return Object.values(workflow.jobs).flatMap((job) =>
    job.steps.flatMap((step) => {
      if (step.uses?.startsWith("actions/checkout")) return [`checkout: ${step.uses}`]
      if (step.uses !== undefined) return [`action: ${step.uses}`]
      return step.run !== undefined && REPOSITORY_CODE.test(step.run)
        ? [`runs repository code: ${step.run.split("\n")[0]}`]
        : []
    }),
  )
}

describe("#given ci-platform-rerun.yml's trigger guard", () => {
  test("#then it admits only cancelled first attempts of dev pushes of this repository", () => {
    expect(admitted(parse())).toEqual([])
    expect(Boolean(evaluate(parse().jobs["rerun"]?.if, { github: run() }))).toBe(true)
  })

  test.each([
    ["event == 'push'", "a pull_request-triggered CI platform run"],
    ["head_branch == 'dev'", "a run of another branch"],
    ["head_repository.full_name == github.repository", "a run from a fork"],
    ["run_attempt == 1", "a second attempt"],
  ] as const)("#when the clause %s is removed #then %s is admitted", (clause, refused) => {
    const workflow = parse()
    const job = workflow.jobs["rerun"]
    if (job?.if === undefined) throw new Error("rerun must have a condition")
    const clauses = job.if.split("&&").map((part) => part.trim())
    job.if = clauses.filter((part) => !part.endsWith(clause)).join(" && ")
    expect(clauses.length - job.if.split("&&").length).toBe(1)
    expect(admitted(workflow)).toContain(refused)
  })

  test("#then it holds only actions: write and contents: read and no secret", () => {
    const workflow = parse()
    expect(workflow.permissions).toEqual({ contents: "read", actions: "write" })
    expect(readFileSync(FILE, "utf8")).not.toMatch(/secrets\./)
  })
})

describe("#given ci-platform-rerun.yml's steps", () => {
  test("#then none checks out or executes repository code", () => {
    expect(runsRepositoryCode(parse())).toEqual([])
  })

  test.each([
    ["a checkout step", { uses: "actions/checkout@v7" }],
    ["a step running a repository script", { run: "node .github/scripts/instabox-start-watch.mjs" }],
    ["a step running a repository shell file", { run: "bash ./script/x.sh" }],
  ] as const)("#when %s is added #then the audit fails", (_name, step) => {
    const workflow = parse()
    workflow.jobs["rerun"]?.steps.unshift({ ...step })
    expect(runsRepositoryCode(workflow).length).toBeGreaterThan(0)
  })

  test("#then its timeout equals the shared start timeout", () => {
    const env = parse().jobs["rerun"]?.steps[0]?.env ?? {}
    expect(Number(env["START_TIMEOUT_SECONDS"])).toBe(INSTABOX_START_TIMEOUT_MINUTES * 60)
  })
})

describe.skipIf(process.platform === "win32")("#given the decision step run against a fake gh", () => {
  const minute = 60_000
  const queued = "2026-12-14T10:00:00Z"
  const at = (minutes: number) => new Date(Date.parse(queued) + minutes * minute).toISOString().replace(".000", "")
  const job = (labels: string[], endedAfter: number, runner = "", steps = 0) => ({
    name: `platform / ${labels[0]} leg`,
    labels,
    conclusion: "cancelled",
    created_at: queued,
    completed_at: at(endedAfter),
    runner_name: runner,
    steps: Array.from({ length: steps }, (_, index) => ({ number: index + 1 })),
  })

  function decide(jobs: unknown[]): { status: number | null; posted: string } {
    const dir = mkdtempSync(join(tmpdir(), "ci-platform-rerun-"))
    try {
      writeFileSync(join(dir, "jobs.json"), JSON.stringify({ jobs }))
      writeFileSync(
        join(dir, "gh"),
        `#!/usr/bin/env bash\nif [ "$2" = "--method" ]; then echo "$@" >> "${dir}/posted"; else cat "${dir}/jobs.json"; fi\n`,
      )
      chmodSync(join(dir, "gh"), 0o755)
      const step = parse().jobs["rerun"]?.steps[0]
      const result = spawnSync("bash", ["-c", step?.run ?? "exit 9"], {
        env: {
          ...process.env,
          ...step?.env,
          PATH: `${dir}:${process.env.PATH}`,
          REPOSITORY,
          RUN_ID: "42",
          GH_TOKEN: "x",
        },
        encoding: "utf8",
      })
      let posted = ""
      try {
        posted = readFileSync(join(dir, "posted"), "utf8")
      } catch {
        posted = ""
      }
      return { status: result.status, posted }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  test("#when an instabox-macos leg ended with no runner after the timeout #then the run is rerun once", () => {
    const { status, posted } = decide([job(["instabox-macos"], INSTABOX_START_TIMEOUT_MINUTES + 1)])
    expect(status).toBe(0)
    expect(posted.trim()).toBe(`api --method POST repos/${REPOSITORY}/actions/runs/42/rerun`)
  })

  test.each([
    ["cancelled before the timeout (a person's cancel)", [job(["instabox-macos"], INSTABOX_START_TIMEOUT_MINUTES - 1)]],
    ["a leg that had a runner", [job(["instabox-macos"], 30, "instabox-1", 4)]],
    ["an unstarted hosted leg", [job(["macos-latest"], 30)]],
  ] as const)("#when the run holds %s #then nothing is rerun", (_name, jobs) => {
    const { status, posted } = decide([...jobs])
    expect(status).toBe(0)
    expect(posted).toBe("")
  })
})
