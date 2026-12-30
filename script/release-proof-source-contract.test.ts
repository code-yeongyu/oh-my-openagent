/// <reference types="bun-types" />

// Release contract: a pinned source is judged against the release proof contract it committed itself when the dispatch
// history holds it (a source cut before a ci.yml change, 5.1.91 from 4dd5a371 after #16077), never against one it did
// not review; the platform advisory table and rules stay the dispatch commit's.
import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { ciJobs, ciWorkflow, proofHelper, proofHelperUrl } from "./fixtures/publish-ci-validation"

const { ALLOWED_SKIPS, PLATFORM_ADVISORY, RELEASE_PROOF_CONTRACT, verifyPushValidation } = proofHelper
const helpers: { workflowDefinitionSha256(workflow: unknown): string } = await import(proofHelperUrl.href)

type Workflow = { jobs: Record<string, { steps: Array<Record<string, unknown>> }> }

// The source's ci.yml: the same job and step names, one executable change (what #16077 did to 4dd5a371's ci.yml).
function sourceWorkflow(): Workflow {
  const workflow = structuredClone(ciWorkflow()) as Workflow
  const [firstJob] = Object.values(workflow.jobs)
  const step = firstJob?.steps.find((entry) => typeof entry["run"] === "string")
  if (!step) throw new Error("the fixture ci.yml has no run step")
  step["run"] = `${String(step["run"])}\necho source`
  return workflow
}

function run(input: unknown): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync("node", [fileURLToPath(proofHelperUrl), "1", "1", "a".repeat(40)], {
    input: JSON.stringify(input),
    encoding: "utf8",
  })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

describe("the contract a release source is judged against", () => {
  const pages = JSON.parse(ciJobs("passed"))
  const source = sourceWorkflow()
  const sourceContract = {
    jobs: RELEASE_PROOF_CONTRACT,
    allowedSkips: ALLOWED_SKIPS,
    workflowSha256: helpers.workflowDefinitionSha256(source),
  }

  test("#given the dispatch contract only #then a source whose ci.yml changed is refused", () => {
    expect(verifyPushValidation(source, pages)).toEqual([
      "ci.yml executable definition differs from the reviewed release proof contract",
    ])
  })

  test("#given the contract the source committed #then that source is accepted", () => {
    expect(run({ workflow: source, jobs: pages, sourceContract }).status).toBe(0)
  })

  test("#given a source whose ci.yml does not match its own contract #then it is refused", () => {
    const stale = { ...sourceContract, workflowSha256: helpers.workflowDefinitionSha256(ciWorkflow()) }
    const result = run({ workflow: source, jobs: pages, sourceContract: stale })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("ci.yml executable definition differs from the reviewed release proof contract")
  })

  test("#given a source contract without an advisory table #then the dispatch commit's table still makes a platform test red advisory", () => {
    const red = JSON.parse(ciJobs("passed")) as Array<{
      jobs: Array<{ name: string; conclusion: string; steps: Array<{ name: string; conclusion: string }> }>
    }>
    const job = red.flatMap((page) => page.jobs).find((entry) => entry.name === "test-windows-2 (a)")
    const testStep = (PLATFORM_ADVISORY.jobs as Record<string, readonly string[]>)["test-windows-2 (a)"]?.[0]
    if (!job || testStep === undefined) throw new Error("the fixture lacks test-windows-2 (a) or its test step")
    job.conclusion = "failure"
    let after = false
    for (const step of job.steps) {
      if (step.name === testStep) {
        step.conclusion = "failure"
        after = true
      } else if (after && step.name !== "Complete job") step.conclusion = "skipped"
    }
    const result = run({ workflow: source, jobs: red, sourceContract })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain("ADVISORY\ttest-windows-2 (a)")
  })
})

describe("source_release_contract", () => {
  const posix = process.platform !== "win32" && spawnSync("bash", ["-c", "exit 0"]).status === 0
  const script = fileURLToPath(new URL("../.github/scripts/release-push-proof.sh", import.meta.url))
  const contract = JSON.stringify({ workflowSha256: "abc", jobs: { a: ["x"] }, allowedSkips: [], platformAdvisory: {} })

  function shell(relation: string, contractBody: string): string {
    const dir = mkdtempSync(join(tmpdir(), "source-contract-"))
    try {
      writeFileSync(
        join(dir, "gh"),
        [
          "#!/bin/bash",
          'case "$*" in',
          `  *"/compare/"*) [ "${relation}" = error ] && exit 1; echo "${relation}" ;;`,
          `  *"release-proof-contract.json?ref=src"*) printf '%s' '${contractBody}' ;;`,
          "  *) exit 1 ;;",
          "esac",
          "",
        ].join("\n"),
      )
      chmodSync(join(dir, "gh"), 0o755)
      const result = spawnSync("bash", ["-c", `source "${script}"\nsource_release_contract o/r src`], {
        encoding: "utf8",
        env: { ...process.env, PATH: `${dir}:${process.env["PATH"]}`, GITHUB_SHA: "dispatch" },
      })
      return result.stdout.trim()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  test.skipIf(!posix)(
    "#given a source the dispatch commit descends from #then its contract's jobs, skips and digest are printed",
    () => {
      expect(JSON.parse(shell("ahead", contract))).toEqual({
        jobs: { a: ["x"] },
        allowedSkips: [],
        workflowSha256: "abc",
      })
    },
  )

  test.skipIf(!posix)(
    "#given a source off the dispatch history, an unreadable comparison or no contract #then nothing is printed",
    () => {
      expect(shell("diverged", contract)).toBe("")
      expect(shell("behind", contract)).toBe("")
      expect(shell("error", contract)).toBe("")
      expect(shell("ahead", "not json")).toBe("")
    },
  )
})
