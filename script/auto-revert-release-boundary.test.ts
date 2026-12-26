/// <reference types="bun-types" />

import { describe, expect, onTestFinished, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { removeTreeSync } from "../test-support/remove-tree"
import { hermeticGitEnv, POSIX_WORKFLOW_ONLY, writeHermeticGitConfig } from "./fixtures/workflow-shell"

const driverScript = fileURLToPath(new URL("./auto-revert.ts", import.meta.url))
const TIMEOUT_MS = 20_000

function setupAutoRevertRepo() {
  const root = mkdtempSync(join(tmpdir(), "omo-17589-autorevert-"))
  onTestFinished(() => removeTreeSync(root))
  const bare = join(root, "origin.git")
  const work = join(root, "work")
  const bin = join(root, "bin")
  const callsLog = join(root, "gh-calls.log")
  const runsJson = join(root, "runs.json")
  const jobsJson = join(root, "jobs.json")
  for (const dir of [bare, work, bin]) mkdirSync(dir, { recursive: true })
  writeFileSync(callsLog, "")

  const gitConfig = join(root, ".gitconfig")
  writeHermeticGitConfig(gitConfig, "[user]\n\tname = Dori\n\temail = dori@example.invalid\n")
  const env = hermeticGitEnv({
    home: root,
    gitConfig,
    tempDir: join(root, "tmp"),
    extra: {
      PATH: `${bin}:${process.env["PATH"] ?? ""}`,
      FIXTURE_ROOT: root,
      GITHUB_REPOSITORY: "code-yeongyu/oh-my-openagent",
    },
  })

  writeFileSync(
    join(bin, "gh"),
    `#!/bin/sh
set -eu
printf '%s\\n' "$*" >> "$FIXTURE_ROOT/gh-calls.log"
case "$*" in
  *"/actions/workflows/ci-platform.yml/runs"*) cat "$FIXTURE_ROOT/runs.json" ;;
  *"/actions/workflows/ci.yml/runs"*) printf '[]\\n' ;;
  *"/attempts/"*"/jobs"*) printf '{"id":7,"name":"platform / macos-combined-1"}\\n{"id":8,"name":"platform / test-windows-1"}\\n' ;;
  *"/actions/runs/"*"/jobs"*) cat "$FIXTURE_ROOT/jobs.json" ;;
  *"/git/ref/heads/"*) exit 1 ;;
  "pr list "*) printf '[]\\n' ;;
  "pr create "*) printf 'https://github.com/code-yeongyu/oh-my-openagent/pull/99999\\n' ;;
  "pr merge "*|"pr comment "*) : ;;
  *) exit 13 ;;
esac
`,
  )
  chmodSync(join(bin, "gh"), 0o755)
  // Job 8's runner died, so it has no log; job 7 is judged all the same.
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/sh
case "$*" in
  *"/jobs/8/logs"*) printf '{"message":"Not Found"}\\n404' ;;
  *) printf '(fail) a real defect [1.00ms]\\n200' ;;
esac
`,
  )
  chmodSync(join(bin, "curl"), 0o755)

  const git = (cwd: string, ...args: string[]) => {
    const res = spawnSync("git", args, { cwd, env, encoding: "utf8", timeout: TIMEOUT_MS, windowsHide: true })
    if (res.error) throw res.error
    if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stdout}${res.stderr}`)
    return res.stdout.trim()
  }

  const put = (rel: string, content: string) => {
    const target = join(work, rel)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
  }

  const commit = (msg: string) => {
    git(work, "add", "-A")
    git(work, "commit", "-q", "-m", msg)
    return git(work, "rev-parse", "HEAD")
  }

  git(bare, "init", "--bare", "-q", "-b", "dev")
  git(root, "clone", "-q", bare, work)
  put("package.json", '{"version":"5.1.174"}\n')
  put("CHANGELOG.md", "# Changelog\n\n## [Unreleased]\n\n## [5.1.174] - 2026-12-20\n\nBase.\n")
  put("changes/unreleased/17585.md", "- Shipped in v5.1.175.\n")
  const baseGreen = commit("Merge pull request #17490 from code-yeongyu/fix/base\n\nfix: base green")
  git(work, "tag", "v5.1.174", baseGreen)

  const runDriver = (redHead: string) => {
    git(work, "push", "-q", "origin", "dev", "--tags")
    git(work, "fetch", "-q", "origin", "--tags")
    writeFileSync(
      runsJson,
      JSON.stringify([
        { id: 50890916290, headSha: redHead, conclusion: "failure", attempt: 2 },
        { id: 50890000000, headSha: baseGreen, conclusion: "success", attempt: 1 },
      ]),
    )
    writeFileSync(
      jobsJson,
      [
        JSON.stringify({ name: "platform / macos-combined-1", labels: ["macos-latest"] }),
        JSON.stringify({ name: "platform / test-windows-1", labels: ["windows-latest"] }),
      ].join("\n") + "\n",
    )
    writeFileSync(callsLog, "")
    const result = spawnSync(process.execPath, [driverScript], {
      cwd: work,
      encoding: "utf8",
      timeout: TIMEOUT_MS,
      windowsHide: true,
      env: {
        ...env,
        RED_RUN_ID: "50890916290",
        RED_HEAD_SHA: redHead,
        RED_RUN_URL: "https://github.com/code-yeongyu/oh-my-openagent/actions/runs/50890916290",
        RED_RUN_CONCLUSION: "failure",
        RED_WORKFLOW_PATH: ".github/workflows/ci-platform.yml",
      },
    })
    if (result.error) throw result.error
    const remoteBranches = git(work, "ls-remote", "--heads", "origin", "refs/heads/auto-revert/*")
    return {
      status: result.status,
      output: `${result.stdout}${result.stderr}`,
      ghCalls: readFileSync(callsLog, "utf8"),
      remoteBranches,
    }
  }

  return { work, git, put, commit, baseGreen, runDriver }
}

