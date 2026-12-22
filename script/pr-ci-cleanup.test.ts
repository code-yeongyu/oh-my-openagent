/// <reference types="bun-types" />

import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import { POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"

const stepSchema = z.object({
  name: z.string().optional(),
  uses: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
  run: z.string().optional(),
})

const workflowSchema = z.object({
  on: z.object({
    pull_request_target: z.object({
      types: z.array(z.string()),
    }),
  }),
  permissions: z.record(z.string(), z.string()),
  concurrency: z.object({
    group: z.string(),
    "cancel-in-progress": z.boolean(),
  }),
  jobs: z.record(
    z.string(),
    z.object({
      "runs-on": z.string(),
      "timeout-minutes": z.number(),
      steps: z.array(stepSchema),
    }),
  ),
})

function loadCleanupWorkflow() {
  const raw = readFileSync(new URL("../.github/workflows/pr-ci-cleanup.yml", import.meta.url), "utf8")
  return workflowSchema.parse(Bun.YAML.parse(raw))
}

describe("PR CI cleanup workflow (#17413)", () => {
  test("#given pr-ci-cleanup.yml #then it triggers on PR close with actions:write only, no checkout, and env-passed inputs", () => {
    const workflow = loadCleanupWorkflow()
    expect(workflow.on.pull_request_target.types).toEqual(["closed"])
    expect(workflow.permissions).toEqual({ actions: "write" })
    expect(workflow.concurrency["cancel-in-progress"]).toBe(false)
    expect(workflow.concurrency.group).toContain("github.event.pull_request.number")

    const jobs = Object.values(workflow.jobs)
    expect(jobs).toHaveLength(1)
    const job = jobs[0]
    if (job === undefined) throw new Error("pr-ci-cleanup.yml must define one job")
    expect(job["runs-on"]).toBe("ubuntu-26.04")
    expect(job["timeout-minutes"]).toBe(10)
    expect(job.steps.some((step) => step.uses !== undefined)).toBe(false)

    const cancelStep = job.steps.find((step) => step.name === "Cancel pending and in-progress PR CI runs")
    if (cancelStep === undefined) throw new Error("missing cancel step in pr-ci-cleanup.yml")
    expect(cancelStep.env).toEqual({
      GH_TOKEN: "${{ github.token }}",
      REPO: "${{ github.repository }}",
      NUMBER: "${{ github.event.pull_request.number }}",
      HEAD_SHA: "${{ github.event.pull_request.head.sha }}",
      HEAD_REF: "${{ github.event.pull_request.head.ref }}",
      HEAD_REPO: "${{ github.event.pull_request.head.repo.full_name }}",
    })
    // Security: never interpolate untrusted pull_request fields into the shell script body.
    expect(cancelStep.run ?? "").not.toContain("${{")
  })
})

describe.skipIf(POSIX_WORKFLOW_ONLY)("PR CI cleanup step against a fake gh (#17413)", () => {
  let dir = ""
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "pr-ci-cleanup-"))
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  interface FakeRun {
    readonly id: number
    readonly status: string
    readonly event: string
    readonly head_branch: string
    readonly head_repository?: { readonly full_name: string } | null
    readonly pull_requests?: readonly { readonly number: number }[]
  }

  async function runCleanup(options: {
    readonly name: string
    readonly runs: readonly FakeRun[]
    readonly cancelStatus?: "202" | "409" | "500"
    readonly headRepo?: string
  }) {
    const workflow = loadCleanupWorkflow()
    const cancelStep = Object.values(workflow.jobs)[0]?.steps.find(
      (step) => step.name === "Cancel pending and in-progress PR CI runs",
    )
    if (cancelStep?.run === undefined) throw new Error("missing cancel step run script")

    const callsFile = join(dir, `calls-${options.name}.txt`)
    const payloadFile = join(dir, `runs-${options.name}.json`)
    const bin = mkdtempSync(join(dir, `bin-${options.name}-`))
    const fakeGh = join(bin, "gh")
    writeFileSync(payloadFile, JSON.stringify({ workflow_runs: options.runs }))

    const cancelReply =
      options.cancelStatus === "409"
        ? "echo 'gh: Cannot cancel a workflow run that is completed (HTTP 409)' >&2; exit 1"
        : options.cancelStatus === "500"
          ? "echo 'gh: Internal Server Error (HTTP 500)' >&2; exit 1"
          : "exit 0"

    writeFileSync(
      fakeGh,
      [
        "#!/bin/sh",
        `printf '%s\\n' "$*" >> '${callsFile}'`,
        'if [ "$1" = "api" ] && [ "$2" = "--method" ] && [ "$3" = "POST" ]; then',
        `  ${cancelReply}`,
        "fi",
        `cat '${payloadFile}'`,
      ].join("\n") + "\n",
    )
    chmodSync(fakeGh, 0o755)

    const proc = Bun.spawn(["bash", "-c", cancelStep.run], {
      cwd: dir,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env["PATH"] ?? ""}`,
        GH_TOKEN: "test-token",
        REPO: "acme/widgets",
        NUMBER: "42",
        HEAD_SHA: "a".repeat(40),
        HEAD_REF: "fix/branch",
        HEAD_REPO: options.headRepo ?? "acme/widgets",
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    const code = await proc.exited
    const calls = readFileSync(callsFile, "utf8").trim().split("\n").filter(Boolean)
    return { code, calls }
  }

  test("#given active and completed runs on PR close #then it cancels only matching non-completed pull_request runs", async () => {
    const run = (
      id: number,
      status: string,
      event: string,
      head_branch: string,
      head_repository: { readonly full_name: string } | null = { full_name: "acme/widgets" },
      pull_requests: readonly { readonly number: number }[] = [],
    ): FakeRun => ({ id, status, event, head_branch, head_repository, pull_requests })

    const { code, calls } = await runCleanup({
      name: "filter",
      runs: [
        run(101, "pending", "pull_request", "fix/branch"),
        run(102, "queued", "pull_request", "fix/branch", { full_name: "acme/widgets" }, [{ number: 42 }]),
        run(103, "in_progress", "pull_request", "fix/branch"),
        run(201, "completed", "pull_request", "fix/branch"),
        run(202, "in_progress", "push", "dev"),
        run(203, "pending", "pull_request", "other/branch", { full_name: "acme/widgets" }, [{ number: 99 }]),
        run(204, "pending", "pull_request", "fix/branch", { full_name: "fork/widgets" }, [{ number: 99 }]),
      ],
    })
    expect(code).toBe(0)
    expect(calls.slice(1)).toEqual([
      "api --method POST repos/acme/widgets/actions/runs/101/cancel",
      "api --method POST repos/acme/widgets/actions/runs/102/cancel",
      "api --method POST repos/acme/widgets/actions/runs/103/cancel",
    ])
  })

  test("#given a deleted fork where head_repository is null #then it still cancels the run matching branch or PR number", async () => {
    const { code, calls } = await runCleanup({
      name: "deleted-fork",
      headRepo: "",
      runs: [
        {
          id: 301,
          status: "pending",
          event: "pull_request",
          head_branch: "fix/branch",
          head_repository: null,
          pull_requests: [],
        },
      ],
    })
    expect(code).toBe(0)
    expect(calls.slice(1)).toEqual(["api --method POST repos/acme/widgets/actions/runs/301/cancel"])
  })

  test.each([
    ["409", 0],
    ["500", 1],
  ] as const)("#given HTTP %s from cancel #then the step exits %d", async (cancelStatus, expected) => {
    const { code } = await runCleanup({
      name: `status-${cancelStatus}`,
      cancelStatus,
      runs: [
        {
          id: 401,
          status: "pending",
          event: "pull_request",
          head_branch: "fix/branch",
          head_repository: { full_name: "acme/widgets" },
          pull_requests: [],
        },
      ],
    })
    expect(code).toBe(expected)
  })
})
