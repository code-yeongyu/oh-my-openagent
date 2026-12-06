/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { type ChildProcess, spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { removeTreeSync } from "../test-support/remove-tree"

/**
 * Release contract (#15513, #14818): a pinned release stamps the pin, but its release-state PR merges into a `dev` that
 * kept moving. When a bundle input lands on `dev` before that PR is opened, a PR headed by the pin-based stamp conflicts
 * with `dev` or merges stale bundles. publish.yml therefore heads the PR with a landing merge of the stamp into the
 * current base whose release files are regenerated there. This executes the shipped generation steps that run between
 * the stamp's own verification and the credential-bearing publish step, against a real git history, with the
 * repo-specific stamp procedure replaced by a fixture that regenerates one bundle from one input.
 */

const SHELL_TIMEOUT_MS = process.platform === "win32" ? 25_000 : 15_000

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
const BUNDLE = "packages/omo-senpi/plugin/extensions/omo.js"
const bundle = (input: string, version: string) => `bundle(${input})@${version}\n`

const FIXTURE_STAMP_SH = `install_release_dependencies() { :; }
apply_release_stamp() {
  for m in ${MANIFESTS.join(" ")}; do printf '{"version":"%s"}\\n' "$VERSION" > "$m"; done
  printf '{"version":"%s"}\\n' "$OMO_AI_VERSION" > ${NATIVE}
  printf 'bundle(%s)@%s\\n' "$(cat ${INPUT})" "$VERSION" > ${BUNDLE}
  git add ${MANIFESTS.join(" ")} ${NATIVE} ${BUNDLE}
}
`

const scratch: string[] = []
afterEach(() => {
  // Windows can hold a file handle briefly after a git/bash child exits, and Bun ignores rmSync's
  // maxRetries/retryDelay (oven-sh/bun#41480), so retry transient EBUSY/EPERM/ENOTEMPTY via the shared
  // helper without swallowing real leaks (#16310).
  for (const dir of scratch.splice(0)) removeTreeSync(dir, { maxRetries: 10, retryDelay: 200 })
})

function gitEnv(cwd: string, gitConfig: string, caseTmp: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "",
    HOME: cwd,
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    TMPDIR: caseTmp,
    TEMP: caseTmp,
    TMP: caseTmp,
  }
}

