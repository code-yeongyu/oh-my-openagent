/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

/**
 * Release contract (#15513, #14818): a pinned release stamps the pin, but its release-state PR merges into a `dev` that
 * kept moving. When a bundle input lands on `dev` before that PR is opened, a PR headed by the pin-based stamp conflicts
 * with `dev` or merges stale bundles. publish.yml therefore heads the PR with a landing merge of the stamp into the
 * current base whose release files are regenerated there. This executes the shipped generation steps that run between
 * the stamp's own verification and the credential-bearing publish step, against a real git history, with the
 * repo-specific stamp procedure replaced by a fixture that regenerates one bundle from one input.
 */

const workflow = Bun.YAML.parse(
  readFileSync(new URL("../.github/workflows/publish.yml", import.meta.url), "utf8").replace(/\r\n/g, "\n"),
) as { jobs: Record<string, { steps: Array<{ id?: string; name?: string; run?: string }> }> }
const steps = workflow.jobs["prepare-release-state"]?.steps ?? []
const verifyIndex = steps.findIndex((step) => step.name === "Verify pinned stamp before pushing")
const publishIndex = steps.findIndex((step) => step.id === "publish_state")
if (verifyIndex < 0 || publishIndex <= verifyIndex) throw new Error("prepare-release-state step order changed")
const landingRuns = steps.slice(verifyIndex + 1, publishIndex).flatMap((step) => (step.run ? [step.run] : []))

const MANIFESTS = [
  "package.json",
  "packages/omo-senpi/package.json",
  "packages/omo-senpi/plugin/package.json",
  "packages/omo-codex/package.json",
  "packages/omo-codex/plugin/package.json",
  "packages/omo-codex/plugin/.codex-plugin/plugin.json",
]
const NATIVE = "packages/omo-native/package.json"
const INPUT = "packages/omo-senpi/src/input.ts"
// A release file the stamp derives from a dev input; since #13192 no generated bundle is stamped, the lockfile is.
const BUNDLE = "bun.lock"
const bundle = (input: string, version: string) => `bundle(${input})@${version}\n`

const FIXTURE_STAMP_SH = `set_version() { node -e 'const f=require("fs");const j=JSON.parse(f.readFileSync(process.argv[1]));j.version=process.argv[2];f.writeFileSync(process.argv[1],JSON.stringify(j)+"\\n")' "$1" "$2"; }
install_release_dependencies() { :; }
apply_release_stamp() {
  for m in ${MANIFESTS.join(" ")}; do set_version "$m" "$VERSION"; done
  set_version ${NATIVE} "$OMO_AI_VERSION"
  printf 'bundle(%s)@%s\\n' "$(cat ${INPUT})" "$VERSION" > ${BUNDLE}
  git add ${MANIFESTS.join(" ")} ${NATIVE} ${BUNDLE}
}
`

