/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { removeTreeSync } from "../test-support/remove-tree"
import { hermeticGitEnv, POSIX_WORKFLOW_ONLY, writeHermeticGitConfig } from "./fixtures/workflow-shell"
import { renderReleaseLogs } from "./stamp-release-changelog.ts"

const planModuleUrl = new URL("./release-state-plan.ts", import.meta.url).href
const TIMEOUT_MS = 20_000
const MANIFESTS = [
  "package.json",
  "packages/omo-native/package.json",
  "packages/omo-senpi/package.json",
  "packages/omo-senpi/plugin/package.json",
  "packages/omo-codex/package.json",
  "packages/omo-codex/plugin/package.json",
  "packages/omo-codex/plugin/.codex-plugin/plugin.json",
]
const BASE_LOG = "# Changelog\n\n## [Unreleased]\n\n## [5.1.171] - 2026-12-20\n\nEarlier.\n"
const FRAG_17068 = "### Fixed\n\n- Released in v5.1.172.\n"
const FRAG_17535 = "### Fixed\n\n- Merged after the v5.1.172 pin, then auto-reverted.\n"

const scratch: string[] = []
afterEach(() => {
  for (const dir of scratch.splice(0)) removeTreeSync(dir, { maxRetries: 10, retryDelay: 200 })
})

