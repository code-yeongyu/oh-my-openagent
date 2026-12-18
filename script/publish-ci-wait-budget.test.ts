/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { removeTreeSync } from "../test-support/remove-tree"
import { POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"

/**
 * Release contract (#16603): the gate in publish.yml waits for CI at the release's commit for as long as recent CI
 * really took, and when it does give up it names every run and job it was still waiting for, on the stamp path and on
 * the push path (where ci-platform.yml's run decides). 5.1.107's gate gave up 21 minutes before its stamp CI went
 * green. Executes the shipped gate functions against a stubbed `gh` and a fake clock that `sleep` moves.
 */

const REPO = "code-yeongyu/oh-my-openagent"
const SHA = "26adc49195ea7f9da19f11dce4330d205cccd1bc"
const STEP = "Require successful CI for prepared release source"
const SCRIPTS = new URL("../.github/scripts/", import.meta.url).pathname
const MINUTE = 60
const START = 1765484348
const SPAWN_TIMEOUT_MS = 4_500

interface Workflow {
  readonly jobs: Record<string, { readonly steps: Array<{ name?: string; run?: string }> }>
}

const publish = Bun.YAML.parse(
  readFileSync(new URL("../.github/workflows/publish.yml", import.meta.url), "utf8").replace(/\r\n/g, "\n"),
) as Workflow

/** The gate's functions, from `retry_gh` through `wait_for_ci`, exactly as the step defines them. */
function gateFunctions(): string {
  const run = publish.jobs["gate-reuse"]?.steps.find((step) => step.name === STEP)?.run
  if (!run) throw new Error(`gate-reuse has no step named ${STEP}`)
  const start = run.indexOf("retry_gh() {")
  const end = run.indexOf("# The push proof is dispatch code")
  if (start < 0 || end < start) throw new Error("the gate step no longer defines retry_gh before wait_for_ci")
  return run.slice(start, end).replaceAll("${{ github.repository }}", REPO)
}

/** The helper files the step sources before its functions run. */
function sourcedHelpers(): string {
  const run = publish.jobs["gate-reuse"]?.steps.find((step) => step.name === STEP)?.run ?? ""
  return [...run.matchAll(/^\s*source \.github\/scripts\/(release-ci-[a-z-]+\.sh)$/gm)]
    .map((match) => `source ${JSON.stringify(`${SCRIPTS}${match[1]}`)}`)
    .join("\n")
}

// CLOCK holds the fake epoch; `sleep N` advances it by N x SLEEP_SCALE, so a 15 s poll is 5 simulated minutes. GREEN_RUNS: the recent green runs as JSON (greenRuns); HISTORY=unreadable fails that listing. ci.yml run 48868093135 (the stamp's)
// or, on the push path, push run 111 and ci-platform.yml run 222 at SHA: each in_progress until CI_DONE_AT, run 111 is
// already green. Pending jobs: one per running run, plus one finished job that must never be named.
const STUBS = [
  'date() { if [ "${1:-}" = +%s ]; then cat "$CLOCK"; else command date "$@"; fi; }',
  'sleep() { echo $(( $(cat "$CLOCK") + ${1%%.*} * SLEEP_SCALE )) > "$CLOCK"; }',
  'running() { [ "$(cat "$CLOCK")" -lt "$CI_DONE_AT" ]; }',
  'state() { if running; then echo \'"status":"in_progress","conclusion":null\'; else echo \'"status":"completed","conclusion":"success"\'; fi; }',
  "gh() {",
  '  local filter="" previous="" argument',
  '  for argument in "$@"; do [ "$previous" = --jq ] && filter="$argument"; previous="$argument"; done',
  '  case "$*" in',
  '    *"/actions/workflows/ci.yml "*) echo \'{"id":11}\' | jq -r "${filter:-.}" ;;',
  '    *"actions/runs/333/jobs"*) echo \'{"jobs":[{"name":"test (macos-latest, 2/2)","status":"in_progress","conclusion":null},{"name":"lint","status":"completed","conclusion":"success"}]}\' | jq -r "${filter:-.}" ;;',
  '    *"actions/runs/333 "*) printf \'{"id":333,"workflow_id":11,"run_attempt":1,"head_sha":"%s","event":"workflow_dispatch","head_branch":"%s","actor":{"login":"%s"},"triggering_actor":{"login":"%s"},"created_at":"2026-12-11T20:22:22Z","status":"in_progress","conclusion":null}\' "$SHA" "$RELEASE_CI_REF" "$RUN_ACTOR" "$RUN_TRIGGERING_ACTOR" | jq -r "${filter:-.}" ;;',
  '    *"ci.yml/runs "*"status=success"*)',
  '      [ "${HISTORY:-}" = unreadable ] && return 1',
  '      printf \'%s\' "$GREEN_RUNS" | jq -r "${filter:-.}" ;;',
  '    *"ci-platform.yml/runs "*)',
  '      if [ "$GATE_PATH" = push ]; then',
  '        printf \'{"workflow_runs":[{"id":222,"run_attempt":1,"event":"push","path":".github/workflows/ci-platform.yml","head_sha":"%s",%s,"created_at":"2026-12-11T20:22:30Z","html_url":"u"}]}\' "$SHA" "$(state)" | jq -r "${filter:-.}"',
  '      else echo \'{"workflow_runs":[]}\' | jq -r "${filter:-.}"; fi ;;',
  '    *"ci.yml/runs "*)',
  '      if [ "$GATE_PATH" = owned ]; then echo \'{"workflow_runs":[]}\' | jq -r "${filter:-.}"',
  '      elif [ "$GATE_PATH" = push ]; then',
  '        printf \'{"workflow_runs":[{"id":111,"run_attempt":1,"event":"push","path":".github/workflows/ci.yml","head_sha":"%s","status":"completed","conclusion":"success","created_at":"2026-12-11T20:22:22Z","html_url":"u"}]}\' "$SHA" | jq -r "${filter:-.}"',
  "      else",
  '        printf \'{"workflow_runs":[{"id":48868093135,"event":"pull_request","path":".github/workflows/ci.yml","head_sha":"%s",%s,"created_at":"2026-12-11T20:22:22Z","html_url":"u"}]}\' "$SHA" "$(state)" | jq -r "${filter:-.}"',
  "      fi ;;",
  '    *"actions/runs/48868093135/jobs"*) echo \'{"jobs":[{"name":"test (macos-latest, 1/2)","status":"in_progress"},{"name":"senpi-eq","status":"completed"}]}\' | jq -r "${filter:-.}" ;;',
  '    *"actions/runs/222/jobs"*) echo \'{"jobs":[{"name":"platform / test (windows-latest, 2/2)","status":"queued"},{"name":"platform / senpi-eq","status":"completed"}]}\' | jq -r "${filter:-.}" ;;',
  "    *) return 1 ;;",
  "  esac",
  "}",
  "",
].join("\n")

/** Recent green runs, both timestamps from one epoch; built here so no shell date flavour (GNU or BSD) is involved. */
function greenRuns(durations: readonly number[]): string {
  const start = Date.UTC(2025, 11, 1)
  const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z")
  return JSON.stringify({
    workflow_runs: durations.map((seconds) => ({
      run_started_at: iso(start),
      updated_at: iso(start + seconds * 1000),
    })),
  })
}

const scratch: string[] = []

interface Gate {
  readonly call: string
  readonly path?: "stamp" | "push" | "owned"
  readonly ciDoneAfter?: number
  readonly greenDurations?: readonly number[]
  readonly history?: "unreadable"
  /** Who dispatched the release's own run 333 (`actor`) and who started its latest attempt (`triggering_actor`). */
  readonly runActor?: string
  readonly runTriggeringActor?: string
}

function runGate(gate: Gate): { status: number; output: string } {
  const root = mkdtempSync(join(tmpdir(), "publish-ci-wait-"))
  scratch.push(root)
  writeFileSync(join(root, "clock"), String(START))
  // macOS runners ship BSD date, which has no -d: put a BSD-like date first so Linux catches a GNU-only call too.
  const bin = join(root, "bin")
  mkdirSync(bin)
  writeFileSync(
    join(bin, "date"),
    '#!/bin/sh\nfor a in "$@"; do case "$a" in -d|--date*) echo "date: illegal option -- d" >&2; exit 1 ;; esac; done\nexec /bin/date "$@"\n',
    { mode: 0o755 },
  )
  const script = join(root, "gate.sh")
  const proof = `source ${JSON.stringify(`${SCRIPTS}release-push-proof.sh`)}\n`
  writeFileSync(script, `${STUBS}${sourcedHelpers()}\n${proof}${gateFunctions()}\n${gate.call}\n`)
  // The step runs under `set -euo pipefail`; -u keeps an unset or empty-array expansion fatal here too (#16650).
  const result = spawnSync("bash", ["-euo", "pipefail", script], {
    encoding: "utf8",
    timeout: SPAWN_TIMEOUT_MS,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      CLOCK: join(root, "clock"),
      SLEEP_SCALE: "20",
      CI_DONE_AT: String(START + (gate.ciDoneAfter ?? 10 * 24 * 60 * MINUTE)),
      GREEN_RUNS: greenRuns(gate.greenDurations ?? []),
      HISTORY: gate.history ?? "",
      GATE_PATH: gate.path ?? "stamp",
      SHA,
      REPOSITORY: REPO,
      SOURCE_SHA: gate.path === "owned" ? SHA : "",
      PREPARED_RELEASE_SHA: gate.path === "owned" ? "" : SHA,
      RELEASE_CI_RUN: gate.path === "owned" ? "333" : "",
      RELEASE_CI_REF: gate.path === "owned" ? `release-ci/${SHA}-900-1` : "",
      RUN_ACTOR: gate.runActor ?? "github-actions[bot]",
      RUN_TRIGGERING_ACTOR: gate.runTriggeringActor ?? "github-actions[bot]",
    },
  })
  if (result.error) throw result.error
  return { status: result.status ?? -1, output: `${result.stdout}${result.stderr}` }
}

