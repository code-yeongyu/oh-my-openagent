/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { removeTreeSync } from "../test-support/remove-tree"
import { POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"

/**
 * Release contract (#16603): the gate in publish.yml waits for CI at the release's commit for as long as that CI
 * really takes, and when it does give up it names what it was waiting for. 5.1.107's gate gave up 21 minutes before
 * its stamp CI went green. Executes the shipped wait_for_ci against a stubbed `gh` and a fake clock that `sleep` moves.
 */

const REPO = "code-yeongyu/oh-my-openagent"
const SHA = "26adc49195ea7f9da19f11dce4330d205cccd1bc"
const STEP = "Require successful CI for prepared release source"
const WAIT_HELPER = new URL("../.github/scripts/release-ci-wait.sh", import.meta.url).pathname
const MINUTE = 60
const TEST_TIMEOUT_MS = 60_000

interface Workflow {
  readonly jobs: Record<string, { readonly steps: Array<{ name?: string; run?: string }> }>
}

const publish = Bun.YAML.parse(
  readFileSync(new URL("../.github/workflows/publish.yml", import.meta.url), "utf8").replace(/\r\n/g, "\n"),
) as Workflow

/** The gate's helper functions, from `retry_gh` through `wait_for_ci`, exactly as the step defines them. */
function gateFunctions(): string {
  const run = publish.jobs["gate-reuse"]?.steps.find((step) => step.name === STEP)?.run
  if (!run) throw new Error(`gate-reuse has no step named ${STEP}`)
  const start = run.indexOf("retry_gh() {")
  const end = run.indexOf("# The push proof is dispatch code")
  if (start < 0 || end < start) throw new Error("the gate step no longer defines retry_gh before wait_for_ci")
  return run.slice(start, end).replaceAll("${{ github.repository }}", REPO)
}

// CLOCK holds the fake epoch; `sleep N` advances it. The CI run at SHA (id 48868093135) stays in_progress until the
// clock passes CI_DONE_AT, then lists completed/success. GREEN_DURATIONS: one wall time in seconds per recent green run.
const STUBS = [
  'date() { if [ "${1:-}" = +%s ]; then cat "$CLOCK"; else command date "$@"; fi; }',
  'sleep() { echo $(( $(cat "$CLOCK") + ${1%%.*} )) > "$CLOCK"; }',
  "gh() {",
  '  local filter="" previous="" argument',
  '  for argument in "$@"; do [ "$previous" = --jq ] && filter="$argument"; previous="$argument"; done',
  '  case "$*" in',
  '    *"ci.yml/runs "*"status=success"*)',
  '      local runs="" d',
  '      for d in $GREEN_DURATIONS; do runs="${runs:+$runs,}{\\"run_started_at\\":\\"2026-12-01T00:00:00Z\\",\\"updated_at\\":\\"$(command date -u -d "@$(( 1764547200 + d ))" +%Y-%m-%dT%H:%M:%SZ)\\"}"; done',
  '      printf \'{"workflow_runs":[%s]}\' "$runs" | jq -r "${filter:-.}" ;;',
  '    *"ci.yml/runs "*)',
  '      if [ "$(cat "$CLOCK")" -ge "$CI_DONE_AT" ]; then s=completed c=success; else s=in_progress c=null; fi',
  `      printf '{"workflow_runs":[{"id":48868093135,"head_sha":"${SHA}","status":"%s","conclusion":%s,"created_at":"2026-12-11T20:22:22Z","html_url":"u"}]}' "$s" "$([ "$c" = null ] && echo null || echo "\\"$c\\"")" | jq -r "\${filter:-.}" ;;`,
  '    *"actions/runs/48868093135/jobs"*) echo \'{"jobs":[{"name":"test (macos-latest, 1/2)","status":"in_progress"},{"name":"senpi-eq","status":"completed"}]}\' | jq -r "${filter:-.}" ;;',
  "    *) return 1 ;;",
  "  esac",
  "}",
  "",
].join("\n")

const scratch: string[] = []

function waitForCi(input: { ciDoneAfter: number; greenDurations: readonly number[] }): {
  status: number
  output: string
} {
  const root = mkdtempSync(join(tmpdir(), "publish-ci-wait-"))
  scratch.push(root)
  writeFileSync(join(root, "clock"), "1765484348")
  const helper = existsSync(WAIT_HELPER) ? `source ${JSON.stringify(WAIT_HELPER)}\n` : ""
  const script = join(root, "gate.sh")
  writeFileSync(script, `${STUBS}${helper}${gateFunctions()}\nwait_for_ci "$SHA"\n`)
  const result = spawnSync("bash", ["-eo", "pipefail", script], {
    encoding: "utf8",
    timeout: TEST_TIMEOUT_MS - 1_000,
    env: {
      ...process.env,
      CLOCK: join(root, "clock"),
      CI_DONE_AT: String(1765484348 + input.ciDoneAfter),
      GREEN_DURATIONS: input.greenDurations.join(" "),
      SHA,
      REPOSITORY: REPO,
      SOURCE_SHA: "",
      PREPARED_RELEASE_SHA: SHA,
    },
  })
  if (result.error) throw result.error
  return { status: result.status ?? -1, output: `${result.stdout}${result.stderr}` }
}

describe.skipIf(POSIX_WORKFLOW_ONLY)("publish.yml gate wait budget (#16603)", () => {
  afterEach(() => {
    for (const dir of scratch.splice(0)) removeTreeSync(dir, { maxRetries: 10, retryDelay: 200 })
  })

  test(
    "#given 5.1.107's stamp CI took 69 minutes and recent green runs take about that long #when the gate waits #then it outlasts the run and passes",
    () => {
      // given: the gate started 16m46s into the stamp CI (20:39:08Z); that CI went green at 21:31:42Z
      const ciDoneAfter = 52 * MINUTE + 34
      const greenDurations = [62, 64, 66, 67, 68, 69, 70, 71, 72, 75].map((m) => m * MINUTE)

      // when
      const result = waitForCi({ ciDoneAfter, greenDurations })

      // then
      expect(result.output).not.toContain("Timed out waiting")
      expect(result.status, result.output).toBe(0)
      expect(result.output).toContain("CI workflow run 48868093135 succeeded")
    },
    TEST_TIMEOUT_MS,
  )

  test(
    "#given the stamp CI never finishes #when the gate gives up #then it names the pending run and jobs",
    () => {
      // given
      const greenDurations = [70 * MINUTE]

      // when
      const result = waitForCi({ ciDoneAfter: 10 * 24 * 60 * MINUTE, greenDurations })

      // then
      expect(result.status).not.toBe(0)
      expect(result.output).toContain("Timed out waiting for successful CI")
      expect(result.output).toContain("48868093135")
      expect(result.output).toContain("test (macos-latest, 1/2)")
      expect(result.output).not.toContain("senpi-eq")
    },
    TEST_TIMEOUT_MS,
  )
})
