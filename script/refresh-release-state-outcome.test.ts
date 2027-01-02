/// <reference types="bun-types" />

import { afterEach, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import { removeTreeSync } from "../test-support/remove-tree"
import { POSIX_WORKFLOW_ONLY, runWorkflowBash } from "./fixtures/workflow-shell"

// #17615: a planner run that found dev moved planned nothing, asked for a fresh run and ended green like a landing.
const workflow = z
  .object({
    jobs: z.object({
      writer: z.object({
        name: z.string().optional(),
        steps: z.array(z.object({ name: z.string().optional(), run: z.string().optional() })),
      }),
    }),
  })
  .parse(
    Bun.YAML.parse(readFileSync(new URL("../.github/workflows/refresh-release-state.yml", import.meta.url), "utf8")),
  )
const writer = workflow.jobs.writer
const requeue = writer.steps.find((step) => step.run?.includes("gh workflow run refresh-release-state.yml"))?.run ?? ""

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) removeTreeSync(dir)
})

function runRequeue(ghExit: number) {
  const dir = mkdtempSync(join(tmpdir(), "planner-outcome-"))
  dirs.push(dir)
  const gh = join(dir, "gh")
  writeFileSync(gh, `#!/bin/sh\necho "$@" >> "${join(dir, "calls")}"\nexit ${ghExit}\n`)
  chmodSync(gh, 0o755)
  const script = join(dir, "step.sh")
  writeFileSync(script, requeue)
  const result = runWorkflowBash(dir, script, {
    encoding: "utf8",
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: "owner/repo" },
  })
  return { status: result.status, stdout: result.stdout, calls: readFileSync(join(dir, "calls"), "utf8") }
}

// GitHub evaluates this expression; its operators read the same in JavaScript.
function writerName(stale: string): string {
  const expression = /^\$\{\{(.*)\}\}$/.exec(writer.name ?? "")?.[1] ?? '"writer"'
  return new Function("needs", `return ${expression}`)({ generate: { outputs: { stale } } })
}

test("#given dev moved before anything was planned #when the jobs are listed #then the writer's name differs from a landing's", () => {
  expect(writerName("")).toBe("writer")
  expect(writerName("false")).toBe("writer")
  expect(writerName("true")).toContain("requeued")
})

test.skipIf(POSIX_WORKFLOW_ONLY)(
  "#given the lease moved #when a fresh run is requested #then the run says nothing landed",
  () => {
    const { status, stdout, calls } = runRequeue(0)
    expect(status).toBe(0)
    expect(calls).toContain("workflow run refresh-release-state.yml --repo owner/repo --ref dev")
    expect(stdout).toMatch(/^::warning title=release-state-requeued::/m)
  },
)

test.skipIf(POSIX_WORKFLOW_ONLY)(
  "#given the request fails #when the step runs #then it stays red and claims no fresh run",
  () => {
    const { status, stdout } = runRequeue(1)
    expect(status).not.toBe(0)
    expect(stdout).not.toContain("release-state-requeued")
  },
)
