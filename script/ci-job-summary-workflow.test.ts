import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { removeTreeSync } from "../test-support/remove-tree"

const workflowDirectory = ".github/workflows"
const WINDOWS_INTEGRATION_TEST_TIMEOUT = process.platform === "win32" ? 20_000 : 5_000

function discoverWorkflowPaths(): readonly string[] {
  return readdirSync(workflowDirectory)
    .filter((fileName) => fileName.endsWith(".yml") || fileName.endsWith(".yaml"))
    .map((fileName) => `${workflowDirectory}/${fileName}`)
    .sort()
}

function jobSections(workflow: string): ReadonlyMap<string, string> {
  const lines = workflow.split("\n")
  const jobs = lines.findIndex((line) => /^jobs:\s*$/.test(line))
  const sections = new Map<string, string>()
  if (jobs === -1) return sections

  let name: string | undefined
  let start = jobs + 1
  for (let i = start; i <= lines.length; i++) {
    const line = lines[i]
    const end = line === undefined || /^[^\s#]/.test(line)
    const next = line?.match(/^  ([A-Za-z0-9_-]+):\s*$/)?.[1]
    if (!end && next === undefined) continue
    if (name !== undefined) {
      if (sections.has(name)) throw new Error(`duplicate job ${name}`)
      sections.set(name, lines.slice(start, i).join("\n"))
    }
    if (end) break
    name = next
    start = i
  }
  return sections
}

function discoverStepBasedJobs(workflow: string): readonly string[] {
  return [...jobSections(workflow)].filter(([, section]) => /^    steps:\s*$/m.test(section)).map(([name]) => name)
}

function sliceJob(workflow: string, jobName: string): string {
  const section = jobSections(workflow).get(jobName)
  if (section === undefined) throw new Error(`missing job ${jobName}`)
  return section
}

function sliceWorkflowSectionToEnd(workflow: string, startMarker: string): string {
  const start = workflow.indexOf(startMarker)
  if (start < 0) throw new Error(`missing workflow section starting at ${startMarker}`)

  return workflow.slice(start)
}

function hasSummaryWriter(jobSection: string): boolean {
  return jobSection.includes("name: Write job summary") && jobSection.includes("GITHUB_STEP_SUMMARY")
}

describe("GitHub workflow job summaries", () => {
  test("#given a dispatch input named like a job #then only the job can supply its summary", () => {
    const workflow = (description: string, steps: string) =>
      [
        "on:",
        "  workflow_dispatch:",
        "    inputs:",
        "      probe:",
        `        description: '${description}'`,
        "        type: string",
        "jobs:",
        "  prepare:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: echo setup",
        "        env:",
        "          probe: setup",
        "  probe:",
        "    runs-on: macos-15",
        "    steps:",
        steps,
        "  other:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: echo other",
      ].join("\n")

    const writer = '      - name: Write job summary\n        run: echo ok >> "$GITHUB_STEP_SUMMARY"'
    const real = workflow("choose a fixture", writer)
    const decoy = workflow("name: Write job summary with GITHUB_STEP_SUMMARY", "      - run: echo absent")
    expect(discoverStepBasedJobs(real)).toEqual(["prepare", "probe", "other"])
    expect(hasSummaryWriter(sliceJob(real, "prepare"))).toBe(false)
    expect(hasSummaryWriter(sliceJob(real, "probe"))).toBe(true)
    expect(hasSummaryWriter(sliceJob(decoy, "probe"))).toBe(false)
  })

  test("#given a new step-based workflow job #when workflow coverage is checked #then the job is discovered automatically", () => {
    const workflow = [
      "name: Example",
      "on: workflow_dispatch",
      "jobs:",
      "  existing:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - name: Write job summary",
      '        run: echo ok >> "$GITHUB_STEP_SUMMARY"',
      "  newly-added:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - run: echo missed",
      "  reusable:",
      "    uses: ./.github/workflows/publish-platform.yml",
      "",
    ].join("\n")

    expect(discoverStepBasedJobs(workflow)).toEqual(["existing", "newly-added"])
  })

  test("#given repository workflows #when inspected #then every step-based job writes a concise Markdown summary", () => {
    const workflowPaths = discoverWorkflowPaths()
    expect(workflowPaths.length).toBeGreaterThan(0)
    let jobCount = 0

    for (const path of workflowPaths) {
      const workflow = readFileSync(path, "utf8")
      for (const job of discoverStepBasedJobs(workflow)) {
        jobCount += 1
        expect(hasSummaryWriter(sliceJob(workflow, job)), `${path} ${job} must write a job summary`).toBe(true)
      }
    }

    expect(jobCount).toBeGreaterThan(0)
  })

  test("#given a privileged publish summary #when it renders dispatch inputs #then raw inputs are passed through env", () => {
    const workflow = readFileSync(".github/workflows/publish-platform.yml", "utf8")
    const summaryStep = sliceWorkflowSectionToEnd(workflow, "      - name: Write job summary")

    expect(summaryStep).toContain("JOB_SUMMARY_DIST_TAG: ${{ inputs.dist_tag || 'latest' }}")
    expect(summaryStep).toContain("\\`$JOB_SUMMARY_DIST_TAG\\`")
    expect(summaryStep).not.toContain("`${{ inputs.dist_tag || 'latest' }}`")
  })

  test(
    "#given summary inputs #when the shared writer runs #then it emits the Markdown contract GitHub renders",
    () => {
      const tempDir = mkdtempSync(join(tmpdir(), "omo-ci-summary-"))
      const summaryPath = join(tempDir, "summary.md")
      writeFileSync(summaryPath, "")

      const result = spawnSync("bash", [".github/scripts/write-job-summary.sh"], {
        cwd: new URL("..", import.meta.url),
        encoding: "utf8",
        env: {
          ...process.env,
          GITHUB_STEP_SUMMARY: summaryPath,
          JOB_SUMMARY_TITLE: "Root CI tests",
          JOB_SUMMARY_STATUS: "success",
          JOB_SUMMARY_DETAILS: "- Runs the Bun test suite\n- Builds vendored MCP packages",
          JOB_SUMMARY_NEXT: "Open failing step logs if this job is red.",
          GITHUB_WORKFLOW: "CI",
          GITHUB_EVENT_NAME: "pull_request",
          GITHUB_REF_NAME: "dev",
          GITHUB_SHA: "1234567890abcdef",
          GITHUB_REPOSITORY: "code-yeongyu/oh-my-openagent",
          GITHUB_RUN_ID: "42",
          GITHUB_RUN_ATTEMPT: "2",
        },
      })

      try {
        expect(result.status, result.stderr).toBe(0)
        const summary = readFileSync(summaryPath, "utf8")

        expect(summary).toContain("## Root CI tests")
        expect(summary).toContain("| Field | Value |")
        expect(summary).toContain("| Result | `success` |")
        expect(summary).toContain("| Workflow | `CI` |")
        expect(summary).toContain("### What this job checks")
        expect(summary).toContain("- Runs the Bun test suite")
        expect(summary).toContain("### If this fails")
        expect(summary).toContain("Open failing step logs if this job is red.")
        expect(summary).toContain(
          "[Open run](https://github.com/code-yeongyu/oh-my-openagent/actions/runs/42/attempts/2)",
        )
      } finally {
        removeTreeSync(tempDir, { maxRetries: 10, retryDelay: 200 })
      }
    },
    WINDOWS_INTEGRATION_TEST_TIMEOUT,
  )
})
