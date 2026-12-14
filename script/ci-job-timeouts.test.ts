/// <reference types="bun-types" />

// Hung-job bounds (#16412). A job without `timeout-minutes` waits GitHub's 360-minute default when one of its steps hangs,
// and a stalled download has no client-side limit unless one is configured: in dev push run 49275308210 a submodule
// fetch sat on a dead connection for 10 minutes and an `npm ci` until its job timed out. So:
//
// 1. every job that runs steps declares `timeout-minutes` (measured p95 plus a margin, written next to the job);
// 2. every workflow that installs dependencies sets the stall limits at workflow level, so git and npm give up on a
//    stalled transfer within a minute and their own retries run.
//
// RELEASE_PENDING is the shrink-only list of release workflows still to be bounded (the release tail PR empties it).

import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"

type Json = Record<string, unknown>

const DIR = new URL("../.github/workflows/", import.meta.url)
const MAX_MINUTES = 360

const STALL_ENV: Readonly<Record<string, string>> = {
  GIT_HTTP_LOW_SPEED_LIMIT: "1000",
  GIT_HTTP_LOW_SPEED_TIME: "60",
  npm_config_fetch_timeout: "60000",
  npm_config_fetch_retries: "3",
}

const INSTALLS = /\b(?:bun|npm|pnpm|yarn)\s+(?:install|ci)\b|\bgit\s+submodule\b/

type Gap = "timeouts" | "stall-env"
const RELEASE_TAIL = "release tail (#16412): bounded with its dry-run proof"
const RELEASE_PENDING: Readonly<Record<string, { gaps: Gap[]; reason: string }>> = {
  "desktop-engine.yml": { gaps: ["stall-env"], reason: RELEASE_TAIL },
  "engine-trust-helper.yml": { gaps: ["stall-env"], reason: RELEASE_TAIL },
  "publish-platform.yml": { gaps: ["timeouts", "stall-env"], reason: RELEASE_TAIL },
  "publish.yml": { gaps: ["timeouts", "stall-env"], reason: RELEASE_TAIL },
  "release-announce.yml": { gaps: ["stall-env"], reason: RELEASE_TAIL },
}

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function workflows(): Map<string, { text: string; parsed: Json }> {
  const found = new Map<string, { text: string; parsed: Json }>()
  for (const file of readdirSync(DIR)
    .filter((name) => /\.ya?ml$/.test(name))
    .sort()) {
    const text = readFileSync(new URL(file, DIR), "utf8")
    found.set(file, { text, parsed: Bun.YAML.parse(text) as Json })
  }
  return found
}

/** `<file>/<job>` for every job that runs steps and has no usable timeout. */
function unboundedJobs(file: string, parsed: Json): string[] {
  const jobs = isRecord(parsed["jobs"]) ? parsed["jobs"] : {}
  const out: string[] = []
  for (const [name, job] of Object.entries(jobs)) {
    if (!isRecord(job) || job["uses"] !== undefined) continue // a called workflow bounds its own jobs
    const minutes = job["timeout-minutes"]
    const bounded =
      (typeof minutes === "number" && minutes > 0 && minutes <= MAX_MINUTES) ||
      (typeof minutes === "string" && minutes.includes("${{"))
    if (!bounded) out.push(`${file}/${name}`)
  }
  return out
}

/** The stall keys a workflow that installs dependencies is missing or sets to another value. */
function missingStallEnv(text: string, parsed: Json): string[] {
  if (!INSTALLS.test(text)) return []
  const env = isRecord(parsed["env"]) ? parsed["env"] : {}
  return Object.entries(STALL_ENV)
    .filter(([key, value]) => String(env[key] ?? "") !== value)
    .map(([key]) => key)
}

const all = workflows()
const pending = (file: string, gap: Gap) => RELEASE_PENDING[file]?.gaps.includes(gap) === true

describe("hung-job bounds (#16412)", () => {
  test("#then every job that runs steps declares timeout-minutes", () => {
    const offenders = [...all]
      .filter(([file]) => !pending(file, "timeouts"))
      .flatMap(([file, { parsed }]) => unboundedJobs(file, parsed))
    expect(offenders).toEqual([])
  })

  test("#then every workflow that installs dependencies sets the git and npm stall limits", () => {
    const offenders = [...all]
      .filter(([file]) => !pending(file, "stall-env"))
      .map(([file, { text, parsed }]) => [file, missingStallEnv(text, parsed)] as const)
      .filter(([, missing]) => missing.length > 0)
      .map(([file, missing]) => `${file}: ${missing.join(", ")}`)
    expect(offenders).toEqual([])
  })

  test("#then every pending entry still names a gap that exists (the list only shrinks)", () => {
    const stale: string[] = []
    for (const [file, { gaps }] of Object.entries(RELEASE_PENDING)) {
      const workflow = all.get(file)
      if (workflow === undefined) {
        stale.push(`${file}: no such workflow`)
        continue
      }
      if (gaps.includes("timeouts") && unboundedJobs(file, workflow.parsed).length === 0)
        stale.push(`${file}: timeouts`)
      if (gaps.includes("stall-env") && missingStallEnv(workflow.text, workflow.parsed).length === 0)
        stale.push(`${file}: stall-env`)
    }
    expect(stale).toEqual([])
  })

  test("#then the checks catch the regressions they exist for", () => {
    expect(unboundedJobs("x.yml", { jobs: { a: { "runs-on": "ubuntu-24.04", steps: [] } } })).toEqual(["x.yml/a"])
    expect(unboundedJobs("x.yml", { jobs: { a: { "timeout-minutes": 0, steps: [] } } })).toEqual(["x.yml/a"])
    expect(unboundedJobs("x.yml", { jobs: { a: { "timeout-minutes": 361, steps: [] } } })).toEqual(["x.yml/a"])
    expect(unboundedJobs("x.yml", { jobs: { a: { "timeout-minutes": 10 }, b: { uses: "./w.yml" } } })).toEqual([])
    expect(missingStallEnv("run: bun install --frozen-lockfile", { env: {} })).toEqual(Object.keys(STALL_ENV))
    expect(missingStallEnv("run: npm ci", { env: { ...STALL_ENV, GIT_HTTP_LOW_SPEED_TIME: "600" } })).toEqual([
      "GIT_HTTP_LOW_SPEED_TIME",
    ])
    expect(missingStallEnv("run: echo hi", {})).toEqual([])
  })
})
