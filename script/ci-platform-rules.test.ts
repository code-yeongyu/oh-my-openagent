/// <reference types="bun-types" />

// Which OS legs a pull request's change selects (#16737): each platform rule names the OS it guards, and every path
// outside the mapped Linux-safe categories runs both (fail open).
import { describe, expect, test } from "bun:test"
import { classifyCiMode } from "./ci-fast-path.mjs"
import { GENERATED_BUNDLES, platformsOfChange, platformsOfPath } from "./ci-platform-rules.mjs"

const none = () => undefined
const both = { macos: true, windows: true }
const macosOnly = { macos: true, windows: false }
const windowsOnly = { macos: false, windows: true }
const linuxOnly = { macos: false, windows: false }

function pullRequest(
  changedPaths: readonly string[],
  files: Record<string, string> = {},
  diffs: Record<string, string> = {},
) {
  return classifyCiMode({
    eventName: "pull_request",
    ref: "refs/pull/1/merge",
    headCommitMessage: "Merge x into y",
    changedPaths,
    diffAvailable: true,
    mergeParentCount: 2,
    readChangedFile: (path) => files[path],
    readChangedDiff: (path) => diffs[path],
  })
}

function hunk(...lines: readonly string[]): string {
  return ["diff --git a/f b/f", "--- a/f", "+++ b/f", "@@ -1,3 +1,3 @@", ...lines].join("\n")
}

describe("per-OS path rules", () => {
  test.each([
    { path: "packages/memory-core/src/fs/remove-tree.ts", os: windowsOnly },
    { path: "packages/omo-codex/plugin/hooks/session-start.json", os: windowsOnly },
    { path: "packages/omo-opencode/src/shared/spawn-with-windows-hide.ts", os: windowsOnly },
    { path: "packages/omo-codex/src/install/shim.windows.test.ts", os: windowsOnly },
    { path: "packages/omo-native/install.ps1", os: windowsOnly },
    { path: "packages/memory-core/src/sync/rename.posix.test.ts", os: macosOnly },
    { path: "packages/account-core/src/keychain/store.ts", os: macosOnly },
    { path: "packages/device-service-core/src/launchd/plist.ts", os: macosOnly },
    { path: "packages/memory-core/src/memfs/hooks.ts", os: both },
    { path: "packages/memory-core/src/git/exec-fsmonitor.ts", os: both },
    { path: "packages/senpi-task/src/store/record-lock.ts", os: both },
    { path: "packages/utils/src/process-sweep/ps.ts", os: both },
    { path: ".github/scripts/ci-root-shard-2.sh", os: both },
  ])("#given $path #then it selects $os", ({ path, os }) => {
    expect(platformsOfPath(path)).toEqual(os)
  })
})

describe("fail open: unmapped, CI, lockfile, config and native paths run every OS", () => {
  test.each([
    ".github/workflows/ci.yml",
    ".github/workflows/publish.yml",
    ".github/actionlint.yaml",
    ".github/scripts/release-proof-contract.json",
    "script/ci-fast-path.mjs",
    "script/ci-platform-rules.mjs",
    "bun.lock",
    "Cargo.lock",
    "packages/omo-codex/plugin/package-lock.json",
    "package.json",
    "tsconfig.json",
    "bunfig.win2.parallel.toml",
    "rust-toolchain.toml",
    "test-setup.ts",
    "packages/omo-senpi/package.json",
    "packages/omo-native/tsconfig.build.json",
    "crates/senpi-desktop-engine/src/main.rs",
    "packages/omo-native/vendor/helper.node",
    "packages/omo-native/bin/omo-launcher",
    "script/build-omo-binary.ts",
  ])("#given %s #then both OS legs run", (path) => {
    expect(platformsOfPath(path)).toEqual(both)
    expect(pullRequest([path])).toMatchObject({ macosMatrix: true, windowsMatrix: true, fullMatrix: true })
  })

  test.each([
    "packages/omo-senpi/src/hooks/todo.ts",
    "packages/omo-senpi/src/hooks/todo.test.ts",
    "script/changelog-section.ts",
    "changes/unreleased/16736.md",
    "packages/shared-skills/skills/git/SKILL.md",
    "packages/omo-opencode/src/fixtures/session.json",
    "README.md",
    "docs/install.md",
    "packages/web/app/page.tsx",
    ".github/ISSUE_TEMPLATE/bug.yml",
  ])("#given the Linux-safe path %s with plain content #then only the Linux legs run", (path) => {
    expect(platformsOfPath(path)).toEqual(linuxOnly)
    expect(pullRequest([path], { [path]: "export const a = 1\n" })).toMatchObject({
      macosMatrix: false,
      windowsMatrix: false,
    })
  })
})

