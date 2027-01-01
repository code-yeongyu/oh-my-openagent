/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"

/**
 * Executes the "Smoke test published lazycodex-ai" step of publish.yml with `npm`, `curl`, `npx`,
 * and `sleep` stubbed as bash functions, so the propagation budget is asserted rather than assumed.
 *
 * Regression pinned (2026-09-12, 5.0.0-beta.57, #8182): `npm publish` succeeded at 06:08:39Z, the
 * registry exposed the version at 06:12:54Z, and the smoke gave up at 06:12:23Z after 12 x 10 s -
 * a false failure of a successful publish, the same shape the omo-ai readiness loop was cured of
 * in `publish-readiness-budget.test.ts`.
 */

const workflowPath = new URL("../.github/workflows/publish.yml", import.meta.url)
const workflowText = readFileSync(workflowPath, "utf8").replace(/\r\n/g, "\n")
const workflow = Bun.YAML.parse(workflowText) as {
  jobs: Record<string, { steps: Array<{ name?: string; run?: string }> }>
}

function smokeRunBlock(): string {
  const step = workflow.jobs["post-publish-verify"].steps.find((s) => s.name === "Smoke test published lazycodex-ai")
  if (!step?.run) throw new Error("post-publish-verify has no 'Smoke test published lazycodex-ai' run block")
  return step.run
}

const TARBALL = "https://registry.npmjs.org/lazycodex-ai/-/lazycodex-ai-5.0.0-beta.57.tgz"

interface Outcome {
  readonly status: number
  readonly output: string
  readonly npmViews: number
  readonly fileChecks: number
  readonly npxCalls: number
  readonly sleptSeconds: number
}

