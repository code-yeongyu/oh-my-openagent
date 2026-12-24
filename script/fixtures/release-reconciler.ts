import { onTestFinished } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { removeTreeSync } from "../../test-support/remove-tree"
import { remainingTestTime } from "../../test-support/test-deadline"
import { readFragments } from "../changelog-fragments"
import { renderReleaseLogs } from "../stamp-release-changelog"
import { resetFakeGhState, writeFakeGhShim } from "./release-reconciler-gh"
import type { StoredPr } from "./release-reconciler-gh-state"
import { hermeticGitEnv, writeHermeticGitConfig } from "./workflow-shell"

const script = (name: string) => fileURLToPath(new URL(`../${name}`, import.meta.url))
const manifests = [
  "package.json",
  "packages/omo-senpi/package.json",
  "packages/omo-senpi/plugin/package.json",
  "packages/omo-codex/package.json",
  "packages/omo-codex/plugin/package.json",
  "packages/omo-codex/plugin/.codex-plugin/plugin.json",
]
const native = "packages/omo-native/package.json"
export const bundle = "packages/omo-senpi/plugin/extensions/omo.js"
export const log = "packages/omo-senpi/changes.md"
export const fragment = (id: number) => `changes/unreleased/${id}.md`
const procedure = `install_release_dependencies() { :; }
apply_release_stamp() {
  for file in ${manifests.join(" ")}; do printf '{"version":"%s"}\\n' "$VERSION" > "$file"; done
  printf '{"version":"%s"}\\n' "$OMO_AI_VERSION" > ${native}
  printf 'bundle %s %s\\n' "$(cat input)" "$VERSION" > ${bundle}
  printf 'lock %s\\n' "$VERSION" > bun.lock
  printf 'schema %s %s\\n' "$(cat input)" "$VERSION" > assets/omo.schema.json
  git add -u
}`

