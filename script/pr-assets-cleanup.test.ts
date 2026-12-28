/// <reference types="bun-types" />

import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"

interface Step {
  readonly name?: string
  readonly uses?: string
  readonly env?: Readonly<Record<string, string>>
  readonly run?: string
}
interface Workflow {
  readonly on: { readonly pull_request: { readonly types: readonly string[] } }
  readonly jobs: Readonly<
    Record<
      string,
      { readonly if: string; readonly permissions: Readonly<Record<string, string>>; readonly steps: readonly Step[] }
    >
  >
}

const workflow = Bun.YAML.parse(
  readFileSync(new URL("../.github/workflows/pr-assets-cleanup.yml", import.meta.url), "utf8"),
) as Workflow
const jobs = Object.values(workflow.jobs)
const deleteStep = jobs[0]?.steps.find((s) => s.name === "Delete refs/pr-assets/<number>")

describe("PR assets cleanup workflow (#17104)", () => {
  test("runs only for a PR closed without merge, with only contents write and no checkout", () => {
    expect(workflow.on.pull_request.types).toEqual(["closed"])
    expect(jobs[0]?.permissions).toEqual({ contents: "write" })
    expect(jobs).toHaveLength(1)
    expect(jobs[0]?.if).toContain("github.event.pull_request.merged == false")
    expect(jobs[0]?.if).toContain("github.event.pull_request.head.repo.full_name == github.repository")
    expect(jobs[0]?.steps.some((s) => s.uses !== undefined)).toBe(false)
    expect(deleteStep?.env?.["NUMBER"]).toBe("${{ github.event.pull_request.number }}")
  })
})

describe.skipIf(POSIX_WORKFLOW_ONLY)("PR assets cleanup step against a fake gh (#17104)", () => {
  let dir = ""
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "pr-assets-cleanup-"))
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  async function runStepWithFakeGh(answer: "ok" | "404" | "422" | "500") {
    const calls = join(dir, `calls-${answer}.txt`)
    const bin = mkdtempSync(join(dir, `bin-${answer}-`))
    const fake = join(bin, "gh")
    const reply = answer === "ok" ? "exit 0" : `echo 'gh: request failed (HTTP ${answer})' >&2; exit 1`
    writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\n${reply}\n`)
    chmodSync(fake, 0o755)
    const proc = Bun.spawn(["bash", "-c", deleteStep?.run ?? "exit 99"], {
      cwd: dir,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env["PATH"] ?? ""}`,
        GH_TOKEN: "t",
        REPO: "acme/widgets",
        NUMBER: "42",
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    const code = await proc.exited
    return { code, calls: readFileSync(calls, "utf8").trim() }
  }

  test("deletes exactly refs/pr-assets/<number> and nothing else", async () => {
    const { code, calls } = await runStepWithFakeGh("ok")
    expect(code).toBe(0)
    expect(calls).toBe("api --method DELETE repos/acme/widgets/git/refs/pr-assets/42")
  })

  test.each([
    ["404", 0],
    ["422", 0],
    ["500", 1],
  ] as const)("a %s answer exits %d (no ref is fine, any other failure is red)", async (answer, expected) => {
    expect((await runStepWithFakeGh(answer)).code).toBe(expected)
  })
})
