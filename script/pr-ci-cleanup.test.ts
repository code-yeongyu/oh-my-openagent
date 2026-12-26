/// <reference types="bun-types" />

import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import { evaluate } from "../test-support/github-expression"
import { POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"

const workflowSchema = z.object({
  on: z.object({
    pull_request: z.object({ types: z.array(z.string()) }),
    schedule: z.array(z.object({ cron: z.string() })),
  }),
  permissions: z.record(z.string(), z.string()),
  concurrency: z.object({ group: z.string(), "cancel-in-progress": z.boolean() }),
  jobs: z.object({
    cancel: z.object({
      if: z.string(),
      "timeout-minutes": z.number(),
      steps: z.array(
        z.object({
          name: z.string().optional(),
          uses: z.string().optional(),
          env: z.record(z.string(), z.string()).optional(),
          run: z.string().optional(),
        }),
      ),
    }),
  }),
})

const workflow = workflowSchema.parse(
  Bun.YAML.parse(readFileSync(new URL("../.github/workflows/pr-ci-cleanup.yml", import.meta.url), "utf8")),
)
const job = workflow.jobs.cancel
const sweep = job.steps[0]

describe("PR CI cleanup workflow (#17413, #17700)", () => {
  test("#given pr-ci-cleanup.yml #then it sweeps on PR close and on a schedule, with no checkout and no event text in the script", () => {
    expect(workflow.on.pull_request.types).toEqual(["closed"])
    expect(workflow.on.schedule).toHaveLength(1)
    expect(workflow.permissions).toEqual({ actions: "write", "pull-requests": "read" })
    expect(workflow.concurrency["cancel-in-progress"]).toBe(false)
    expect(job["timeout-minutes"]).toBe(10)
    expect(job.steps.some((step) => step.uses !== undefined)).toBe(false)
    expect(sweep?.env).toEqual({ GH_TOKEN: "${{ github.token }}", REPO: "${{ github.repository }}" })
    expect(sweep?.run ?? "").not.toContain("${{")
  })

  const repository = "code-yeongyu/oh-my-openagent"
  const closed = (headRepository: string, actor = "maintainer") => ({
    github: {
      repository,
      actor,
      event_name: "pull_request",
      event: { pull_request: { head: { repo: { full_name: headRepository } } } },
    },
  })
  test.each([
    ["a closed branch PR", closed(repository), true],
    ["a closed fork PR, whose token is read-only", closed("fork/oh-my-openagent"), false],
    ["a closed Dependabot PR, whose token is read-only", closed(repository, "dependabot[bot]"), false],
    ["the schedule", { github: { repository, actor: "x", event_name: "schedule", event: {} } }, true],
    [
      "the schedule of a fork",
      { github: { repository: "fork/x", actor: "x", event_name: "schedule", event: {} } },
      false,
    ],
  ] as const)("#given %s #then the job decides whether it runs", (_name, context, runs) => {
    expect(Boolean(evaluate(job.if, context))).toBe(runs)
  })
})

interface FakeRun {
  readonly id: number
  readonly head_branch: string
  readonly status?: string
  readonly event?: string
  readonly head_repository?: { readonly full_name: string } | null
}

describe.skipIf(POSIX_WORKFLOW_ONLY)("PR CI cleanup sweep against a fake gh (#17413, #17700)", () => {
  let dir = ""
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "pr-ci-cleanup-"))
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  async function runSweep(options: {
    readonly runs: readonly FakeRun[]
    readonly open?: readonly string[]
    readonly openOnRecheck?: readonly string[]
    readonly cancelStatus?: "409" | "500"
    readonly failList?: "runs" | "pulls"
  }) {
    const bin = mkdtempSync(join(dir, "bin-"))
    const answer = (name: string, value: unknown) => {
      writeFileSync(join(bin, name), JSON.stringify(value))
      return `cat '${join(bin, name)}'`
    }
    const runs = options.runs.map((run) => ({
      status: "pending",
      event: "pull_request",
      head_repository: { full_name: "acme/widgets" },
      ...run,
    }))
    const byStatus = ["queued", "in_progress", "pending", "waiting", "requested"].map((status) => {
      const page = answer(`runs-${status}`, { workflow_runs: runs.filter((run) => run.status === status) })
      return `  *"/runs?event=pull_request&status=${status}&"*) ${page} ;;`
    })
    const pulls = (options.open ?? []).map((head) => {
      const [full_name, ref] = head.split(":")
      return { head: { ref, repo: { full_name } } }
    })
    const recheck = (options.openOnRecheck ?? []).map((head) => `  *"head=${head}"*) echo '[{}]' ;;`)
    const refuse = (status: string) => `echo 'gh: refused (HTTP ${status})' >&2; exit 1`
    const cancelled = join(bin, "cancelled")
    writeFileSync(cancelled, "")
    writeFileSync(
      join(bin, "gh"),
      [
        "#!/bin/sh",
        'case "$*" in',
        `  *"--method POST"*) ${options.cancelStatus ? refuse(options.cancelStatus) : `echo "$4" >> '${cancelled}'`} ;;`,
        ...(options.failList === "runs" ? [`  *"/runs?"*) ${refuse("502")} ;;`] : byStatus),
        `  *"/pulls?state=open"*) ${options.failList === "pulls" ? refuse("502") : answer("open", pulls)} ;;`,
        ...recheck,
        `  *"/pulls -f state=open"*) echo '[]' ;;`,
        '  *) echo "unexpected gh call: $*" >&2; exit 99 ;;',
        "esac",
      ].join("\n") + "\n",
    )
    chmodSync(join(bin, "gh"), 0o755)
    const proc = Bun.spawn(["bash", "-c", sweep?.run ?? "exit 98"], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env["PATH"] ?? ""}`,
        TMPDIR: bin,
        GH_TOKEN: "t",
        REPO: "acme/widgets",
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()])
    const ids = readFileSync(cancelled, "utf8").match(/(?<=runs\/)\d+/g) ?? []
    return { code, stderr, cancelled: ids.map(Number).sort() }
  }

  test("#given runs of open and closed PRs in every unfinished state #then only the closed PRs' runs are cancelled", async () => {
    const result = await runSweep({
      open: ["acme/widgets:open", "fork/widgets:shared-name"],
      runs: [
        { id: 101, head_branch: "merged" },
        { id: 102, head_branch: "merged", status: "queued" },
        { id: 103, head_branch: "closed", status: "in_progress" },
        { id: 104, head_branch: "shared-name" },
        { id: 201, head_branch: "open" },
        { id: 202, head_branch: "shared-name", head_repository: { full_name: "fork/widgets" } },
        { id: 203, head_branch: "deleted-fork", head_repository: null },
      ],
    })
    expect(result.stderr).toBe("")
    expect(result.code).toBe(0)
    expect(result.cancelled).toEqual([101, 102, 103, 104])
  })

  test("#given a PR the paged list missed #when its head is asked for again #then its run is kept", async () => {
    const result = await runSweep({
      openOnRecheck: ["acme:missed"],
      runs: [
        { id: 301, head_branch: "missed" },
        { id: 302, head_branch: "merged" },
      ],
    })
    expect(result.code).toBe(0)
    expect(result.cancelled).toEqual([302])
  })

  test.each(["runs", "pulls"] as const)(
    "#given GitHub fails to list the %s #then the job is red and cancels nothing",
    async (failList) => {
      const result = await runSweep({ failList, runs: [{ id: 401, head_branch: "merged" }] })
      expect(result.code).not.toBe(0)
      expect(result.cancelled).toEqual([])
    },
  )

  test.each([
    ["409", 0],
    ["500", 1],
  ] as const)("#given HTTP %s from cancel #then the step exits %d", async (cancelStatus, expected) => {
    const { code } = await runSweep({ cancelStatus, runs: [{ id: 501, head_branch: "merged" }] })
    expect(code).toBe(expected)
  })
})