function git(cwd: string, gitConfig: string, caseTmp: string, args: readonly string[], input?: string): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    input,
    timeout: SHELL_TIMEOUT_MS,
    windowsHide: true,
    env: gitEnv(cwd, gitConfig, caseTmp),
  })
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(" ")}: status=${result.status} signal=${result.signal ?? "none"} ${result.error?.message ?? ""} ${result.stderr}`.trim(),
    )
  }
  return result.stdout.trim()
}

function put(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), content)
}

function commitAll(cwd: string, gitConfig: string, caseTmp: string, message: string): string {
  git(cwd, gitConfig, caseTmp, ["add", "-A"])
  git(cwd, gitConfig, caseTmp, ["commit", "-q", "-m", message])
  return git(cwd, gitConfig, caseTmp, ["rev-parse", "HEAD"])
}

function fastImportFile(path: string, body: string): string {
  return `M 100644 inline ${path}\ndata ${Buffer.byteLength(body)}\n${body}\n`
}

function fastImportCommit(ref: string, mark: number, message: string, files: string, parentMark?: number): string {
  const from = parentMark === undefined ? "" : `from :${parentMark}\n`
  return `commit ${ref}\nmark :${mark}\ncommitter t <t@t> 1700000000 +0000\ndata ${Buffer.byteLength(message)}\n${message}\n${from}${files}\n`
}

interface Fixture {
  readonly root: string
  readonly tmp: string
  readonly gitConfig: string
  readonly seed: string
  readonly work: string
  readonly pin: string
  readonly stamp: string
  readonly dispatch: string
}

function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "publish-landing-"))
  scratch.push(root)
  const caseTmp = join(root, "tmp")
  mkdirSync(caseTmp, { recursive: true })
  const gitConfig = join(root, "gitconfig")
  // This global config replaces the test preload's, so it repeats what that one sets for every git child (#11742):
  // git >= 2.47 follows a commit, fetch or push with a detached `git maintenance run --auto`, which outlives the test
  // and locks or writes into the scratch repository during teardown (#15495, #16310).
  writeFileSync(
    gitConfig,
    "[user]\n\tname = t\n\temail = t@t\n[init]\n\tdefaultBranch = dev\n[maintenance]\n\tauto = false\n\tautoDetach = false\n[gc]\n\tautoDetach = false\n",
  )
  const origin = join(root, "origin.git")
  git(root, gitConfig, caseTmp, ["init", "-q", "--bare", origin])

  // Build pin, dispatch, and stamp in one fast-import stream (like publish-gate-reuse-origin.ts) so each test
  // stays well inside Windows's 30 s budget without raising timeouts (#16310).
  const pinFiles =
    [...MANIFESTS, NATIVE].map((path) => fastImportFile(path, '{"version":"1.0.0"}\n')).join("") +
    fastImportFile(INPUT, "input-a") +
    fastImportFile(BUNDLE, bundle("input-a", "1.0.0")) +
    fastImportFile("CHANGELOG.md", "# Changelog\n") +
    fastImportFile("changes/unreleased/1.md", "- a fix\n")
  const dispatchFiles =
    fastImportFile(".github/scripts/release-state-stamp.sh", FIXTURE_STAMP_SH) +
    fastImportFile(
      "script/release-state-paths.mjs",
      readFileSync(new URL("./release-state-paths.mjs", import.meta.url), "utf8"),
    )
  const stampFiles =
    [...MANIFESTS, NATIVE].map((path) => fastImportFile(path, '{"version":"1.1.0"}\n')).join("") +
    fastImportFile(BUNDLE, bundle("input-a", "1.1.0")) +
    fastImportFile("CHANGELOG.md", "# Changelog\n\n## [1.1.0]\n- a fix\n") +
    "D changes/unreleased/1.md\n"
  const stream =
    fastImportCommit("refs/heads/dev", 1, "pin", pinFiles) +
    fastImportCommit("refs/heads/dispatch", 2, "dispatch", dispatchFiles) +
    fastImportCommit("refs/heads/release/v1.1.0-source-state", 3, "release: v1.1.0", stampFiles, 1)
  const marks = join(root, "marks")
  git(origin, gitConfig, caseTmp, ["fast-import", "--quiet", `--export-marks=${marks}`], stream)
  const byMark = new Map(
    readFileSync(marks, "utf8")
      .trim()
      .split("\n")
      .map((line) => line.split(" ") as [string, string]),
  )
  const pin = byMark.get(":1") ?? ""
  const dispatch = byMark.get(":2") ?? ""
  const stamp = byMark.get(":3") ?? ""
  if (!pin || !dispatch || !stamp) throw new Error("fast-import did not export expected fixture marks")

  const seed = join(root, "seed")
  const work = join(root, "work")
  git(root, gitConfig, caseTmp, ["clone", "-q", origin, seed])
  git(root, gitConfig, caseTmp, ["clone", "-q", "-b", "release/v1.1.0-source-state", origin, work])
  return { root, tmp: caseTmp, gitConfig, seed, work, pin, stamp, dispatch }
}

function landBundleInputOnDev(fixture: Fixture, input: string): string {
  put(fixture.seed, INPUT, input)
  put(fixture.seed, BUNDLE, bundle(input, "1.0.0"))
  const head = commitAll(fixture.seed, fixture.gitConfig, fixture.tmp, `feat: ${input}`)
  git(fixture.seed, fixture.gitConfig, fixture.tmp, ["push", "-q", "origin", "dev"])
  return head
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH")
  }
}

async function waitForPidExit(pid: number, maxWaitMs: number): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs
  while (isPidAlive(pid)) {
    if (Date.now() >= deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return true
}

async function killProcessTree(child: ChildProcess): Promise<void> {
  if (child.pid === undefined) return
  const killDirect = () => {
    try {
      child.kill("SIGKILL")
    } catch {
      // Already exited.
    }
  }
  if (process.platform !== "win32") {
    try {
      process.kill(-child.pid, "SIGKILL")
      return
    } catch {
      killDirect()
      return
    }
  }
  await new Promise<void>((resolve) => {
    let settled = false
    const finish = (needsFallback: boolean) => {
      if (settled) return
      settled = true
      if (needsFallback) killDirect()
      resolve()
    }
    try {
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      })
      killer.once("error", () => finish(true))
      killer.once("close", (code) => finish(code !== 0))
    } catch {
      finish(true)
    }
  })
}

async function runShell(
  root: string,
  cwd: string,
  script: string,
  gitConfig: string,
  caseTmp: string,
  env: Record<string, string> = {},
  timeoutMs: number = SHELL_TIMEOUT_MS,
): Promise<{ status: number; output: string }> {
  // Match #14805 (publish-gate-reuse-origin.ts runReleaseBash): give Git Bash and native children an existing,
  // per-invocation temp directory inside the case root, and translate RUNNER_TEMP + script path with cygpath -u
  // on Windows so bash never warns about missing /tmp and mktemp stays inside the case root (#16310).
  const runnerTemp = mkdtempSync(join(root, "runner-temp-"))
  const scriptFile = join(runnerTemp, "step.sh")
  writeFileSync(scriptFile, script)
  const command =
    process.platform === "win32"
      ? 'RUNNER_TEMP="$(cygpath -u "$RUNNER_TEMP")"; source "$(cygpath -u "$1")"'
      : 'source "$1"'
  try {
    return await new Promise<{ status: number; output: string }>((resolve, reject) => {
      const child = spawn("bash", ["-eo", "pipefail", "-c", command, "bash", scriptFile], {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
        env: {
          ...gitEnv(cwd, gitConfig, caseTmp),
          ...env,
          RUNNER_TEMP: runnerTemp,
          TMPDIR: runnerTemp,
          TEMP: runnerTemp,
          TMP: runnerTemp,
        },
      })
      const chunks: string[] = []
      let timedOut = false
      let killPromise: Promise<void> | undefined
      let settled = false
      const finish = (result: { status: number; output: string }) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(result)
      }
      child.stdout?.setEncoding("utf8")
      child.stderr?.setEncoding("utf8")
      child.stdout?.on("data", (chunk: string) => chunks.push(chunk))
      child.stderr?.on("data", (chunk: string) => chunks.push(chunk))
      const timer = setTimeout(() => {
        timedOut = true
        killPromise = killProcessTree(child)
      }, timeoutMs)
      child.once("error", (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error)
      })
      child.once("close", (code, signal) => {
        void (killPromise ?? Promise.resolve()).finally(() => {
          let output = chunks.join("")
          if (timedOut) output += `\n[runShell timed out after ${timeoutMs}ms; signal=${signal ?? "none"}]`
          else if (code === null && signal !== null) output += `\n[runShell terminated by signal=${signal}]`
          finish({ status: code ?? -1, output })
        })
      })
    })
  } finally {
    removeTreeSync(runnerTemp, { maxRetries: 10, retryDelay: 200 })
  }
}

async function runLanding(
  fixture: Fixture,
): Promise<{ status: number; output: string; outputs: Record<string, string> }> {
  const outputFile = join(fixture.root, "github-output")
  writeFileSync(outputFile, "")
  let last = { status: 0, output: "" }
  for (const run of landingRuns) {
    last = await runShell(fixture.root, fixture.work, run, fixture.gitConfig, fixture.tmp, {
      STAMP_SHA: fixture.stamp,
      SOURCE_SHA: fixture.pin,
      RELEASE_REF: "dev",
      VERSION: "1.1.0",
      OMO_AI_VERSION: "1.1.0",
      GITHUB_SHA: fixture.dispatch,
      GITHUB_OUTPUT: outputFile,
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
  const head = git(fixture.work, fixture.gitConfig, fixture.tmp, ["rev-parse", "HEAD"])
  git(fixture.seed, fixture.gitConfig, fixture.tmp, ["fetch", "-q", join(fixture.root, "work"), head])
  const merged = spawnSync("git", ["merge", "--no-ff", "-q", "-m", "Merge release-state PR", head], {
    cwd: fixture.seed,
    encoding: "utf8",
    timeout: SHELL_TIMEOUT_MS,
    windowsHide: true,
    env: gitEnv(fixture.seed, fixture.gitConfig, fixture.tmp),
  })
  const conflicted = merged.status !== 0
  if (conflicted) git(fixture.seed, fixture.gitConfig, fixture.tmp, ["merge", "--abort"])
  return {
    conflicted,
    bundle: readFileSync(join(fixture.seed, BUNDLE), "utf8"),
    merge: git(fixture.seed, fixture.gitConfig, fixture.tmp, ["rev-parse", "HEAD"]),
  }
}

describe("publish.yml pinned release-state landing (#15513)", () => {
  test("#given a bundle input landed on dev after the pin #when the release-state PR merges #then dev gets fresh bundles and the stamp stays the published source", async () => {
    const fixture = createFixture()
    const devHead = landBundleInputOnDev(fixture, "input-b")

    const landing = await runLanding(fixture)
    expect(landing.status, landing.output).toBe(0)
    const pr = mergeReleasePr(fixture)

    expect(pr.conflicted).toBe(false)
    expect(pr.bundle).toBe(bundle("input-b", "1.1.0"))
    const head = git(fixture.work, fixture.gitConfig, fixture.tmp, ["rev-parse", "HEAD"])
    expect(git(fixture.work, fixture.gitConfig, fixture.tmp, ["rev-parse", `${head}^1`])).toBe(devHead)
    expect(git(fixture.work, fixture.gitConfig, fixture.tmp, ["rev-parse", `${head}^2`])).toBe(fixture.stamp)
    expect(landing.outputs.landing_sha).toBe(head)
    expect(landing.outputs.landing_base).toBe(devHead)
    expect(git(fixture.work, fixture.gitConfig, fixture.tmp, ["rev-parse", `${fixture.stamp}^1`])).toBe(fixture.pin)
    expect(
      git(fixture.seed, fixture.gitConfig, fixture.tmp, ["merge-base", "--is-ancestor", fixture.stamp, pr.merge]),
    ).toBe("")
  })

  test("#given dev moved again after the first landing #when the landing reruns #then it rebuilds on the new head from the same stamp", async () => {
    const fixture = createFixture()
    landBundleInputOnDev(fixture, "input-b")
    expect((await runLanding(fixture)).status).toBe(0)
    const devHead = landBundleInputOnDev(fixture, "input-c")

    const again = await runLanding(fixture)

    expect(again.status, again.output).toBe(0)
    expect(again.outputs.landing_base).toBe(devHead)
    expect(git(fixture.work, fixture.gitConfig, fixture.tmp, ["rev-parse", "HEAD^2"])).toBe(fixture.stamp)
    expect(mergeReleasePr(fixture)).toMatchObject({ conflicted: false, bundle: bundle("input-c", "1.1.0") })
  })

  test("#given dev edited the release notes the stamp rewrote #when landing #then it refuses instead of resolving prose by hand", async () => {
    const fixture = createFixture()
    put(fixture.seed, "CHANGELOG.md", "# Changelog\n\nhand edit\n")
    commitAll(fixture.seed, fixture.gitConfig, fixture.tmp, "docs: edit changelog")
    git(fixture.seed, fixture.gitConfig, fixture.tmp, ["push", "-q", "origin", "dev"])

    const landing = await runLanding(fixture)

    expect(landing.status).not.toBe(0)
    expect(landing.output).toContain("CHANGELOG.md")
    expect(landing.outputs.landing_sha).toBeUndefined()
  })

  test("#given the hermetic fixture env #when bash runs or times out #then /tmp is owned per case, git maintenance is disabled, and descendants are terminated before cleanup (#16310)", async () => {
    const fixture = createFixture()
    const env = gitEnv(fixture.work, fixture.gitConfig, fixture.tmp)
    expect(existsSync(fixture.tmp)).toBe(true)
    expect(env.TEMP).toBe(fixture.tmp)
    expect(env.TMP).toBe(fixture.tmp)
    expect(env.TMPDIR).toBe(fixture.tmp)
    expect(git(fixture.work, fixture.gitConfig, fixture.tmp, ["config", "--get", "maintenance.auto"])).toBe("false")
    expect(git(fixture.work, fixture.gitConfig, fixture.tmp, ["config", "--get", "maintenance.autoDetach"])).toBe(
      "false",
    )
    expect(git(fixture.work, fixture.gitConfig, fixture.tmp, ["config", "--get", "gc.autoDetach"])).toBe("false")

    const probe = await runShell(
      fixture.root,
      fixture.work,
      'd="$(mktemp -d "$RUNNER_TEMP/probe.XXXXXX")"; printf "%s\\n" "$d"; rm -rf "$d"',
      fixture.gitConfig,
      fixture.tmp,
    )
    expect(probe.status, probe.output).toBe(0)
    expect(probe.output).not.toContain("could not find /tmp")

    const heldDir = join(fixture.root, "held-by-child")
    mkdirSync(heldDir, { recursive: true })
    const pidFile = join(heldDir, "child.pid")
    const timedOut = await runShell(
      fixture.root,
      heldDir,
      `sleep 30 > "${join(heldDir, "held.log").replaceAll("\\", "/")}" &\necho $! > "${pidFile.replaceAll("\\", "/")}"\nwait`,
      fixture.gitConfig,
      fixture.tmp,
      {},
      500,
    )
    expect(timedOut.status).toBe(-1)
    expect(timedOut.output).toContain("timed out")
    if (process.platform !== "win32" && existsSync(pidFile)) {
      const childPid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10)
      if (Number.isInteger(childPid) && childPid > 0) {
        expect(await waitForPidExit(childPid, 2_000)).toBe(true)
      }
    }
    removeTreeSync(heldDir, { maxRetries: 10, retryDelay: 200 })
    expect(existsSync(heldDir)).toBe(false)
    expect(readdirSync(fixture.root).filter((entry) => entry.startsWith("runner-temp-"))).toEqual([])
  })
})