// Both jobs get their own clone of the same bare repository. Only the GitHub API and the package build are
// stand-ins. The workflow inventory, stamp projection, bundle handoff, leased push, PR gates and Git merge are real.
export function releaseRepo(initial = "1.0.0") {
  const root = mkdtempSync(join(tmpdir(), "release-reconcile-"))
  onTestFinished(() => removeTreeSync(root))
  const origin = join(root, "origin.git")
  const seed = join(root, "seed")
  const config = join(root, "gitconfig")
  writeHermeticGitConfig(
    config,
    "[user]\n name = t\n email = t@example.invalid\n[core]\n fsync = none\n[init]\n templateDir =\n",
  )
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(seed, path)), { recursive: true })
    writeFileSync(join(seed, path), text)
  }
  const read = (path: string) => readFileSync(join(seed, path), "utf8")
  const bin = join(root, "bin")
  mkdirSync(bin)
  const calls = join(root, "calls")
  writeFileSync(calls, "")
  writeFakeGhShim(bin)
  const env = hermeticGitEnv({
    home: root,
    gitConfig: config,
    tempDir: join(root, "tmp"),
    extra: {
      PATH: `${bin}:${process.env.PATH}`,
      FIXTURE: root,
      GITHUB_REPOSITORY: "owner/repo",
      GITHUB_OUTPUT: join(root, "output"),
      RELEASE_LEASE_STATE_PATH: join(root, "lease-state.json"),
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: process.env["BUN_RUNTIME_TRANSPILER_CACHE_PATH"] ?? join(root, "bun-cache"),
    },
  })
  function run(cwd: string, cmd: string, args: string[], extra: Record<string, string> = {}) {
    const budgetMs = Math.floor(remainingTestTime())
    if (budgetMs < 1) {
      throw new Error(`test budget exhausted before spawning ${cmd} ${args.join(" ")} (${budgetMs}ms remaining)`)
    }
    const child = spawnSync(cmd, args, {
      cwd,
      env: { ...env, ...extra },
      encoding: "utf8",
      timeout: budgetMs,
    })
    if (child.error) throw child.error
    if (child.status !== 0) throw new Error(`${cmd} ${args.join(" ")}: ${child.stdout}${child.stderr}`)
    return child.stdout.trim()
  }
  run(root, "git", ["init", "-q", "-b", "dev", "--bare", origin])
  run(root, "git", ["clone", "-q", origin, seed])
  const g = (...args: string[]) => run(seed, "git", args)
  const commit = (msg: string) => {
    g("add", "-A")
    g("commit", "-qm", msg)
    return g("rev-parse", "HEAD")
  }
  for (const path of [...manifests, native]) put(path, `{"version":"${initial}"}\n`)
  put("input", "a")
  put(bundle, `bundle a ${initial}\n`)
  put("bun.lock", `lock ${initial}\n`)
  put("assets/omo.schema.json", `schema a ${initial}\n`)
  put(".github/scripts/release-state-stamp.sh", procedure)
  put("CHANGELOG.md", `# Releases\n\n## [Unreleased]\n\n## [${initial}] - 2026-12-18\n\nPrevious.\n`)
  put(log, "# Package changes\n")
  const start = commit("start")
  g("tag", `v${initial}`)
  const add = (id: number) => {
    put(fragment(id), `Fixed case ${id}.\n\n<!-- changes-log: ${log} -->\n## 2026-12-19 - Case ${id}\n`)
    return commit(`case ${id}`)
  }
  function cut(version: string, nativeVersion = version) {
    const entries = readdirSync(join(seed, "changes/unreleased"))
    const fragments = readFragments(entries, (name) => read(`changes/unreleased/${name}`))
    const { stamped, logs } = renderReleaseLogs(fragments, read("CHANGELOG.md"), version, "2026-12-19", read)
    g("switch", "-q", "--detach")
    run(seed, "bash", ["-euc", `${procedure}\napply_release_stamp`], {
      VERSION: version,
      OMO_AI_VERSION: nativeVersion,
    })
    put("CHANGELOG.md", stamped)
    for (const [path, text] of logs) put(path, text)
    rmSync(join(seed, "changes/unreleased"), { recursive: true })
    const sha = commit(`release: v${version}`)
    g("tag", `v${version}`)
    g("switch", "-q", "dev")
    return sha
  }
  function sync(master: string) {
    g("push", "-q", "origin", "dev", `${master}:refs/heads/master`, "--tags")
    g("fetch", "-q", "origin")
    return g("rev-parse", "dev")
  }
  const land = (stamp: string) => g("merge", "-q", "--no-ff", "-m", "merge release", stamp)
  const open = (tag: string, number = 42) => ({
    number,
    title: `release: ${tag}`,
    body: `Automated release-state PR for ${tag}.`,
    auto_merge: {},
    head: {
      repo: { full_name: "owner/repo" },
      ref: `release/${tag}-source-state`,
      sha: g("rev-parse", `origin/release/${tag}-source-state`),
    },
  })
  function wake(tags: string[], prs: (ReturnType<typeof open> & Pick<StoredPr, "checks">)[] = []) {
    const jobs = mkdtempSync(join(root, "jobs-"))
    const output = join(jobs, "artifact")
    mkdirSync(output)
    writeFileSync(calls, "")
    writeFileSync(env.GITHUB_OUTPUT, "")
    resetFakeGhState(root)
    const releases = tags.map((tagName) => ({ tagName, isDraft: false, publishedAt: "2026-12-19" }))
    writeFileSync(join(root, "releases"), JSON.stringify({ data: { repository: { releases: { nodes: releases } } } }))
    writeFileSync(join(root, "pulls"), JSON.stringify(prs))
    const step = (op: "generate" | "verify" | "write") => {
      const dir = join(jobs, op === "generate" ? "generator" : "writer")
      const inventory = dir + "-inventory"
      if (op !== "write") {
        run(root, "git", ["clone", "-q", origin, dir])
        run(dir, "bash", [script("../.github/scripts/release-state-inventory.sh"), inventory])
      }
      return run(
        dir,
        process.execPath,
        [script("reconcile-release-state.ts"), op, inventory, output],
        op === "generate" ? { GITHUB_SHA: run(dir, "git", ["rev-parse", "HEAD"]) } : {},
      )
    }
    function finish() {
      step("verify")
      step("write")
      g("fetch", "-q", "origin")
      return readFileSync(calls, "utf8")
    }
    return {
      step,
      finish,
      flags: () => readFileSync(env.GITHUB_OUTPUT, "utf8"),
      calls: () => readFileSync(calls, "utf8"),
      output,
      writerDir: join(jobs, "writer"),
      writerInventory: join(jobs, "writer") + "-inventory",
    }
  }
  function changelogGate(tag: string, base: string, head: string) {
    return run(seed, process.execPath, [script("check-pr-changelog.ts")], {
      CHANGELOG_GATE_BASE: base,
      CHANGELOG_GATE_BRANCH: `release/${tag}-source-state`,
      CHANGELOG_GATE_RELEASE: "1",
      CHANGELOG_GATE_ACTOR: "maintainer",
      CHANGELOG_GATE_PR: "42",
      CHANGELOG_GATE_HEAD_SHA: head,
      CHANGELOG_GATE_TITLE: `release: ${tag}`,
      CHANGELOG_GATE_BODY: `Automated release-state PR for ${tag}.`,
    })
  }
  function gates(tag: string, base: string, head: string) {
    const changelog = changelogGate(tag, base, head)
    const schemas = run(seed, process.execPath, [script("verify-release-written-schemas.ts"), "HEAD"])
    return { changelog, schemas }
  }
  function pinGuard(tag: string, head: string, extra: Record<string, string> = {}) {
    return run(seed, process.execPath, [script("senpi-pin-guard.ts"), "pr"], {
      PIN_GUARD_HEAD_SHA: head,
      PIN_GUARD_CHANGED_FILES: "0",
      PIN_GUARD_SAME_REPO: "true",
      PIN_GUARD_BRANCH: `release/${tag}-source-state`,
      PIN_GUARD_TITLE: `release: ${tag}`,
      PIN_GUARD_BODY: `Automated release-state PR for ${tag}.`,
      ...extra,
    })
  }
  function admit(sha: string) {
    run(
      seed,
      "bash",
      ["-euc", 'source "$1"; admit_release_source', "bash", script("../.github/scripts/release-source-admission.sh")],
      { SOURCE_SHA: sha, PREPARED_RELEASE_SHA: "", RELEASE_CHANNEL: "stable", LAZYCODEX_ONLY: "false" },
    )
  }
  return {
    root,
    env,
    g,
    put,
    read,
    start,
    commit,
    add,
    cut,
    land,
    sync,
    open,
    wake,
    gates,
    changelogGate,
    pinGuard,
    admit,
  }
}
