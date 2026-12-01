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
function shell(body: string, artifacts: unknown[] = []) {
  writeFileSync(join(root, "artifacts.json"), JSON.stringify({ artifacts }))
  writeFileSync(
    join(root, "gh"),
    '#!/bin/bash\nfilter=""\nfor ((i = 1; i <= $#; i++)); do j=$((i + 1)); [ "${!i}" = --jq ] && filter="${!j}"; done\njq -r "$filter" "$FAKE_DIR/artifacts.json"\n',
  )
  chmodSync(join(root, "gh"), 0o755)
  const output = join(root, "output")
  writeFileSync(output, "")
  const run = spawnSync("bash", ["-c", `source "${SCRIPT}"\n${body}`], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${root}:${process.env["PATH"]}`, FAKE_DIR: root, GITHUB_OUTPUT: output, RUNNER_TEMP: root },
  })
  return { status: run.status, stdout: run.stdout.trim(), output: readFileSync(output, "utf8") }
}

describe("the release CI run's deciding reds", () => {
  const reds = "test-windows-2 (a)=failure\ntest-linux (remainder-1)=failure\nmacos-combined-1=timed_out\ntest (windows-latest, 2/2)=failure"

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
      shell(`platform_junit_side o/p 9 1 "test-windows-2 (a)"`, [{ id: 5, expired: true, expires_at: "2026-12-14T00:00:00Z" }]).stdout,
    )
    expect(side.problem).toContain("expired at 2026-12-14T00:00:00Z")
  })
})

describe("the accepted pairs", () => {
  posixBashTest("#given the proof's WAIVED lines #then platform_waived lists exactly those pairs", () => {
    const { output } = shell(`record_platform_waived $'WAIVED\\tjob a\\ttest 1\\nnoise\\nWAIVED\\tjob b\\ttest 2'`)
    expect(output).toMatch(/^platform_waived<<(\S+)\n- `job a`: `test 1`\n- `job b`: `test 2`\n\1\n$/)
  })
})
