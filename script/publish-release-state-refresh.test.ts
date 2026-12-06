/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { hermeticBashEnv, POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"

/**
 * Release contract (#15513): while a pinned release waits for its release-state PR, `dev` keeps moving. A PR that turns
 * conflicting, or whose checks fail after `dev` moved past the base its landing was regenerated on, is stale, not broken:
 * the step disarms it and asks for one more regeneration (bounded by the rounds the job declares), and only the last
 * round refuses. A failing check on an unmoved base is still the PR's own failure and refuses at once. Executes the
 * shipped step from its gh helpers on, with `gh` and `sleep` stubbed.
 */

type Step = { id?: string; name?: string; if?: string; run?: string; env?: Record<string, string> }
const workflow = Bun.YAML.parse(
  readFileSync(new URL("../.github/workflows/publish.yml", import.meta.url), "utf8").replace(/\r\n/g, "\n"),
) as { jobs: Record<string, { outputs: Record<string, string>; steps: Step[] }> }
const job = workflow.jobs["prepare-release-state"]
if (!job) throw new Error("publish.yml has no prepare-release-state job")
const publishSteps = job.steps.filter((step) => /^publish_state(?:_r\d+)?$/.test(step.id ?? ""))

function stepFromHelpers(): string {
  const run = publishSteps[0]?.run
  if (!run) throw new Error("prepare-release-state has no publish_state step")
  const start = run.indexOf("retry_gh() {")
  if (start < 0) throw new Error("the step defines no retry_gh helper")
  return `set -euo pipefail\nBASE_REF="\${RELEASE_REF:-dev}"\n${run.slice(start)}`
}

const GH_STUB = [
  "gh() {",
  '  printf "%s\\n" "$*" >> "$GH_CALLS"',
  '  local filter="" previous="" argument',
  '  for argument in "$@"; do [ "$previous" = --jq ] && filter="$argument"; previous="$argument"; done',
  '  case "$*" in',
  '    "pr list "*) printf "77\\n" ;;',
  '    "pr merge 77 --merge --auto"*) touch "$STATE/armed" ;;',
  '    "pr merge 77 --disable-auto"*) rm -f "$STATE/armed" ;;',
  '    "pr view 77 --json autoMergeRequest"*) if [ -e "$STATE/armed" ]; then echo true; else echo false; fi ;;',
  '    "pr view 77 --json state,autoMergeRequest"*) printf \'{"state":"OPEN","autoMergeRequest":%s}\' "$([ -e "$STATE/armed" ] && echo "{}" || echo null)" | jq -r "$filter" ;;',
  '    "pr view 77 --json state"*) echo OPEN ;;',
  '    "pr view 77 --json mergeable"*) if [ -n "$CONFLICTING" ]; then echo CONFLICTING; else echo MERGEABLE; fi ;;',
  '    "pr view 77 --json statusCheckRollup"*) printf \'{"statusCheckRollup":[{"name":"senpi-bundle-check","conclusion":"%s"}]}\' "$CHECK" | jq -r "$filter" ;;',
  '    "pr view 77 --json url,statusCheckRollup"*) echo "{}" ;;',
  '    "api repos/code-yeongyu/oh-my-openagent/branches/dev "*) echo "$DEV_HEAD" ;;',
  "    *) return 1 ;;",
  "  esac",
  "}",
  "sleep() { :; }",
  "",
].join("\n")

const BUILT_ON = "1111111111111111111111111111111111111111"
const MOVED = "2222222222222222222222222222222222222222"

interface Case {
  readonly check?: "FAILURE" | "SUCCESS"
  readonly conflicting?: boolean
  readonly devHead?: string
  readonly refreshAllowed?: boolean
}

const scratch: string[] = []
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function run(input: Case) {
  const root = mkdtempSync(join(tmpdir(), "publish-refresh-"))
  scratch.push(root)
  const script = join(root, "step.sh")
  writeFileSync(script, GH_STUB + stepFromHelpers())
  const ghCalls = join(root, "gh-calls")
  const output = join(root, "output")
  writeFileSync(ghCalls, "")
  writeFileSync(output, "")
  const result = spawnSync("bash", [script], {
    cwd: root,
    encoding: "utf8",
    timeout: 30_000,
    env: hermeticBashEnv(join(root, "tmp"), {
      GH_CALLS: ghCalls,
      STATE: root,
      CHECK: input.check ?? "FAILURE",
      CONFLICTING: input.conflicting ? "1" : "",
      DEV_HEAD: input.devHead ?? MOVED,
      LANDING_BASE: BUILT_ON,
      REFRESH_ALLOWED: input.refreshAllowed === false ? "false" : "true",
      SOURCE_SHA: "0123456789abcdef0123456789abcdef01234567",
      RELEASE_BRANCH: "release/v9.9.9-source-state",
      RELEASE_REF: "dev",
      RELEASE_STATE_MERGE_WAIT_ATTEMPTS: "3",
      VERSION: "9.9.9",
      GITHUB_OUTPUT: output,
      GITHUB_REPOSITORY: "code-yeongyu/oh-my-openagent",
    }),
  })
  if (result.error) throw result.error
  return {
    status: result.status ?? -1,
    output: `${result.stdout}${result.stderr}`,
    outputs: readFileSync(output, "utf8"),
    armed: spawnSync("test", ["-e", join(root, "armed")]).status === 0,
  }
}

describe("publish.yml release-state refresh while waiting (#15513)", () => {
  test.skipIf(POSIX_WORKFLOW_ONLY)(
    "#when a check fails after dev moved past the landing's base #then the PR is disarmed and regenerated, not refused",
    () => {
      const result = run({ check: "FAILURE" })
      expect(result.status, result.output).toBe(0)
      expect(result.outputs).toContain("refresh=true\n")
      expect(result.outputs).not.toContain("release_sha=")
      expect(result.armed).toBe(false)
    },
  )

  test.skipIf(POSIX_WORKFLOW_ONLY)(
    "#when the PR turns conflicting after dev moved #then it is regenerated, not refused",
    () => {
      const result = run({ check: "SUCCESS", conflicting: true })
      expect(result.status, result.output).toBe(0)
      expect(result.outputs).toContain("refresh=true\n")
      expect(result.armed).toBe(false)
    },
  )

  test.skipIf(POSIX_WORKFLOW_ONLY)(
    "#when a check fails on the base the landing was built on #then it is the PR's own failure and refuses",
    () => {
      const result = run({ check: "FAILURE", devHead: BUILT_ON })
      expect(result.status).not.toBe(0)
      expect(result.output).toContain("Release-state PR #77 has failing checks; refusing to publish npm packages.")
      expect(result.outputs).not.toContain("refresh=true")
      expect(result.armed).toBe(false)
    },
  )

  test.skipIf(POSIX_WORKFLOW_ONLY)(
    "#when the last round goes stale again #then it refuses and names the moving base",
    () => {
      const result = run({ check: "FAILURE", refreshAllowed: false })
      expect(result.status).not.toBe(0)
      expect(result.output).toContain("went stale again")
      expect(result.outputs).not.toContain("refresh=true")
      expect(result.armed).toBe(false)
    },
  )

  test("#then the job declares a bounded chain of refresh rounds that ends in a refusing round", () => {
    expect(publishSteps.length).toBeGreaterThanOrEqual(2)
    const allowed = publishSteps.map((step) => step.env?.REFRESH_ALLOWED ?? "")
    expect(allowed.at(-1)).toBe("false")
    expect(allowed.slice(0, -1).every((value) => value === "true")).toBe(true)
    const repeats = (step: Step | undefined) => /select\(\.id == "([a-z_]+)"\)/.exec(step?.run ?? "")?.[1]
    for (const [index, step] of publishSteps.entries()) {
      expect(job.outputs.release_sha).toContain(`steps.${step.id}.outputs.release_sha`)
      if (index === 0) continue
      const previous = publishSteps[index - 1]?.id ?? ""
      const landing = job.steps[job.steps.indexOf(step) - 1]
      expect(repeats(step)).toBe("publish_state")
      expect(repeats(landing)).toBe("landing")
      expect(landing?.if).toContain(`steps.${previous}.outputs.refresh == 'true'`)
      expect(step.if).toContain(`steps.${previous}.outputs.refresh == 'true'`)
    }
  })
})
