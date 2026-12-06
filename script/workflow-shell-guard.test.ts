/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

/**
 * Structural guard against recurring Windows MSYS2 bash/git workflow-test failures (#14805, #15495, #16310).
 *
 * 1. Tests that execute bash steps from Linux/macOS-only GitHub Actions jobs (`publish.yml`, `release-announce.yml`,
 *    `pr-automation.yml`, `publish-platform.yml`'s ubuntu/macos jobs) must skip Windows via `POSIX_WORKFLOW_ONLY`
 *    (or an explicit `win32` `skipIf`), rather than running Linux-only shell scripts under MSYS2 `bash.exe`.
 *    Only tests whose target workflow script actually executes on Windows runners belong in the allowlist below.
 * 2. No `script/` test may set `GIT_CONFIG_GLOBAL` to `"/dev/null"`, which overrides the test preload's `#11742`
 *    config and lets git >= 2.47 spawn detached `git maintenance run --auto` writers into scratch repos (#15495).
 * 3. No `script/` test may pass a stripped `env: { PATH: ... }` literal to `bash` without `TEMP`/`TMP`/`TMPDIR`
 *    (use `hermeticBashEnv`, `hermeticGitEnv`, `runWorkflowBash`, or `runWorkflowBashAsync` from
 *    `script/fixtures/workflow-shell.ts`).
 */

const SCRIPT_DIR = import.meta.dir

// Only tests whose target shell script or fixture contract genuinely executes on Windows CI runners.
const WINDOWS_BASH_TEST_ALLOWLIST = new Set([
  // .github/scripts/write-job-summary.sh runs with `shell: bash` on windows-latest in ci.yml.
  "ci-job-summary-workflow.test.ts",
  // publish-platform.yml `build` job runs its Check release assets & Rust staging steps on windows-latest.
  "publish-release-platform-workflow.test.ts",
  // Cross-platform regression test for runReleaseBash / runWorkflowBash (#14805).
  "publish-step-temp.test.ts",
])

const TEST_FILE = /\.test\.(?:ts|mjs)$/
const SPAWNS_BASH =
  /\b(?:spawnSync|spawn)\(\s*["'](?:bash|sh)["']|\bBun\.spawn(?:Sync)?\(\s*\[\s*["'](?:bash|sh)["']|\b(?:runReleaseBash|runWorkflowBash|runWorkflowBashAsync)\(/
const GUARDS_WINDOWS =
  /\bPOSIX_WORKFLOW_ONLY\b|skipIf\([^)]*win32|skipIf\([^)]*!posix|process\.platform\s*!==?\s*["']win32["']/
const NULL_GLOBAL_GIT_CONFIG = /GIT_CONFIG_GLOBAL\s*:\s*["']\/dev\/null["']/
const STRIPPED_PATH_ONLY_ENV = /\benv\s*[:=]\s*\{\s*PATH\s*:/

function topLevelScriptTests(): string[] {
  return readdirSync(SCRIPT_DIR)
    .filter((name) => TEST_FILE.test(name) && name !== "workflow-shell-guard.test.ts")
    .sort()
}

describe("script/ workflow-shell structural guard (#16310)", () => {
  test("#given every script/*.test.{ts,mjs} spawning bash #then Linux-only workflow bash tests guard win32", () => {
    const violations: string[] = []
    for (const file of topLevelScriptTests()) {
      if (WINDOWS_BASH_TEST_ALLOWLIST.has(file)) continue
      const source = readFileSync(join(SCRIPT_DIR, file), "utf8")
      if (!SPAWNS_BASH.test(source)) continue
      if (!GUARDS_WINDOWS.test(source)) violations.push(file)
    }
    expect(violations).toEqual([])
  })

  test("#given every script/*.test.{ts,mjs} #then none overrides GIT_CONFIG_GLOBAL to /dev/null (#11742, #15495)", () => {
    const violations: string[] = []
    for (const file of topLevelScriptTests()) {
      const source = readFileSync(join(SCRIPT_DIR, file), "utf8")
      if (NULL_GLOBAL_GIT_CONFIG.test(source)) violations.push(file)
    }
    expect(violations).toEqual([])
  })

  test("#given every script/*.test.{ts,mjs} spawning bash #then none strips TEMP/TMP/TMPDIR via a bare PATH-only env (#14805, #16310)", () => {
    const violations: string[] = []
    for (const file of topLevelScriptTests()) {
      const source = readFileSync(join(SCRIPT_DIR, file), "utf8")
      if (!SPAWNS_BASH.test(source)) continue
      if (
        STRIPPED_PATH_ONLY_ENV.test(source) &&
        !/\b(?:TEMP|TMP|TMPDIR)\b|\b(?:hermeticBashEnv|hermeticGitEnv|runReleaseBash|runWorkflowBash|runWorkflowBashAsync)\b/.test(
          source,
        )
      ) {
        violations.push(file)
      }
    }
    expect(violations).toEqual([])
  })
})
