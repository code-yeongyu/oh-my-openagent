/// <reference types="bun-types" />

// Release contract (#16744): refresh-release-state.yml regenerates exactly the landing PRs this plan names. A landing
// that conflicts with dev must be refreshed from its own stamp's versions; one that still merges must be left alone.

import { afterAll, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const planScript = fileURLToPath(new URL("../.github/scripts/release-state-refresh-plan.sh", import.meta.url))
const repo = mkdtempSync(join(tmpdir(), "release-state-refresh-"))
afterAll(() => rmSync(repo, { recursive: true, force: true }))

function git(...args: string[]): string {
  return execFileSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    },
  }).trim()
}

function commitTree(files: Record<string, string>, message: string): string {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(repo, path, ".."), { recursive: true })
    writeFileSync(join(repo, path), content)
  }
  git("add", "-A")
  git("commit", "-q", "-m", message)
  return git("rev-parse", "HEAD")
}

const versions = (root: string, native: string) => ({
  "package.json": JSON.stringify({ version: root }),
  "packages/omo-native/package.json": JSON.stringify({ version: native }),
})

function plan(base: string, ...branches: string[]): string[] {
  return execFileSync("bash", [planScript, base, ...branches], { cwd: repo, encoding: "utf8" })
    .trim()
    .split("\n")
}

git("init", "-q", "-b", "dev")
const pin = commitTree({ ...versions("5.0.0", "5.0.0"), "bundle.js": "built 5.0.0\n" }, "pin")
const stamp = commitTree({ ...versions("5.1.0", "5.1.0-0.beta"), "bundle.js": "built 5.1.0\n" }, "release: v5.1.0")
git("checkout", "-q", "-B", "dev", pin)
const devAtLanding = commitTree({ "src.ts": "feature\n" }, "feature on dev")
git("merge", "-q", "--no-ff", "-X", "theirs", "-m", "Land release v5.1.0 on dev", stamp)
const landing = git("rev-parse", "HEAD")
git("update-ref", "refs/remotes/origin/release/v5.1.0-source-state", landing)
git("update-ref", "refs/remotes/origin/release/v5.2.0-source-state", landing)
git("checkout", "-q", "-B", "dev", devAtLanding)
const regeneratedDev = commitTree({ "bundle.js": "built 5.0.0 with a dev change\n" }, "chore: regenerate bundles")
const unrelatedDev = (() => {
  git("checkout", "-q", "-B", "side", devAtLanding)
  return commitTree({ "docs.md": "docs\n" }, "docs only")
})()

describe("release-state refresh plan (#16744)", () => {
  test("#given dev regenerated a bundle the stamp rewrote #when planned #then the landing is refreshed from its stamp", () => {
    expect(plan(regeneratedDev, "release/v5.1.0-source-state")).toEqual([
      `refresh release/v5.1.0-source-state ${landing} ${stamp} 5.1.0 5.1.0-0.beta`,
    ])
  })

  test("#given dev moved without touching the stamp's files #when planned #then the landing is left alone", () => {
    expect(plan(unrelatedDev, "release/v5.1.0-source-state")).toEqual([
      "skip release/v5.1.0-source-state merges-cleanly",
    ])
  })

  test("#given a branch naming another version than its stamp #when planned #then it is never refreshed", () => {
    expect(plan(regeneratedDev, "release/v5.2.0-source-state", "feature/x")).toEqual([
      "skip release/v5.2.0-source-state stamp-version-mismatch",
      "skip feature/x not-a-landing-branch",
    ])
  })
})