describe.skipIf(POSIX_WORKFLOW_ONLY)("auto-revert published release boundary (#17589)", () => {
  test("#given a published release: v5.1.175 landing PR merge whose platform CI goes red #when auto-revert runs #then it skips without pushing a revert branch or opening a PR", () => {
    const f = setupAutoRevertRepo()
    f.git(f.work, "switch", "-q", "-c", "release/v5.1.175-source-state", f.baseGreen)
    f.put("package.json", '{"version":"5.1.175"}\n')
    f.put(
      "CHANGELOG.md",
      "# Changelog\n\n## [Unreleased]\n\n## [5.1.175] - 2026-12-21\n\n- Shipped in v5.1.175.\n\n## [5.1.174] - 2026-12-20\n\nBase.\n",
    )
    f.git(f.work, "rm", "-q", "changes/unreleased/17585.md")
    const stamp = f.commit("release: v5.1.175")
    f.git(f.work, "tag", "v5.1.175", stamp)
    f.git(f.work, "switch", "-q", "dev")
    f.git(
      f.work,
      "merge",
      "-q",
      "--no-ff",
      "-m",
      "Merge pull request #17586 from code-yeongyu/release/v5.1.175-source-state\n\nrelease: v5.1.175",
      stamp,
    )
    const redHead = f.git(f.work, "rev-parse", "HEAD")

    const outcome = f.runDriver(redHead)

    expect(outcome.status, outcome.output).toBe(0)
    expect(outcome.output).toContain("auto-revert skipped")
    expect(outcome.output).toContain("published release")
    expect(outcome.remoteBranches).toBe("")
    expect(outcome.ghCalls).not.toContain("pr create")
  })

  test("#given a merge commit with a generic PR title that still lands a published v5.1.175 tag #when auto-revert runs #then tag ancestry structurally blocks reverting it", () => {
    const f = setupAutoRevertRepo()
    f.git(f.work, "switch", "-q", "-c", "chore/sync-release", f.baseGreen)
    f.put("package.json", '{"version":"5.1.175"}\n')
    const stamp = f.commit("chore: sync published snapshot")
    f.git(f.work, "tag", "v5.1.175", stamp)
    f.git(f.work, "switch", "-q", "dev")
    f.git(
      f.work,
      "merge",
      "-q",
      "--no-ff",
      "-m",
      "Merge pull request #17587 from code-yeongyu/chore/sync-release\n\nchore: sync published snapshot",
      stamp,
    )
    const redHead = f.git(f.work, "rev-parse", "HEAD")

    const outcome = f.runDriver(redHead)

    expect(outcome.status, outcome.output).toBe(0)
    expect(outcome.output).toContain("auto-revert skipped")
    expect(outcome.output).toContain("v5.1.175")
    expect(outcome.remoteBranches).toBe("")
    expect(outcome.ghCalls).not.toContain("pr create")
  })

  test("#given an ordinary feature PR merge whose platform CI goes red #when auto-revert runs #then it still pushes the revert branch and opens a revert PR", () => {
    const f = setupAutoRevertRepo()
    f.git(f.work, "switch", "-q", "-c", "feat/normal-change", f.baseGreen)
    f.put("feature.txt", "new feature\n")
    const tip = f.commit("feat: add feature")
    f.git(f.work, "switch", "-q", "dev")
    f.git(
      f.work,
      "merge",
      "-q",
      "--no-ff",
      "-m",
      "Merge pull request #17599 from code-yeongyu/feat/normal-change\n\nfeat: add feature",
      tip,
    )
    const redHead = f.git(f.work, "rev-parse", "HEAD")

    const outcome = f.runDriver(redHead)

    expect(outcome.status, outcome.output).toBe(0)
    expect(outcome.remoteBranches).toContain(`refs/heads/auto-revert/${redHead}`)
    expect(outcome.ghCalls).toContain("pr create")
  })
})
