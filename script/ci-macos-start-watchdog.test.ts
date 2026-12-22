/// <reference types="bun-types" />

// macos-start-watchdog coverage (#16806). Every macOS leg of a ci.yml run outside a pull request must be watched,
// whatever runner label it waits for: CI platform run 49675306944 held the ci-platform concurrency group for about 70
// minutes while two hosted macos-latest legs waited for a runner, and the watchdog was skipped because it ran only for
// instabox-macos; a release's own CI (release-ci/*, forced to instabox-macos by #16569) was excluded outright. Pull
// requests are left out on purpose: their hosted legs queue in the ci-pr-macos-slot-N groups (#16737).
//
// The watchdog's `if:`, its leg count and its label list are evaluated with GitHub's semantics
// (test-support/github-expression.ts); the runner labels come from ci-mode's own output expressions.
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { load } from "js-yaml"
import { evaluate, interpolate } from "../test-support/github-expression"
import { HOSTED_MACOS_START_TIMEOUT_MINUTES } from "../.github/scripts/instabox-start-watch.mjs"
import { REPOSITORY } from "./ci-trusted-runner"

type Json = Record<string, unknown>

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function record(value: unknown, what: string): Json {
  if (!isRecord(value)) throw new Error(`ci.yml: ${what} must be a mapping`)
  return value
}

const jobs = record(
  record(load(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8")), "workflow")["jobs"],
  "jobs",
)
const ciModeOutputs = record(record(jobs["ci-mode"], "ci-mode")["outputs"], "ci-mode outputs")
const watchdog = record(jobs["macos-start-watchdog"], "macos-start-watchdog")
const steps = Array.isArray(watchdog["steps"]) ? watchdog["steps"].filter(isRecord) : []
const watchStep = steps.find((step) => String(step["run"] ?? "").includes("instabox-start-watch.mjs"))
if (watchStep === undefined) throw new Error("macos-start-watchdog must run instabox-start-watch.mjs")
const watchEnv = record(watchStep["env"], "the watch step's env")

const github = (event_name: string, ref: string, extra: Json = {}): Json => ({
  event_name,
  repository: REPOSITORY,
  ref,
  run_id: "1",
  run_attempt: "1",
  event: {},
  ...extra,
})
const devPlatformRun = github("push", "refs/heads/dev")
const releaseCiDispatch = github("workflow_dispatch", `refs/heads/release-ci/${"a".repeat(40)}-1-1`)
const pullRequest = github("pull_request", "refs/pull/7/merge", {
  event: { pull_request: { user: { login: "code-yeongyu" }, head: { repo: { full_name: REPOSITORY } } } },
})

interface Mode {
  readonly fullMatrix: boolean
  readonly macosMatrix: boolean
}
const ALL_OS: Mode = { fullMatrix: true, macosMatrix: true }

// ci-mode's InstaBox macOS spend cap step (#16672, #16742): these cases run under the cap.
const WITHIN_CAP: Json = { macos_cap: { outputs: { within_cap: "true" } } }

function needsFor(context: Json, mode: Mode, vars: Json): Json {
  const runner = (name: string) => evaluate(ciModeOutputs[name], { github: context, vars, steps: WITHIN_CAP })
  return {
    "ci-mode": {
      result: "success",
      outputs: {
        run_heavy: "true",
        full_matrix: String(mode.fullMatrix),
        macos_matrix: String(mode.macosMatrix),
        macos_runner: runner("macos_runner"),
        macos_15_runner: runner("macos_15_runner"),
      },
    },
  }
}

function watchdogFor(context: Json, mode: Mode = ALL_OS, vars: Json = {}) {
  const expression = { github: context, needs: needsFor(context, mode, vars) }
  return {
    runs: Boolean(evaluate(watchdog["if"], expression)),
    expect:
      Number(interpolate(watchEnv["MACOS_LEGS"], expression)) +
      Number(interpolate(watchEnv["PARITY_LEGS"], expression)),
    labels: interpolate(watchEnv["WATCH_LABELS"], expression).split(","),
  }
}

describe("macos-start-watchdog coverage (#16806)", () => {
  test("#given dev's platform run on hosted macOS (OMO_MACOS_RUNNER unset) #then it watches the three combined legs and the darwin parity leg on their hosted labels", () => {
    expect(watchdogFor(devPlatformRun)).toEqual({ runs: true, expect: 4, labels: ["macos-latest", "macos-15"] })
  })

  test("#given a release's own CI dispatch on release-ci/* #then its instabox-macos legs are watched too", () => {
    expect(watchdogFor(releaseCiDispatch)).toEqual({
      runs: true,
      expect: 4,
      labels: ["instabox-macos", "instabox-macos"],
    })
  })

  test("#given OMO_MACOS_RUNNER=instabox-macos on a push #then every leg is watched on instabox-macos", () => {
    const verdict = watchdogFor(devPlatformRun, ALL_OS, { OMO_MACOS_RUNNER: "instabox-macos" })
    expect({ ...verdict, labels: [...new Set(verdict.labels)] }).toEqual({
      runs: true,
      expect: 4,
      labels: ["instabox-macos"],
    })
  })

  test("#given a run with only the Windows legs selected #then only the darwin parity leg is expected", () => {
    expect(watchdogFor(devPlatformRun, { fullMatrix: true, macosMatrix: false })).toMatchObject({
      runs: true,
      expect: 1,
    })
  })

  test("#given a pull request #then the watchdog is skipped, because its hosted legs queue in the PR macOS slots", () => {
    expect(watchdogFor(pullRequest).runs).toBe(false)
  })

  test("#given a run with no macOS leg #then the watchdog is skipped", () => {
    expect(watchdogFor(devPlatformRun, { fullMatrix: false, macosMatrix: false }).runs).toBe(false)
  })

  test("#given both starts wait their full deadline #then the watchdog outlives them (#17721)", () => {
    // native-binary-parity is queued only once macos-combined-3 has ended, so its wait starts after that job's.
    const before = Number(record(jobs["macos-combined-3"], "macos-combined-3")["timeout-minutes"])
    expect(Number(watchdog["timeout-minutes"])).toBeGreaterThanOrEqual(2 * HOSTED_MACOS_START_TIMEOUT_MINUTES + before)
  })

  test("#then the watch step hands the label list to the watcher", () => {
    // Workflow wiring contract: without --labels the watcher falls back to instabox-macos only.
    expect(String(watchStep["run"])).toMatch(/instabox-start-watch\.mjs [^\n]*--labels="\$WATCH_LABELS"/)
  })
})