function budgetMinutes(gate: Omit<Gate, "call">): number {
  const result = runGate({ ...gate, call: 'echo "BUDGET=$(release_ci_wait_budget "$REPOSITORY")"' })
  const match = /BUDGET=(\d+)/.exec(result.output)
  if (result.status !== 0 || !match?.[1]) throw new Error(`release_ci_wait_budget failed: ${result.output}`)
  return Number(match[1]) / MINUTE
}

describe.skipIf(POSIX_WORKFLOW_ONLY)("publish.yml gate wait budget (#16603)", () => {
  afterEach(() => {
    for (const dir of scratch.splice(0)) removeTreeSync(dir, { maxRetries: 10, retryDelay: 200 })
  })

  test("#given 5.1.107's stamp CI took 69 minutes and recent green runs took 62-75 #when the gate waits #then it waits their p90 plus half and outlasts the run", () => {
    // given: the gate started 16m46s into the stamp CI (20:39:08Z); that CI went green at 21:31:42Z
    const greenDurations = [62, 64, 66, 67, 68, 69, 70, 71, 72, 75].map((m) => m * MINUTE)

    // when
    const result = runGate({ call: 'wait_for_ci "$SHA"', ciDoneAfter: 52 * MINUTE + 34, greenDurations })

    // then: p90 of those ten runs is 72 minutes, so the gate waits 108
    expect(result.output).toContain("Waiting up to 108 minutes for successful CI")
    expect(result.status, result.output).toBe(0)
    expect(result.output).toContain("CI workflow run 48868093135 succeeded")
  })

  test.each([
    ["recent green runs were short", { greenDurations: [20 * MINUTE, 25 * MINUTE] }, 90],
    ["recent green runs were very long", { greenDurations: [200 * MINUTE, 210 * MINUTE] }, 240],
    ["the run history cannot be read", { history: "unreadable" as const }, 240],
    ["no green run is on record", { greenDurations: [] }, 240],
  ] as const)("#given %s #then the budget is %d minutes", (_name, gate, minutes) => {
    expect(budgetMinutes(gate)).toBe(minutes)
  })

  test("#given the stamp CI never finishes #when the gate gives up #then it names the pending run and its unfinished jobs", () => {
    // when
    const result = runGate({ call: 'wait_for_ci "$SHA"', greenDurations: [20 * MINUTE] })

    // then
    expect(result.status).not.toBe(0)
    expect(result.output).toContain("Timed out waiting for successful CI")
    expect(result.output).toContain("48868093135")
    expect(result.output).toContain("test (macos-latest, 1/2)")
    expect(result.output).not.toContain("senpi-eq")
  })

  test("#given a green ci.yml push run and a ci-platform.yml run that never finishes #when the push gate gives up #then it names the platform run and its unfinished jobs", () => {
    // when
    const result = runGate({ call: 'wait_for_ci "$SHA" push', path: "push", greenDurations: [20 * MINUTE] })

    // then
    expect(result.status).not.toBe(0)
    expect(result.output).toContain("Timed out waiting for successful CI")
    expect(result.output).toContain("CI run 222")
    expect(result.output).toContain("platform / test (windows-latest, 2/2)")
    expect(result.output).not.toContain("platform / senpi-eq")
    expect(result.output).not.toContain("No CI run at")
  })

  test("#given the release's own dispatched CI run is the only run still in progress #when the push gate gives up #then it names that run and its unfinished jobs", () => {
    // when
    const result = runGate({ call: 'wait_for_ci "$SHA" push', path: "owned", greenDurations: [20 * MINUTE] })

    // then
    expect(result.output).toContain("Waiting for the release's own CI run 333")
    expect(result.status).not.toBe(0)
    expect(result.output).toContain("Timed out waiting for successful CI")
    expect(result.output).toContain("CI run 333")
    expect(result.output).toContain("test (macos-latest, 2/2)")
    expect(result.output).not.toContain("No CI run at")
  })

  // Release contract (5.1.143): rerunning a failed job of the release's own run makes the person who reran it the run's
  // triggering_actor; the run is still the one this release dispatched, so the gate keeps judging it.
  test("#given a maintainer reran a job of the release's own CI run #when the gate checks the run #then it still waits on it", () => {
    // when
    const result = runGate({
      call: 'wait_for_ci "$SHA" push',
      path: "owned",
      greenDurations: [20 * MINUTE],
      runTriggeringActor: "maint",
    })

    // then
    expect(result.output).toContain("Waiting for the release's own CI run 333")
    expect(result.output).not.toContain("is not a run this release dispatched")
  })

  test.each([
    ["a person dispatched it", "maint", "maint"],
    ["a person dispatched it and the workflow token reran it", "maint", "github-actions[bot]"],
  ] as const)(
    "#given %s #when the gate checks the release's own CI run #then it refuses the run",
    (_name, actor, triggering) => {
      // when
      const result = runGate({
        call: 'wait_for_ci "$SHA" push',
        path: "owned",
        greenDurations: [20 * MINUTE],
        runActor: actor,
        runTriggeringActor: triggering,
      })

      // then
      expect(result.status).not.toBe(0)
      expect(result.output).toContain("CI run 333 is not a run this release dispatched")
      expect(result.output).not.toContain("Waiting for the release's own CI run 333")
    },
  )
})
