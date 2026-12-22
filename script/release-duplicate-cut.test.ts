/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { removeTreeSync } from "../test-support/remove-tree"
import { hermeticGitEnv, POSIX_WORKFLOW_ONLY, writeHermeticGitConfig } from "./fixtures/workflow-shell"
import { renderReleaseLogs } from "./stamp-release-changelog.ts"

const admissionPath = fileURLToPath(new URL("../.github/scripts/release-source-admission.sh", import.meta.url))
const planModuleUrl = new URL("./release-state-plan.ts", import.meta.url).href
const SHELL_TIMEOUT_MS = 20_000

const scratch: string[] = []
afterEach(() => {
  for (const dir of scratch.splice(0)) removeTreeSync(dir, { maxRetries: 10, retryDelay: 200 })
})

function put(root: string, rel: string, content: string): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true })
  writeFileSync(join(root, rel), content)
}

function runGit(cwd: string, env: Record<string, string>, args: readonly string[]): string {
  const res = spawnSync("git", args, { cwd, env, encoding: "utf8", timeout: SHELL_TIMEOUT_MS, windowsHide: true })
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`)
  return res.stdout.trim()
}

function buildDuplicateCutRepo() {
  const root = mkdtempSync(join(tmpdir(), "omo-reg007-dup-cut-"))
  scratch.push(root)
  const bare = join(root, "origin.git")
  const seed = join(root, "seed")
  const work = join(root, "work")
  const tmp = join(root, "tmp")
  mkdirSync(bare, { recursive: true })
  mkdirSync(seed, { recursive: true })
  mkdirSync(work, { recursive: true })
  mkdirSync(tmp, { recursive: true })
  const gitConfig = join(root, ".gitconfig")
  writeHermeticGitConfig(gitConfig, "[user]\n  name = Test\n  email = test@example.com\n")
  const env = hermeticGitEnv({ home: root, gitConfig, tempDir: tmp })
  const g = (cwd: string, ...args: string[]) => runGit(cwd, env, args)

  g(bare, "init", "--bare", "-q")
  g(seed, "init", "-q", "-b", "dev")
  g(seed, "remote", "add", "origin", bare)

  const manifests = [
    "package.json",
    "packages/omo-native/package.json",
    "packages/omo-senpi/package.json",
    "packages/omo-senpi/plugin/package.json",
    "packages/omo-codex/package.json",
    "packages/omo-codex/plugin/package.json",
    "packages/omo-codex/plugin/.codex-plugin/plugin.json",
  ]
  const writeVersion = (ver: string) => {
    for (const m of manifests) put(seed, m, `{"version":"${ver}"}\n`)
  }
  const commitAll = (msg: string) => {
    g(seed, "add", "-A")
    g(seed, "commit", "-q", "-m", msg)
    return g(seed, "rev-parse", "HEAD")
  }

  const baseChangelog = "# Changelog\n\n## [Unreleased]\n\n## [5.1.168] - 2026-12-20\n\nEarlier.\n"
  writeVersion("5.1.168")
  put(seed, "CHANGELOG.md", baseChangelog)
  const frag17438 = "### Tests\n\n- Isolate WAL reader lock budget.\n"
  const frag17481 = "### Fixed\n\n- Pin Senpi integrity hashes.\n"
  put(seed, "changes/unreleased/17438.md", frag17438)
  put(seed, "changes/unreleased/17481.md", frag17481)
  const base168 = commitAll("dev base at v5.1.168 with 17438 and 17481")
  g(seed, "branch", "master", base168)
  g(seed, "tag", "v5.1.168", base168)

  const cutRelease = (
    branch: string,
    fromRef: string,
    ver: string,
    frags: Array<{ pr: number; content: string }>,
    curLog: string,
  ) => {
    g(seed, "switch", "-q", "-c", branch, fromRef)
    writeVersion(ver)
    const { stamped } = renderReleaseLogs(frags, curLog, ver, "2026-12-21", () => null)
    put(seed, "CHANGELOG.md", stamped)
    g(seed, "rm", "-q", "--", ...frags.map((f) => `changes/unreleased/${f.pr}.md`))
    const sha = commitAll(`release: v${ver}`)
    g(seed, "tag", `v${ver}`, sha)
    return { sha, stamped }
  }

  // Cut twice from the exact same base (replaying v5.1.169 and duplicate v5.1.170 from 573e7885f6).
  const r169 = cutRelease(
    "cut-169",
    base168,
    "5.1.169",
    [
      { pr: 17438, content: frag17438 },
      { pr: 17481, content: frag17481 },
    ],
    baseChangelog,
  )
  const r170 = cutRelease(
    "cut-170",
    base168,
    "5.1.170",
    [
      { pr: 17438, content: frag17438 },
      { pr: 17481, content: frag17481 },
    ],
    baseChangelog,
  )

  g(seed, "switch", "-q", "dev")
  g(seed, "push", "-q", "origin", "dev", "master", "--tags")
  g(work, "clone", "-q", bare, ".")
  g(work, "fetch", "-q", "origin", "--tags")

  return { root, bare, seed, work, tmp, env, g, base168, r169, r170, cutRelease, writeVersion, commitAll }
}

describe("REG-007 duplicate cut from the same base (#17328)", () => {
  test.skipIf(POSIX_WORKFLOW_ONLY)(
    "#given v5.1.169 was cut and is still unlanded on dev #when a second cut tries to start from the same base #then release admission refuses the overlapping cut",
    () => {
      const f = buildDuplicateCutRepo()
      // Remove v5.1.170 tag so only unlanded v5.1.169 exists when the second cut attempts admission.
      f.g(f.work, "tag", "-d", "v5.1.170")

      const refused = spawnSync(
        "bash",
        ["-euo", "pipefail", "-c", `source "${admissionPath}" && admit_release_source`],
        {
          cwd: f.work,
          encoding: "utf8",
          timeout: SHELL_TIMEOUT_MS,
          env: {
            ...f.env,
            SOURCE_SHA: f.base168,
            RELEASE_CHANNEL: "beta",
            LAZYCODEX_ONLY: "false",
            PREPARED_RELEASE_SHA: "",
            GITHUB_SHA: f.base168,
          },
        },
      )

      expect(refused.status).not.toBe(0)
      const combined = `${refused.stdout}${refused.stderr}`
      expect(combined).toContain("v5.1.169")
      expect(combined).toContain("changes/unreleased/17438.md")

      // Control: tagged child re-admitting its own prepared stamp still passes.
      const child = spawnSync("bash", ["-euo", "pipefail", "-c", `source "${admissionPath}" && admit_release_source`], {
        cwd: f.work,
        encoding: "utf8",
        timeout: SHELL_TIMEOUT_MS,
        env: {
          ...f.env,
          SOURCE_SHA: f.base168,
          RELEASE_CHANNEL: "beta",
          LAZYCODEX_ONLY: "false",
          PREPARED_RELEASE_SHA: f.r169.sha,
          GITHUB_SHA: f.r169.sha,
        },
      })
      expect(child.status, child.stdout + child.stderr).toBe(0)
    },
  )

  test.skipIf(POSIX_WORKFLOW_ONLY)(
    "#given v5.1.169 landed on dev after duplicate v5.1.170 was cut from the same base #when planLandings runs #then v5.1.170 is retired without wedging later v5.1.171 and future cuts are admitted",
    () => {
      const f = buildDuplicateCutRepo()

      // Land v5.1.169 onto dev (exactly as #17498 merged onto dev).
      f.g(f.seed, "switch", "-q", "dev")
      f.g(f.seed, "merge", "-q", "--no-ff", "-m", "Land release v5.1.169 on dev", f.r169.sha)
      const frag17521 = "### Fixed\n\n- Serialize team task status updates.\n"
      put(f.seed, "changes/unreleased/17521.md", frag17521)
      const devAfter169 = f.commitAll("feat: land 17521 after v5.1.169")

      // Cut a later valid release v5.1.171 on top of devAfter169 (not yet landed).
      const r171 = f.cutRelease("cut-171", devAfter169, "5.1.171", [{ pr: 17521, content: frag17521 }], f.r169.stamped)
      f.g(f.seed, "switch", "-q", "dev")
      f.g(f.seed, "push", "-q", "origin", "dev", "--tags")
      f.g(f.work, "fetch", "-q", "origin", "--tags")

      // Run real planLandings in f.work so git commands inspect our real fixture repo.
      const probe = spawnSync(
        "bun",
        [
          "-e",
          `import { planLandings } from "${planModuleUrl}";
         const plan = planLandings(new Set(["v5.1.168", "v5.1.169", "v5.1.170", "v5.1.171"]), []);
         console.log(JSON.stringify(plan));`,
        ],
        { cwd: f.work, env: f.env, encoding: "utf8", timeout: SHELL_TIMEOUT_MS, windowsHide: true },
      )

      expect(probe.status, probe.stdout + probe.stderr).toBe(0)
      const plan = JSON.parse(probe.stdout.trim().split("\n").at(-1) ?? "{}")
      expect(plan.selected?.tag).toBe("v5.1.171")
      expect(plan.selected?.stamp).toBe(r171.sha)

      // Control: once v5.1.171 is removed, a fresh cut on devAfter169 is NOT blocked by superseded v5.1.170.
      if (!POSIX_WORKFLOW_ONLY) {
        f.g(f.work, "tag", "-d", "v5.1.171")
        const admitted = spawnSync(
          "bash",
          ["-euo", "pipefail", "-c", `source "${admissionPath}" && admit_release_source`],
          {
            cwd: f.work,
            encoding: "utf8",
            timeout: SHELL_TIMEOUT_MS,
            env: {
              ...f.env,
              SOURCE_SHA: devAfter169,
              RELEASE_CHANNEL: "beta",
              LAZYCODEX_ONLY: "false",
              PREPARED_RELEASE_SHA: "",
              GITHUB_SHA: devAfter169,
            },
          },
        )
        expect(admitted.status, admitted.stdout + admitted.stderr).toBe(0)
      }
    },
  )

  test.skipIf(POSIX_WORKFLOW_ONLY)(
    "#given a shallow checkout (git clone --depth 1 + shallow fetch --tags) where stamp^1 is missing #when admit_release_source runs #then it deepens or fails closed and refuses duplicate cut with exit 1",
    () => {
      const f = buildDuplicateCutRepo()
      // Advance dev by one commit while v5.1.169 is still unlanded (changes/unreleased/17438.md still pending on devHead).
      f.g(f.seed, "switch", "-q", "dev")
      put(f.seed, "README.md", "post-cut dev commit\n")
      const devHead = f.commitAll("chore: unrelated dev commit while v5.1.169 unlanded")
      f.g(f.seed, "push", "-q", "origin", "dev")

      const shallow = join(f.root, "shallow-work")
      // Real shallow clone (--no-local prevents git from ignoring --depth 1 on local paths) + shallow tag fetch
      f.g(f.root, "clone", "-q", "--no-local", "--depth", "1", "--branch", "dev", f.bare, shallow)
      f.g(shallow, "fetch", "-q", "--depth", "1", "--force", "--tags", "origin", "dev")

      // Verify shallow precondition: checkout is shallow and unlanded stamp parent is absent locally
      expect(f.g(shallow, "rev-parse", "--is-shallow-repository")).toBe("true")
      const parentBefore = spawnSync("git", ["cat-file", "-e", `${f.r169.sha}^1^{commit}`], {
        cwd: shallow,
        env: f.env,
        encoding: "utf8",
      })
      expect(parentBefore.status).not.toBe(0)

      // Case 1: origin reachable -> admission deepens stamp^1 and refuses the overlapping cut (exit 1)
      const refusedDeepened = spawnSync(
        "bash",
        ["-euo", "pipefail", "-c", `source "${admissionPath}" && admit_release_source`],
        {
          cwd: shallow,
          encoding: "utf8",
          timeout: SHELL_TIMEOUT_MS,
          env: {
            ...f.env,
            SOURCE_SHA: devHead,
            RELEASE_CHANNEL: "beta",
            LAZYCODEX_ONLY: "false",
            PREPARED_RELEASE_SHA: "",
            GITHUB_SHA: devHead,
          },
        },
      )
      expect(refusedDeepened.status, refusedDeepened.stdout + refusedDeepened.stderr).toBe(1)
      expect(refusedDeepened.stdout + refusedDeepened.stderr).toContain("v5.1.169")
      expect(refusedDeepened.stdout + refusedDeepened.stderr).toContain("changes/unreleased/17438.md")

      // Case 2: origin unreachable (unprovable stamp^1) -> admission fails closed with exit 1
      const shallowOffline = join(f.root, "shallow-offline")
      f.g(f.root, "clone", "-q", "--no-local", "--depth", "1", "--branch", "dev", f.bare, shallowOffline)
      f.g(shallowOffline, "fetch", "-q", "--depth", "1", "--force", "--tags", "origin", "dev")
      f.g(shallowOffline, "remote", "set-url", "origin", join(f.root, "missing-origin.git"))
      const refusedOffline = spawnSync(
        "bash",
        ["-euo", "pipefail", "-c", `source "${admissionPath}" && admit_release_source`],
        {
          cwd: shallowOffline,
          encoding: "utf8",
          timeout: SHELL_TIMEOUT_MS,
          env: {
            ...f.env,
            SOURCE_SHA: devHead,
            RELEASE_CHANNEL: "beta",
            LAZYCODEX_ONLY: "false",
            PREPARED_RELEASE_SHA: "",
            GITHUB_SHA: devHead,
          },
        },
      )
      expect(refusedOffline.status, refusedOffline.stdout + refusedOffline.stderr).toBe(1)
      expect(refusedOffline.stdout + refusedOffline.stderr).toContain("parent commit")
    },
  )
})
