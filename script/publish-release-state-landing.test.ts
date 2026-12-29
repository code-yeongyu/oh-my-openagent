/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { removeTreeSync } from "../test-support/remove-tree"
import {
  hermeticGitEnv,
  POSIX_WORKFLOW_ONLY,
  runWorkflowBashAsync,
  writeHermeticGitConfig,
} from "./fixtures/workflow-shell"
import { RELEASE_SCHEMA_FILES } from "./release-state-paths.mjs"

/**
 * Release contract (#15513, #14818): a pinned release stamps the pin, but its release-state PR merges into a `dev` that
 * kept moving. When a bundle input lands on `dev` before that PR is opened, a PR headed by the pin-based stamp conflicts
 * with `dev` or merges stale bundles. The reconciler therefore heads the PR with a landing merge of the stamp into the
 * current base and regenerates the release files there. Run the shipped generator against real Git history,
 * replacing only the repo-specific stamp procedure with a fixture that rebuilds one bundle from one input.
 */

const SHELL_TIMEOUT_MS = process.platform === "win32" ? 25_000 : 15_000

const generator = fileURLToPath(new URL("./release-state-generation.ts", import.meta.url))

const MANIFESTS = [
  "package.json",
  "packages/omo-senpi/package.json",
  "packages/omo-senpi/plugin/package.json",
  "packages/omo-codex/package.json",
  "packages/omo-codex/plugin/package.json",
  "packages/omo-codex/plugin/.codex-plugin/plugin.json",
]
const NATIVE = "packages/omo-native/package.json"
const INPUT = "packages/omo-native/src/input.ts"
const BUNDLE = "packages/omo-native/bin/lib/service-auth.generated.js"
const RETIRED_BUNDLE = "packages/omo-senpi/plugin/extensions/omo.js"
const bundle = (input: string, version: string) => `bundle(${input})@${version}\n`
// omo-sdk chunks are named for their content (#15857), so dev and the stamp each rename the pin's chunk (#16495).
// The shared body keeps the renames similar enough for git's rename detection to pair them.
const CHUNK_DIR = "packages/omo-senpi/plugin/runtime/omo-sdk"
const SDK_STAMP = `${CHUNK_DIR}/stamp.json`
const POLICY = "script/regenerable-dev-artifacts.mjs"
const CHUNK_SHARED = Array.from({ length: 30 }, (_, line) => `shared runtime line ${line}\n`).join("")
const chunkBody = (input: string, version: string) => `${CHUNK_SHARED}${bundle(input, version)}`
const chunkPath = (input: string, version: string) => {
  const body = chunkBody(input, version)
  const blob = createHash("sha1")
    .update(`blob ${Buffer.byteLength(body)}\0`)
    .update(body)
    .digest("hex")
  return `${CHUNK_DIR}/chunk-${blob.slice(0, 8)}-AAAAAAAAAAAAAAAA.js`
}

