/// <reference types="bun-types" />

// Hung-job bounds (#16412). A job without `timeout-minutes` waits GitHub's 360-minute default when one of its steps hangs,
// and a stalled download has no client-side limit unless one is configured: in dev push run 49275308210 a submodule
// fetch sat on a dead connection for 10 minutes and an `npm ci` until its job timed out. So:
//
// 1. every job that runs steps declares `timeout-minutes` (measured p95 plus a margin, written next to the job);
// 2. every workflow that installs dependencies sets the stall limits at workflow level, so git and npm give up on a
//    stalled transfer within a minute and their own retries run. npm's fetch timeout bounds a whole request, so the
//    workflows that run `npm publish` (NPM_PUBLISH) keep npm's default and set the git limits only.
// 3. a job that can run on InstaBox gets at least INSTABOX_FLOOR minutes. GitHub starts a job's timeout when it
//    assigns the job, and an InstaBox runner can take minutes more to reach "Set up job" (ci-mode 151810635559: 115 s,
//    build 151779850579: 111 s, max 449 s over 600 jobs), so a 3-minute job was cancelled before or during checkout.
//    The floor is that start allowance (8) plus 2 minutes of work; a slower job adds its own p95 on top.

import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"

type Json = Record<string, unknown>

const DIR = new URL("../.github/workflows/", import.meta.url)
const MAX_MINUTES = 360
const INSTABOX_START_ALLOWANCE = 8
const INSTABOX_FLOOR = INSTABOX_START_ALLOWANCE + 2
// Include jobs whose runner comes from ci-mode or the release pool selector.
const INSTABOX_PLACEMENT = /instabox|outputs\.\w*runner|needs\.release-pool\.outputs\./

const GIT_STALL_ENV: Readonly<Record<string, string>> = {
  GIT_HTTP_LOW_SPEED_LIMIT: "1000",
  GIT_HTTP_LOW_SPEED_TIME: "60",
}
const NPM_STALL_ENV: Readonly<Record<string, string>> = {
  npm_config_fetch_timeout: "60000",
  npm_config_fetch_retries: "3",
}

const INSTALLS = /\b(?:bun|npm|pnpm|yarn)\s+(?:install|ci)\b|\bgit\s+submodule\b/
const NPM_PUBLISH = /\bnpm\s+publish\b(?![^\n]*--dry-run)|release-npm-publish\.sh/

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

/** `<file>/<job>=<minutes>` for every job that can run on InstaBox with less than the start allowance plus work. */
function shortInstaboxJobs(file: string, parsed: Json): string[] {
  const jobs = isRecord(parsed["jobs"]) ? parsed["jobs"] : {}
  const out: string[] = []
  for (const [name, job] of Object.entries(jobs)) {
    if (!isRecord(job) || job["uses"] !== undefined) continue
    if (!INSTABOX_PLACEMENT.test(JSON.stringify([job["runs-on"], job["strategy"]]))) continue
    const minutes = job["timeout-minutes"]
    if (typeof minutes === "number" && minutes < INSTABOX_FLOOR) out.push(`${file}/${name}=${minutes}`)
  }
  return out
}

/** The stall keys a workflow that installs dependencies is missing or sets to another value. */
function missingStallEnv(text: string, parsed: Json): string[] {
  if (!INSTALLS.test(text)) return []
  const env = isRecord(parsed["env"]) ? parsed["env"] : {}
  const required = NPM_PUBLISH.test(text) ? GIT_STALL_ENV : { ...GIT_STALL_ENV, ...NPM_STALL_ENV }
  const wrong = Object.entries(required)
    .filter(([key, value]) => String(env[key] ?? "") !== value)
    .map(([key]) => key)
  // A publishing workflow must not cut an upload at the 60 s whole-request timeout.
  if (NPM_PUBLISH.test(text)) wrong.push(...Object.keys(NPM_STALL_ENV).filter((key) => env[key] !== undefined))
  return wrong
}