describe("generated bundles", () => {
  test.each([
    "packages/omo-senpi/plugin/extensions/omo.js",
    "packages/omo-senpi/plugin/extensions/omo-keychain.js",
    "packages/omo-codex/scripts/install-dist/install-local.mjs",
    "packages/omo-native/bin/lib/brand-logo.generated.js",
  ])("#given the mapped bundle %s #then it follows its sources and selects no OS by itself", (path) => {
    expect(platformsOfPath(path)).toEqual(linuxOnly)
  })

  test.each([
    "packages/omo-native/bin/lib/service-auth.generated.js",
    "packages/omo-native/bin/lib/remote-sdk.generated.js",
    "packages/senpi-desktop-protocol/src/engine-schema.generated.ts",
    "packages/omo-computer-tool/src/cursor-look.generated.ts",
    "packages/some-new-package/dist/index.js",
  ])("#given the generated file %s with no mapped producer #then both OS legs run", (path) => {
    expect(platformsOfPath(path)).toEqual(both)
  })

  test("#given the mapping #then every entry names its producer, sources and every-PR check", () => {
    for (const bundle of GENERATED_BUNDLES) {
      expect(bundle.producer.length).toBeGreaterThan(0)
      expect(bundle.sources.length).toBeGreaterThan(0)
      expect(bundle.check.length).toBeGreaterThan(0)
    }
  })
})

describe("content probes pick the OS the change can break", () => {
  const path = "packages/utils/src/feature/run.ts"
  test.each([
    { name: "a child_process import", content: 'import { spawn } from "node:child_process"\n', os: windowsOnly },
    { name: "Bun.spawn", content: 'export const run = () => Bun.spawn(["git"])\n', os: windowsOnly },
    {
      name: "a child_process import that runs a macOS tool",
      content:
        'import { spawnSync } from "node:child_process"\nexport const read = () => spawnSync("security", ["find-generic-password"], { env: { keychain: "login" } })\n',
      os: both,
    },
    {
      name: "a divergent fs call",
      content: 'import { renameSync } from "node:fs"\nexport const move = (a: string, b: string) => renameSync(a, b)\n',
      os: windowsOnly,
    },
    { name: "a darwin branch", content: 'export const mac = process.platform === "darwin"\n', os: both },
    { name: "a win32 branch", content: 'export const win = process.platform === "win32"\n', os: windowsOnly },
    { name: "a not-linux branch", content: 'export const posixish = process.platform !== "linux"\n', os: both },
    { name: "a launchctl call site", content: 'export const unit = "launchctl bootstrap"\n', os: macosOnly },
    { name: "plain logic", content: "export const add = (a: number, b: number) => a + b\n", os: linuxOnly },
  ])("#given a source file with $name #then it selects $os", ({ content, os }) => {
    expect(platformsOfChange([path], () => content, none)).toEqual(os)
  })

  test("#given a platform branch outside the changed hunks #then only the hunk decides", () => {
    const content = 'export const win = process.platform === "win32"\n\n\n\n\nexport const add = 1\n'
    expect(
      platformsOfChange(
        [path],
        () => content,
        () => hunk("-export const add = 0", "+export const add = 1"),
      ),
    ).toEqual(linuxOnly)
  })

  test("#given a deleted source file #then the lines it removed decide", () => {
    const removed = hunk('-export const mac = process.platform === "darwin"')
    expect(platformsOfChange([path], none, () => removed)).toEqual(both)
  })
})

describe("events outside a pull request keep the full set", () => {
  test.each([
    { name: "a master push", eventName: "push", ref: "refs/heads/master", platformRun: false, every: true },
    { name: "dev's platform run", eventName: "push", ref: "refs/heads/dev", platformRun: true, every: true },
    {
      name: "a release-ci dispatch",
      eventName: "workflow_dispatch",
      ref: "refs/heads/release-ci/x",
      platformRun: false,
      every: true,
    },
    { name: "a light dev push", eventName: "push", ref: "refs/heads/dev", platformRun: false, every: false },
  ] as const)(
    "#given $name #then macOS and Windows both follow the full-matrix rule",
    ({ eventName, ref, platformRun, every }) => {
      const mode = classifyCiMode({
        eventName,
        ref,
        platformRun,
        headCommitMessage: "x",
        changedPaths: ["packages/web/app/page.tsx"],
        diffAvailable: true,
        mergeParentCount: 2,
      })
      expect(mode).toMatchObject({ macosMatrix: every, windowsMatrix: every, fullMatrix: every })
    },
  )

  test("#given a pull request whose diff is unavailable #then both OS legs run", () => {
    const mode = classifyCiMode({
      eventName: "pull_request",
      headCommitMessage: "x",
      changedPaths: [],
      diffAvailable: false,
      mergeParentCount: 2,
    })
    expect(mode).toMatchObject({ macosMatrix: true, windowsMatrix: true })
  })
})