// dev at v5.1.171 carries 17068; v5.1.172 is cut from that commit and published but not yet landed on dev.
function buildRepo() {
  const root = mkdtempSync(join(tmpdir(), "omo-17564-revert-"))
  scratch.push(root)
  const [bare, seed, work, tmp] = ["origin.git", "seed", "work", "tmp"].map((name) => join(root, name))
  for (const dir of [bare, seed, work, tmp]) mkdirSync(dir, { recursive: true })
  const gitConfig = join(root, ".gitconfig")
  writeHermeticGitConfig(gitConfig, "[user]\n  name = Test\n  email = test@example.com\n")
  const env = hermeticGitEnv({ home: root, gitConfig, tempDir: tmp })
  const g = (cwd: string, ...args: string[]) => {
    const res = spawnSync("git", args, { cwd, env, encoding: "utf8", timeout: TIMEOUT_MS, windowsHide: true })
    if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`)
    return res.stdout.trim()
  }
  const put = (rel: string, content: string) => {
    mkdirSync(dirname(join(seed, rel)), { recursive: true })
    writeFileSync(join(seed, rel), content)
  }
  const commit = (msg: string) => {
    g(seed, "add", "-A")
    g(seed, "commit", "-q", "-m", msg)
    return g(seed, "rev-parse", "HEAD")
  }
  const cut = (from: string, ver: string, frags: Array<{ pr: number; content: string }>) => {
    g(seed, "switch", "-q", "-c", `cut-${ver}`, from)
    for (const m of MANIFESTS) put(m, `{"version":"${ver}"}\n`)
    put("CHANGELOG.md", renderReleaseLogs(frags, BASE_LOG, ver, "2026-12-21", () => null).stamped)
    g(seed, "rm", "-q", "--", ...frags.map((f) => `changes/unreleased/${f.pr}.md`))
    const sha = commit(`release: v${ver}`)
    g(seed, "tag", `v${ver}`, sha)
    g(seed, "switch", "-q", "dev")
    return sha
  }
  const plan = (published: string[]) => {
    g(seed, "push", "-q", "--force", "origin", "dev", "master", "--tags")
    g(work, "fetch", "-q", "--force", "origin", "--tags", "+refs/heads/*:refs/remotes/origin/*")
    const script = `import { planLandings } from "${planModuleUrl}";
      console.log(JSON.stringify(planLandings(new Set(${JSON.stringify(published)}), [])));`
    const res = spawnSync("bun", ["-e", script], {
      cwd: work,
      env,
      encoding: "utf8",
      timeout: TIMEOUT_MS,
      windowsHide: true,
    })
    const output = `${res.stdout}${res.stderr}`
    const selected: string | undefined =
      res.status === 0 ? JSON.parse(res.stdout.trim().split("\n").at(-1) ?? "{}").selected?.tag : undefined
    return { status: res.status, output, selected }
  }

  g(bare, "init", "--bare", "-q")
  g(seed, "init", "-q", "-b", "dev")
  g(seed, "remote", "add", "origin", bare)
  for (const m of MANIFESTS) put(m, `{"version":"5.1.171"}\n`)
  put("CHANGELOG.md", BASE_LOG)
  put("changes/unreleased/17068.md", FRAG_17068)
  const base = commit("dev at v5.1.171 with 17068")
  g(seed, "branch", "master", base)
  g(seed, "tag", "v5.1.171", base)
  const stamp172 = cut(base, "5.1.172", [{ pr: 17068, content: FRAG_17068 }])
  g(work, "init", "-q")
  g(work, "remote", "add", "origin", bare)
  return { g, seed, put, commit, cut, plan, stamp172 }
}

describe("projectNotes replays normal dev edits of unreleased fragments (#17564)", () => {
  test.skipIf(POSIX_WORKFLOW_ONLY)(
    "#given a fragment merged after the v5.1.172 pin and then auto-reverted on dev #when planLandings runs #then v5.1.172 is still selected for landing",
    () => {
      const f = buildRepo()
      f.put("changes/unreleased/17535.md", FRAG_17535)
      f.commit("feat: #17535 after the v5.1.172 pin")
      f.g(f.seed, "rm", "-q", "changes/unreleased/17535.md")
      f.commit("Revert #17535 (auto-revert #17545)")

      const result = f.plan(["v5.1.171", "v5.1.172"])

      expect(result.status, result.output).toBe(0)
      expect(result.selected).toBe("v5.1.172")
    },
  )

  test.skipIf(POSIX_WORKFLOW_ONLY)(
    "#given a post-pin fragment edited on dev before release #when planLandings runs #then v5.1.172 is still selected",
    () => {
      const f = buildRepo()
      f.put("changes/unreleased/17535.md", FRAG_17535)
      f.commit("feat: #17535 after the v5.1.172 pin")
      f.put("changes/unreleased/17535.md", "### Fixed\n\n- Reworded on dev.\n")
      f.commit("docs: reword the #17535 fragment")

      const result = f.plan(["v5.1.171", "v5.1.172"])

      expect(result.status, result.output).toBe(0)
      expect(result.selected).toBe("v5.1.172")
    },
  )

  test.skipIf(POSIX_WORKFLOW_ONLY)(
    "#given the cut's own fragment deleted on dev without a release #when planLandings runs #then projection fails closed on that fragment",
    () => {
      const f = buildRepo()
      f.g(f.seed, "rm", "-q", "changes/unreleased/17068.md")
      f.commit("chore: drop the unreleased 17068 note")

      const result = f.plan(["v5.1.171", "v5.1.172"])

      expect(result.status).not.toBe(0)
      expect(result.output).toContain("unexpected release-note change: changes/unreleased/17068.md")
    },
  )

  test.skipIf(POSIX_WORKFLOW_ONLY)(
    "#given the cut's own fragment edited on dev without a release #when planLandings runs #then projection fails closed on that fragment",
    () => {
      const f = buildRepo()
      f.put("changes/unreleased/17068.md", "### Fixed\n\n- Rewritten after the cut.\n")
      f.commit("docs: rewrite the 17068 note after the cut")

      const result = f.plan(["v5.1.171", "v5.1.172"])

      expect(result.status).not.toBe(0)
      expect(result.output).toContain("unexpected release-note change: changes/unreleased/17068.md")
    },
  )

  test.skipIf(POSIX_WORKFLOW_ONLY)(
    "#given v5.1.172 landed between the v5.1.173 pin and dev #when dev resurrects a consumed fragment #then projecting v5.1.173 fails closed",
    () => {
      const f = buildRepo()
      const frag17600 = "### Fixed\n\n- Ships in v5.1.173.\n"
      f.put("changes/unreleased/17600.md", frag17600)
      const pin173 = f.commit("feat: #17600")
      f.cut(pin173, "5.1.173", [
        { pr: 17068, content: FRAG_17068 },
        { pr: 17600, content: frag17600 },
      ])
      f.g(f.seed, "merge", "-q", "--no-ff", "-m", "Land release v5.1.172 on dev", f.stamp172)
      const published = ["v5.1.171", "v5.1.172", "v5.1.173"]
      const control = f.plan(published)
      expect(control.status, control.output).toBe(0)
      expect(control.selected).toBe("v5.1.173")

      f.put("changes/unreleased/17068.md", FRAG_17068)
      f.commit("chore: resurrect the consumed 17068 note")
      const result = f.plan(published)

      expect(result.status).not.toBe(0)
      expect(result.output).toContain("changes/unreleased/17068.md")
    },
  )
})