const all = workflows()

describe("hung-job bounds (#16412)", () => {
  test("#then every job that runs steps declares timeout-minutes", () => {
    expect([...all].flatMap(([file, { parsed }]) => unboundedJobs(file, parsed))).toEqual([])
  })

  test("#then every workflow that installs dependencies sets the stall limits (git only where it publishes to npm)", () => {
    const offenders = [...all]
      .map(([file, { text, parsed }]) => [file, missingStallEnv(text, parsed)] as const)
      .filter(([, missing]) => missing.length > 0)
      .map(([file, missing]) => `${file}: ${missing.join(", ")}`)
    expect(offenders).toEqual([])
  })

  test("#then a job that can run on InstaBox has room for the runner's start gap", () => {
    expect([...all].flatMap(([file, { parsed }]) => shortInstaboxJobs(file, parsed))).toEqual([])
  })

  test("#then the checks catch the regressions they exist for", () => {
    const full = { ...GIT_STALL_ENV, ...NPM_STALL_ENV }
    expect(unboundedJobs("x.yml", { jobs: { a: { "runs-on": "ubuntu-24.04", steps: [] } } })).toEqual(["x.yml/a"])
    expect(unboundedJobs("x.yml", { jobs: { a: { "timeout-minutes": 0, steps: [] } } })).toEqual(["x.yml/a"])
    expect(unboundedJobs("x.yml", { jobs: { a: { "timeout-minutes": 361, steps: [] } } })).toEqual(["x.yml/a"])
    expect(unboundedJobs("x.yml", { jobs: { a: { "timeout-minutes": 10 }, b: { uses: "./w.yml" } } })).toEqual([])
    expect(missingStallEnv("run: bun install --frozen-lockfile", { env: {} })).toEqual(Object.keys(full))
    expect(missingStallEnv("run: npm ci", { env: { ...full, GIT_HTTP_LOW_SPEED_TIME: "600" } })).toEqual([
      "GIT_HTTP_LOW_SPEED_TIME",
    ])
    expect(missingStallEnv("run: echo hi", {})).toEqual([])
    expect(missingStallEnv("run: bun install\nrun: npm publish x.tgz", { env: { ...GIT_STALL_ENV } })).toEqual([])
    expect(missingStallEnv("run: bun install\nrun: npm publish x.tgz", { env: full })).toEqual(
      Object.keys(NPM_STALL_ENV),
    )
    const trusted = `\${{ github.repository == 'o/r' && 'instabox-small' || 'ubuntu-26.04' }}`
    expect(shortInstaboxJobs("x.yml", { jobs: { a: { "runs-on": trusted, "timeout-minutes": 3 } } })).toEqual([
      "x.yml/a=3",
    ])
    const chosen = `\${{ fromJSON(needs.ci-mode.outputs.linux_runner) }}`
    expect(shortInstaboxJobs("x.yml", { jobs: { a: { "runs-on": chosen, "timeout-minutes": 9 } } })).toEqual([
      "x.yml/a=9",
    ])
    const pool = `\${{ needs.release-pool.outputs.large }}`
    expect(shortInstaboxJobs("x.yml", { jobs: { a: { "runs-on": pool, "timeout-minutes": 9 } } })).toEqual([
      "x.yml/a=9",
    ])
    const matrix = { "runs-on": `\${{ matrix.runner }}`, strategy: { matrix: { runner: ["instabox-large"] } } }
    expect(shortInstaboxJobs("x.yml", { jobs: { a: { ...matrix, "timeout-minutes": 4 } } })).toEqual(["x.yml/a=4"])
    expect(shortInstaboxJobs("x.yml", { jobs: { a: { "runs-on": chosen, "timeout-minutes": 10 } } })).toEqual([])
    expect(shortInstaboxJobs("x.yml", { jobs: { a: { "runs-on": "ubuntu-24.04", "timeout-minutes": 3 } } })).toEqual([])
  })
})