const scratch: string[] = []
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env: gitEnv(cwd) })
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`)
  return result.stdout.trim()
}

let globalConfig = "/dev/null"
function gitEnv(cwd: string): Record<string, string> {
  return { PATH: process.env.PATH ?? "", HOME: cwd, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: "1" }
}

function put(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), content)
}

function commitAll(cwd: string, message: string): string {
  git(cwd, "add", "-A")
  git(cwd, "commit", "-q", "-m", message)
  return git(cwd, "rev-parse", "HEAD")
}

interface Fixture {
  readonly root: string
  readonly seed: string
  readonly work: string
  readonly pin: string
  readonly stamp: string
  readonly dispatch: string
}

function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "publish-landing-"))
  scratch.push(root)
  globalConfig = join(root, "gitconfig")
  writeFileSync(globalConfig, "[user]\n\tname = t\n\temail = t@t\n[init]\n\tdefaultBranch = dev\n")
  const origin = join(root, "origin.git")
  const seed = join(root, "seed")
  git(root, "init", "-q", "--bare", origin)
  git(root, "init", "-q", seed)
  for (const path of [...MANIFESTS, NATIVE]) put(seed, path, '{"version":"1.0.0"}\n')
  put(seed, INPUT, "input-a")
  put(seed, BUNDLE, bundle("input-a", "1.0.0"))
  put(seed, "CHANGELOG.md", "# Changelog\n")
  put(seed, "changes/unreleased/1.md", "- a fix\n")
  const pin = commitAll(seed, "pin")
  git(seed, "remote", "add", "origin", origin)
  git(seed, "push", "-q", "origin", "dev")

  git(seed, "checkout", "-q", "--orphan", "dispatch")
  git(seed, "rm", "-rfq", ".")
  put(seed, ".github/scripts/release-state-stamp.sh", FIXTURE_STAMP_SH)
  put(
    seed,
    "script/release-state-paths.mjs",
    readFileSync(new URL("./release-state-paths.mjs", import.meta.url), "utf8"),
  )
  const dispatch = commitAll(seed, "dispatch")
  git(seed, "push", "-q", "origin", "dispatch")
  git(seed, "checkout", "-q", "-f", "dev")

  const work = join(root, "work")
  git(root, "clone", "-q", origin, work)
  git(work, "fetch", "-q", "origin", "dispatch")
  git(work, "checkout", "-q", "-B", "release/v1.1.0-source-state", pin)
  const stamped = runShell(work, `${FIXTURE_STAMP_SH}\nVERSION=1.1.0 OMO_AI_VERSION=1.1.0 apply_release_stamp`)
  if (stamped.status !== 0) throw new Error(stamped.output)
  put(work, "CHANGELOG.md", "# Changelog\n\n## [1.1.0]\n- a fix\n")
  git(work, "rm", "-q", "changes/unreleased/1.md")
  const stamp = commitAll(work, "release: v1.1.0")
  return { root, seed, work, pin, stamp, dispatch }
}

function landBundleInputOnDev(fixture: Fixture, input: string): string {
  put(fixture.seed, INPUT, input)
  put(fixture.seed, BUNDLE, bundle(input, "1.0.0"))
  const head = commitAll(fixture.seed, `feat: ${input}`)
  git(fixture.seed, "push", "-q", "origin", "dev")
  return head
}

function runShell(cwd: string, script: string, env: Record<string, string> = {}): { status: number; output: string } {
  const result = spawnSync("bash", ["-c", script], {
    cwd,
    encoding: "utf8",
    timeout: 60_000,
    env: { ...gitEnv(cwd), ...env },
  })
  return { status: result.status ?? -1, output: `${result.stdout}${result.stderr}` }
}

function runLanding(fixture: Fixture): { status: number; output: string; outputs: Record<string, string> } {
  const outputFile = join(fixture.root, "github-output")
  writeFileSync(outputFile, "")
  let last = { status: 0, output: "" }
  for (const run of landingRuns) {
    last = runShell(fixture.work, run, {
      STAMP_SHA: fixture.stamp,
      SOURCE_SHA: fixture.pin,
      RELEASE_REF: "dev",
      VERSION: "1.1.0",
      OMO_AI_VERSION: "1.1.0",
      GITHUB_SHA: fixture.dispatch,
      GITHUB_OUTPUT: outputFile,
      RUNNER_TEMP: fixture.root,
    })
    if (last.status !== 0) break
  }
  const outputs = Object.fromEntries(
    readFileSync(outputFile, "utf8")
      .split("\n")
      .filter((line) => line.includes("="))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  )
  return { ...last, outputs }
}

function mergeReleasePr(fixture: Fixture): { conflicted: boolean; bundle: string; merge: string } {
  const head = git(fixture.work, "rev-parse", "HEAD")
  git(fixture.seed, "fetch", "-q", join(fixture.root, "work"), head)
  const merged = spawnSync("git", ["merge", "--no-ff", "-q", "-m", "Merge release-state PR", head], {
    cwd: fixture.seed,
    encoding: "utf8",
    env: gitEnv(fixture.seed),
  })
  const conflicted = merged.status !== 0
  if (conflicted) git(fixture.seed, "merge", "--abort")
  return {
    conflicted,
    bundle: readFileSync(join(fixture.seed, BUNDLE), "utf8"),
    merge: git(fixture.seed, "rev-parse", "HEAD"),
  }
}

describe("publish.yml pinned release-state landing (#15513)", () => {
  test("#given a bundle input landed on dev after the pin #when the release-state PR merges #then dev gets fresh bundles and the stamp stays the published source", () => {
    const fixture = createFixture()
    const devHead = landBundleInputOnDev(fixture, "input-b")

    const landing = runLanding(fixture)
    expect(landing.status, landing.output).toBe(0)
    const pr = mergeReleasePr(fixture)

    expect(pr.conflicted).toBe(false)
    expect(pr.bundle).toBe(bundle("input-b", "1.1.0"))
    const head = git(fixture.work, "rev-parse", "HEAD")
    expect(git(fixture.work, "rev-parse", `${head}^1`)).toBe(devHead)
    expect(git(fixture.work, "rev-parse", `${head}^2`)).toBe(fixture.stamp)
    expect(landing.outputs.landing_sha).toBe(head)
    expect(landing.outputs.landing_base).toBe(devHead)
    expect(git(fixture.work, "rev-parse", `${fixture.stamp}^1`)).toBe(fixture.pin)
    expect(git(fixture.seed, "merge-base", "--is-ancestor", fixture.stamp, pr.merge)).toBe("")
  })

  test("#given dev moved again after the first landing #when the landing reruns #then it rebuilds on the new head from the same stamp", () => {
    const fixture = createFixture()
    landBundleInputOnDev(fixture, "input-b")
    expect(runLanding(fixture).status).toBe(0)
    const devHead = landBundleInputOnDev(fixture, "input-c")

    const again = runLanding(fixture)

    expect(again.status, again.output).toBe(0)
    expect(again.outputs.landing_base).toBe(devHead)
    expect(git(fixture.work, "rev-parse", "HEAD^2")).toBe(fixture.stamp)
    expect(mergeReleasePr(fixture)).toMatchObject({ conflicted: false, bundle: bundle("input-c", "1.1.0") })
  })

  test("#given dev edited the release notes the stamp rewrote #when landing #then it refuses instead of resolving prose by hand", () => {
    const fixture = createFixture()
    put(fixture.seed, "CHANGELOG.md", "# Changelog\n\nhand edit\n")
    commitAll(fixture.seed, "docs: edit changelog")
    git(fixture.seed, "push", "-q", "origin", "dev")

    const landing = runLanding(fixture)

    expect(landing.status).not.toBe(0)
    expect(landing.output).toContain("CHANGELOG.md")
    expect(landing.outputs.landing_sha).toBeUndefined()
  })
})
