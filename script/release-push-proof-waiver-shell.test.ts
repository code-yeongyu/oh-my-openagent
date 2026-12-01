/// <reference types="bun-types" />

// Release contract (#15970): the dispatch-side shell around the push proof. While a platform waiver is admitted, only a
// non-waivable red decides the release before the run ends; a missing or expired JUnit artifact reaches the proof as a
// precise problem, never as a failure; and the record lists exactly the pairs the proof accepted.
import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const posixBashTest = test.skipIf(process.platform === "win32" || spawnSync("bash", ["-c", "exit 0"]).status !== 0)
const root = mkdtempSync(join(tmpdir(), "release-proof-shell-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const SCRIPT = new URL("../.github/scripts/release-push-proof.sh", import.meta.url).pathname

// Runs `body` with release-push-proof.sh sourced; a fake gh answers the artifact list with `artifacts`.
function shell(body: string, artifacts: unknown[] = [], jobLog?: string) {
  writeFileSync(join(root, "artifacts.json"), JSON.stringify({ artifacts }))
  rmSync(join(root, "job.log"), { force: true })
  if (jobLog !== undefined) writeFileSync(join(root, "job.log"), jobLog)
  writeFileSync(
    join(root, "gh"),
    [
      "#!/bin/bash",
      'filter=""',
      'for ((i = 1; i <= $#; i++)); do j=$((i + 1)); [ "${!i}" = --jq ] && filter="${!j}"; done',
      'case "$*" in',
      '  */logs*) [ -f "$FAKE_DIR/job.log" ] || { echo "HTTP 410: logs expired" >&2; exit 1; }; cat "$FAKE_DIR/job.log" ;;',
      '  *) jq -r "$filter" "$FAKE_DIR/artifacts.json" ;;',
      "esac",
      "",
    ].join("\n"),
  )
  chmodSync(join(root, "gh"), 0o755)
  const output = join(root, "output")
  writeFileSync(output, "")
  const run = spawnSync("bash", ["-c", `source "${SCRIPT}"\n${body}`], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${root}:${process.env["PATH"]}`,
      FAKE_DIR: root,
      GITHUB_OUTPUT: output,
      RUNNER_TEMP: root,
    },
  })
  return { status: run.status, stdout: run.stdout.trim(), output: readFileSync(output, "utf8") }
}

describe("the release CI run's deciding reds", () => {
  const reds =
    "test-windows-2 (a)=failure\ntest-linux (remainder-1)=failure\nmacos-combined-1=timed_out\ntest (windows-latest, 2/2)=failure"

  posixBashTest("#given no waiver #then every red decides", () => {
    expect(shell(`release_ci_deciding_reds "${reds}"`).stdout).toBe(reds.replaceAll("\n", ", "))
  })

  posixBashTest("#given an admitted waiver #then only Linux reds and non-failure conclusions still decide", () => {
    expect(shell(`release_ci_deciding_reds "${reds}" '{"pairs":[]}'`).stdout).toBe(
      "test-linux (remainder-1)=failure, macos-combined-1=timed_out",
    )
  })
})

describe("a platform job's JUnit evidence", () => {
  posixBashTest("#given no artifact of that name #then the side is a problem naming it", () => {
    const side = JSON.parse(shell(`platform_junit_side o/p 9 1 "test-windows-2 (a)"`).stdout)
    expect(side).toEqual({ problem: "has no artifact windows-root-test-telemetry-9-1-shard-2a for test-windows-2 (a)" })
  })

  posixBashTest("#given an expired artifact #then the side is a problem with its expiry", () => {
    const side = JSON.parse(
      shell(`platform_junit_side o/p 9 1 "test-windows-2 (a)"`, [
        { id: 5, expired: true, expires_at: "2026-12-14T00:00:00Z" },
      ]).stdout,
    )
    expect(side.problem).toContain("expired at 2026-12-14T00:00:00Z")
  })
})

describe("a platform job's log", () => {
  posixBashTest("#given an unreadable log #then the side is a problem with the reason, never a clean log", () => {
    expect(JSON.parse(shell("platform_job_log o/p 7").stdout)).toEqual({
      problem: "cannot read the job log of job 7: HTTP 410: logs expired",
    })
  })

  posixBashTest("#given a log #then its bun summaries are read", () => {
    const log = "2026-12-01T00:00:00Z ##[group]Run bun test\n 1 fail\n 1 error\nRan 4 tests across 2 files.\n"
    expect(JSON.parse(shell("platform_job_log o/p 7", [], log).stdout)).toEqual({
      steps: [{ step: "Run bun test", blocks: [{ ran: 4, files: 2, fail: 1, errors: 1 }] }],
    })
  })
})

describe("the evidence object", () => {
  // The argv limit once broke this path: each side carries every test file's name.
  posixBashTest(
    "#given multi-megabyte sides #then the evidence is complete JSON with both sides and their logs",
    () => {
      const { stdout, status } = shell(
        [
          'platform_junit_side() { printf \'{"reports": [{"name": "r", "files": ["%s"]}]}\' "$(head -c 3000000 /dev/zero | tr "\\0" a)"; }',
          "platform_job_log() { echo '{\"steps\": []}'; }",
          "gh() { echo 1; }",
          'jobs="$RUNNER_TEMP/jobs.json"; echo \'[{"jobs": [{"name": "test-windows-2 (a)", "id": 5}]}]\' > "$jobs"',
          'platform_waiver_evidence o/p 9 1 \'{"baseRun": "7", "pairs": [{"job": "test-windows-2 (a)", "test": "t"}]}\' "$jobs" | jq -c \'.["test-windows-2 (a)"] | [(.release.reports[0].files[0] | length), (.base.log.steps | length)]\'',
        ].join("\n"),
      )
      expect(status).toBe(0)
      expect(stdout).toBe("[3000000,0]")
    },
  )
})

describe("the accepted pairs", () => {
  posixBashTest(
    "#given the proof's WAIVED and SUMMARY lines #then platform_waived lists those pairs and the numbers checked",
    () => {
      const { output } = shell(
        `record_platform_waived $'WAIVED\\tjob a\\ttest 1\\nnoise\\nWAIVED\\tjob b\\ttest 2\\nSUMMARY\\tjob a\\trelease CI r.xml: Ran 4 tests across 2 files, 1 fail, 0 error(s)'`,
      )
      expect(output).toMatch(
        /^platform_waived<<(\S+)\n- `job a`: `test 1`\n- `job b`: `test 2`\n {2}- bun summary checked for `job a`: release CI r\.xml: Ran 4 tests across 2 files, 1 fail, 0 error\(s\)\n\1\n$/,
      )
    },
  )
})