const FIXTURE_STAMP_SH = `install_release_dependencies() { :; }
apply_release_stamp() {
  for m in ${MANIFESTS.join(" ")}; do printf '{"version":"%s"}\\n' "$VERSION" > "$m"; done
  printf '{"version":"%s"}\\n' "$OMO_AI_VERSION" > ${NATIVE}
  printf 'bundle(%s)@%s\\n' "$(cat ${INPUT})" "$VERSION" > ${BUNDLE}
  if ! git cat-file -e "\${RELEASE_STATE_BASE_SHA:-HEAD}:${POLICY}" 2>/dev/null; then
    rm -f ${CHUNK_DIR}/chunk-*.js
    body="$(mktemp)"
    printf '%s' '${CHUNK_SHARED}' > "$body"
    printf 'bundle(%s)@%s\\n' "$(cat ${INPUT})" "$VERSION" >> "$body"
    chunk="chunk-$(git hash-object "$body" | cut -c1-8)-AAAAAAAAAAAAAAAA.js"
    mv "$body" "${CHUNK_DIR}/$chunk"
    git add -A ${CHUNK_DIR}
  fi
  for schema in ${RELEASE_SCHEMA_FILES.join(" ")}; do
    printf 'schema(%s)\\n' "$(cat ${INPUT})" > "$schema"
  done
  git add -A ${MANIFESTS.join(" ")} ${NATIVE} ${BUNDLE} ${RELEASE_SCHEMA_FILES.join(" ")}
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
  return hermeticGitEnv({ home: cwd, gitConfig, tempDir: caseTmp })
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
  writeHermeticGitConfig(gitConfig, "[user]\n\tname = t\n\temail = t@t\n[init]\n\tdefaultBranch = dev\n")
  const origin = join(root, "origin.git")
  git(root, gitConfig, caseTmp, ["init", "-q", "--bare", origin])

  // Build pin, dispatch, and stamp in one fast-import stream (like publish-gate-reuse-origin.ts) so each test
  // stays well inside Windows's 30 s budget without raising timeouts (#16310).
  const pinFiles =
    [...MANIFESTS, NATIVE].map((path) => fastImportFile(path, '{"version":"1.0.0"}\n')).join("") +
    fastImportFile(INPUT, "input-a") +
    fastImportFile(BUNDLE, bundle("input-a", "1.0.0")) +
    fastImportFile(RETIRED_BUNDLE, "legacy bundle\n") +
    fastImportFile(SDK_STAMP, "{}\n") +
    fastImportFile(chunkPath("input-a", "1.0.0"), chunkBody("input-a", "1.0.0")) +
    RELEASE_SCHEMA_FILES.map((path) => fastImportFile(path, "schema(before cut)\n")).join("") +
    fastImportFile("CHANGELOG.md", "# Changelog\n\n## [Unreleased]\n") +
    fastImportFile("changes/unreleased/1.md", "A fix. (#1)\n")
  const dispatchFiles = fastImportFile(".github/scripts/release-state-stamp.sh", FIXTURE_STAMP_SH)
  const stampFiles =
    [...MANIFESTS, NATIVE].map((path) => fastImportFile(path, '{"version":"1.1.0"}\n')).join("") +
    fastImportFile(BUNDLE, bundle("input-a", "1.1.0")) +
    fastImportFile(RETIRED_BUNDLE, "legacy bundle pinned at release\n") +
    `D ${chunkPath("input-a", "1.0.0")}\n` +
    fastImportFile(chunkPath("input-a", "1.1.0"), chunkBody("input-a", "1.1.0")) +
    RELEASE_SCHEMA_FILES.map((path) => fastImportFile(path, "schema(input-a)\n")).join("") +
    fastImportFile(
      "CHANGELOG.md",
      "# Changelog\n\n## [Unreleased]\n\n## [1.1.0] - 2026-12-19\n\nA fix. (#1) ([#1](https://github.com/code-yeongyu/oh-my-openagent/pull/1))\n\n",
    ) +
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

function landBundleInputOnDev(fixture: Fixture, input: string, migrated = false): string {
  put(fixture.seed, INPUT, input)
  put(fixture.seed, BUNDLE, bundle(input, "1.0.0"))
  const g = (...args: string[]) => git(fixture.seed, fixture.gitConfig, fixture.tmp, args)
  g("rm", "-qr", "--ignore-unmatch", CHUNK_DIR)
  if (migrated) {
    g("rm", "-q", "--ignore-unmatch", RETIRED_BUNDLE)
    put(fixture.seed, POLICY, "export {}\n")
  } else {
    put(fixture.seed, SDK_STAMP, "{}\n")
    put(fixture.seed, chunkPath(input, "1.0.0"), chunkBody(input, "1.0.0"))
  }
  const head = commitAll(fixture.seed, fixture.gitConfig, fixture.tmp, `feat: ${input}`)
  git(fixture.seed, fixture.gitConfig, fixture.tmp, ["push", "-q", "origin", "dev"])
  return head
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
  return await runWorkflowBashAsync(root, cwd, script, { ...gitEnv(cwd, gitConfig, caseTmp), ...env }, timeoutMs)
}

async function runLanding(
  fixture: Fixture,
): Promise<{ status: number; output: string; outputs: Record<string, string> }> {
  const outputFile = join(fixture.root, "github-output")
  writeFileSync(outputFile, "")
  const g = (...args: string[]) => git(fixture.work, fixture.gitConfig, fixture.tmp, args)
  g("fetch", "-q", "origin", "dev", "--tags")
  g("checkout", "--force", "-q", "--detach", "origin/dev")
  const last = await runShell(fixture.root, fixture.work, 'bun "$GENERATOR"', fixture.gitConfig, fixture.tmp, {
    GENERATOR: generator,
    STAMP_SHA: fixture.stamp,
    VERSION: JSON.parse(g("show", `${fixture.stamp}:package.json`)).version,
    OMO_AI_VERSION: JSON.parse(g("show", `${fixture.stamp}:${NATIVE}`)).version,
    GITHUB_SHA: fixture.dispatch,
    GITHUB_OUTPUT: outputFile,
    RELEASE_STATE_BASE_SHA: fixture.pin,
  })
  const outputs = Object.fromEntries(
    readFileSync(outputFile, "utf8")
      .split("\n")
      .filter((line) => line.includes("="))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  )
  if (last.status === 0) g("checkout", "-q", "--force", "--detach", outputs.landing_sha)
  return { ...last, outputs }
}

function mergeReleasePr(fixture: Fixture): {
  conflicted: boolean
  bundle: string
  chunks: readonly string[]
  retiredPresent: boolean
  merge: string
} {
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
  const sdk = join(fixture.seed, CHUNK_DIR)
  return {
    conflicted,
    bundle: readFileSync(join(fixture.seed, BUNDLE), "utf8"),
    retiredPresent: existsSync(join(fixture.seed, RETIRED_BUNDLE)),
    chunks: existsSync(sdk)
      ? readdirSync(sdk).filter((name) => name.startsWith("chunk-")).map((name) => `${CHUNK_DIR}/${name}`)
      : [],
    merge: git(fixture.seed, fixture.gitConfig, fixture.tmp, ["rev-parse", "HEAD"]),
  }
}

describe.skipIf(POSIX_WORKFLOW_ONLY)("publish.yml pinned release-state landing (#15513)", () => {
  test("#given a Native input landed on dev after the pin #when the release-state PR merges #then Native output refreshes and legacy Senpi output stays deleted", async () => {
    const fixture = createFixture()
    const devHead = landBundleInputOnDev(fixture, "input-b", true)

    const landing = await runLanding(fixture)
    expect(landing.status, landing.output).toBe(0)
    const pr = mergeReleasePr(fixture)

    expect(pr.conflicted).toBe(false)
    expect(pr.bundle).toBe(bundle("input-b", "1.1.0"))
    expect(pr.retiredPresent).toBe(false)
    expect(pr.chunks).toEqual([])
    for (const path of RELEASE_SCHEMA_FILES)
      expect(readFileSync(join(fixture.seed, path), "utf8")).toBe("schema(input-a)\n")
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
    expect(mergeReleasePr(fixture)).toMatchObject({
      conflicted: false,
      bundle: bundle("input-c", "1.1.0"),
      chunks: [chunkPath("input-c", "1.1.0")],
    })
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
})

test.skipIf(POSIX_WORKFLOW_ONLY)(
  "#given two cuts sharing a fragment #when the first lands before the second #then every note lands once and post-cut work stays pending (#17304)",
  async () => {
    const { renderReleaseLogs } = await import("./stamp-release-changelog.ts")
    const f = createFixture()
    const g = (...args: string[]) => git(f.seed, f.gitConfig, f.tmp, args)
    const commit = (message: string) => commitAll(f.seed, f.gitConfig, f.tmp, message)
    const log = "packages/omo-senpi/changes.md"
    const fragment = (pr: number) => `changes/unreleased/${pr}.md`
    const entry = (pr: number) => ({
      pr,
      content: `Fix ${pr}.\n\n<!-- changes-log: ${log} -->\n## 2026-12-19 - Fix ${pr}`,
    })
    const a = entry(1),
      b = entry(2),
      c = entry(3)
    const root = "# Changelog\n\n## [Unreleased]\n\n## [1.0.0] - 2026-12-18\n\nEarlier.\n"
    const pkg = "# Package notes\n"
    const first = renderReleaseLogs([a], root, "1.0.1", "2026-12-19", () => pkg)
    const second = renderReleaseLogs([b, a], root, "1.1.0", "2026-12-19", () => pkg)
    function packageLog(notes: typeof first): string {
      const text = notes.logs.get(log)
      if (!text) throw new Error(`missing ${log}`)
      return text
    }
    const expected = renderReleaseLogs([b], first.stamped, "1.1.0", "2026-12-19", () => packageLog(first))
    async function cut(version: string, notes: typeof first, ids: number[]) {
      const result = await runShell(f.root, f.seed, `${FIXTURE_STAMP_SH}\napply_release_stamp`, f.gitConfig, f.tmp, {
        VERSION: version,
        OMO_AI_VERSION: version,
      })
      expect(result.status, result.output).toBe(0)
      put(f.seed, "CHANGELOG.md", notes.stamped)
      put(f.seed, log, packageLog(notes))
      g("rm", "--", ...ids.map(fragment))
      const sha = commit(`release: v${version}`)
      g("tag", `v${version}`, sha)
      return sha
    }
    put(f.seed, "CHANGELOG.md", root)
    put(f.seed, log, pkg)
    put(f.seed, fragment(1), a.content)
    commit("A")
    g("switch", "-c", "earlier")
    await cut("1.0.1", first, [1])
    g("switch", "dev")
    put(f.seed, fragment(2), b.content)
    const pin = commit("B")
    g("switch", "-c", "later")
    const stamp = await cut("1.1.0", second, [1, 2])
    g("switch", "dev")
    g("merge", "--no-ff", "-m", "land 1.0.1", "earlier")
    put(f.seed, fragment(3), c.content)
    const base = commit("C after both cuts")
    g("push", "-q", "origin", "dev", "--tags")
    git(f.work, f.gitConfig, f.tmp, ["fetch", "-q", "origin", "--tags"])
    const landing = await runLanding({ ...f, pin, stamp })
    expect(landing.status, landing.output).toBe(0)
    expect(git(f.work, f.gitConfig, f.tmp, ["show", "-s", "--format=%P", "HEAD"])).toBe(`${base} ${stamp}`)
    expect(mergeReleasePr(f).conflicted).toBe(false)
    expect(readFileSync(join(f.seed, "CHANGELOG.md"), "utf8")).toBe(expected.stamped)
    expect(readFileSync(join(f.seed, log), "utf8")).toBe(packageLog(expected))
    expect(g("ls-files", "changes/unreleased")).toBe(fragment(3))
    expect(g("show", `HEAD:${fragment(3)}`)).toBe(c.content)
  },
)