// The release default lives in the run block; the exhausted-budget case runs a few polls through the injected
// LAZYCODEX_SMOKE_READINESS_ATTEMPTS so it does not run all 60 through the stubs (over 30 s on Windows Git Bash, #15444).
// The version is visible after `readyAfterViews` polls, the package file after `fileAfterChecks` requests for it.
function runSmoke(readyAfterViews: number, attempts?: number, fileAfterChecks = 0, npxError = "broken"): Outcome {
  const root = mkdtempSync(join(tmpdir(), "publish-lazycodex-smoke-"))
  try {
    const counter = join(root, "npm-views")
    const sleeps = join(root, "sleeps")
    const npxCalls = join(root, "npx-calls")
    const fileChecks = join(root, "file-checks")
    writeFileSync(counter, "0")
    writeFileSync(sleeps, "")
    writeFileSync(npxCalls, "")
    writeFileSync(fileChecks, "")
    const preamble = [
      "npm() {",
      '  [ "$1 $2" = "view --prefer-online" ] || { echo "unexpected npm $*" >&2; return 2; }',
      '  local n; n=$(cat "$COUNTER"); if [ "$4" = version ]; then n=$((n+1)); printf "%s" "$n" > "$COUNTER"; fi',
      '  [ "$n" -gt "$READY_AFTER" ] || return 1',
      '  case "$4" in version) printf "%s\\n" "$OMO_VERSION" ;; dist.tarball) printf "%s\\n" "$TARBALL" ;; esac',
      "}",
      // A request for anything but the package file npm names, or one that would not fail on a 404, is a wrong check.
      "curl() {",
      '  case " $* " in *" --fail "*" --head "*" $TARBALL ") ;; *) echo "unexpected curl $*" >&2; exit 2 ;; esac',
      '  printf "x" >> "$FILE_CHECKS"; [ "$(wc -c < "$FILE_CHECKS")" -gt "$FILE_AFTER" ] || return 22',
      "}",
      'npx() { printf "x" >> "$NPX_CALLS"; printf "npm error %s\\n" "$NPX_ERROR" >&2; return 1; }',
      'sleep() { printf "%s\\n" "$1" >> "$SLEEPS"; }',
      "export -f npm curl npx sleep",
      "",
    ].join("\n")
    const script = join(root, "smoke.sh")
    writeFileSync(script, preamble + smokeRunBlock())
    const result = spawnSync("bash", [script], {
      encoding: "utf8",
      env: {
        ...process.env,
        COUNTER: counter,
        SLEEPS: sleeps,
        NPX_CALLS: npxCalls,
        NPX_ERROR: npxError,
        FILE_CHECKS: fileChecks,
        FILE_AFTER: String(fileAfterChecks),
        TARBALL,
        READY_AFTER: String(readyAfterViews),
        OMO_VERSION: "5.0.0-beta.57",
        DIST_TAG: "beta",
        GITHUB_WORKSPACE: root,
        ...(attempts === undefined ? {} : { LAZYCODEX_SMOKE_READINESS_ATTEMPTS: String(attempts) }),
      },
    })
    const sleptSeconds = readFileSync(sleeps, "utf8")
      .split("\n")
      .filter(Boolean)
      .reduce((sum, line) => sum + Number(line), 0)
    return {
      status: result.status ?? -1,
      output: result.stdout + result.stderr,
      npmViews: Number(readFileSync(counter, "utf8").trim()),
      fileChecks: readFileSync(fileChecks, "utf8").length,
      npxCalls: readFileSync(npxCalls, "utf8").length,
      sleptSeconds,
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

describe.skipIf(POSIX_WORKFLOW_ONLY)("publish.yml post-publish-verify LazyCodex smoke readiness", () => {
  test("#given the registry needs ~5 minutes to expose the version #when the smoke polls #then it reaches the package instead of giving up", () => {
    const outcome = runSmoke(20)
    expect(outcome.npmViews).toBe(21)
    expect(outcome.output).toContain("became visible")
  })

  test("#given the registry never exposes the version #when the budget is exhausted #then it fails and names propagation, not the package", () => {
    const outcome = runSmoke(Number.MAX_SAFE_INTEGER, 3)
    expect(outcome.status).not.toBe(0)
    expect(outcome.output).toContain("registry propagation")
    expect(outcome.npmViews).toBe(3)
    expect(outcome.output).toContain("within 45 s")
  })

  // v5.1.208 and v5.1.209: npm showed the version, and its package file still answered 404.
  test("#given npm shows the version but does not serve its file yet #when the smoke polls #then it waits for the file before npx", () => {
    const { fileChecks, npxCalls, sleptSeconds, output } = runSmoke(0, undefined, 2)
    expect({ fileChecks, npxCalls, sleptSeconds }).toEqual({ fileChecks: 3, npxCalls: 1, sleptSeconds: 30 })
    expect(output).toContain("became visible")
  })

  test("#given npm never serves the file #when the budget is exhausted #then it fails and names the file, and npx never ran", () => {
    const outcome = runSmoke(0, 3, Number.MAX_SAFE_INTEGER)
    expect(outcome.status).not.toBe(0)
    expect({ fileChecks: outcome.fileChecks, npxCalls: outcome.npxCalls }).toEqual({ fileChecks: 3, npxCalls: 0 })
    expect(outcome.output).toMatch(/::error::.*within 45 s/)
    expect(outcome.output.split("::error::")[1]).toContain(TARBALL)
  })

  test.each(["code E500", "code E404", "notarget No matching version found for lazycodex-ai@5.0.0-beta.57."])(
    "#given the file is served and npx answers '%s' #when the smoke runs #then it fails at once",
    (error) => {
      const { status, npxCalls, sleptSeconds, output } = runSmoke(0, undefined, 0, error)
      expect(status).not.toBe(0)
      expect({ npxCalls, sleptSeconds }).toEqual({ npxCalls: 1, sleptSeconds: 0 })
      expect(output).toContain(error)
    },
  )

  // Release contract: the default budget a real run uses (no override) covers npm's observed 4-5 minute exposure
  // lag with margin (#8182): at least 15 minutes of polling.
  test("#given no override #then the release polls for at least 15 minutes", () => {
    const run = smokeRunBlock()
    const attempts = Number(/SMOKE_READINESS_ATTEMPTS="\$\{LAZYCODEX_SMOKE_READINESS_ATTEMPTS:-(\d+)\}"/.exec(run)?.[1])
    const interval = Number(/SMOKE_READINESS_INTERVAL_SECONDS=(\d+)/.exec(run)?.[1])
    expect(attempts * interval).toBeGreaterThanOrEqual(15 * 60)
  })

  test("#given a malformed override #then it falls back to the release default instead of polling zero times", () => {
    const outcome = runSmoke(20, 0)
    expect(outcome.output).toContain("is not a positive integer")
    expect(outcome.npmViews).toBe(21)
  })
})
