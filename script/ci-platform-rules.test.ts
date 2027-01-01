/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { fileURLToPath } from "node:url"
import { parseCodexInstallerArtifact } from "./build-codex-install"
import { classifyCiMode } from "./ci-fast-path.mjs"
import { platformsOfChange } from "./ci-platform-rules.mjs"

function added(content?: string) {
  return content === undefined
    ? undefined
    : hunk(
        ...content
          .trimEnd()
          .split("\n")
          .map((line) => "+" + line),
      )
}
const repositoryRoot = fileURLToPath(new URL("..", import.meta.url))

function legs(paths: readonly string[], files: Record<string, string> = {}, diffs: Record<string, string> = {}) {
  const { macos, windows } = platformsOfChange(
    paths,
    (path) => files[path],
    (path) => diffs[path] ?? added(files[path]),
  )
  return { macos, windows }
}

function pullRequest(changedPaths: readonly string[], files: Record<string, string> = {}) {
  return classifyCiMode({
    eventName: "pull_request",
    ref: "refs/pull/1/merge",
    headCommitMessage: "Merge x into y",
    changedPaths,
    diffAvailable: true,
    mergeParentCount: 2,
    readChangedFile: (path) => files[path],
    readChangedDiff: (path) => added(files[path]),
  })
}

function hunk(...lines: readonly string[]): string {
  return ["diff --git a/f b/f", "--- a/f", "+++ b/f", "@@ -1,3 +1,3 @@", ...lines].join("\n")
}

const every = { macos: true, windows: true }
const linuxOnly = { macos: false, windows: false }

describe("R1: the Linux legs are not scoped", () => {
  test("#given a diff that changes only a mapped bundle and its source #then the Linux tests still run", () => {
    const mode = pullRequest(
      ["packages/omo-codex/src/install/run.ts", "packages/omo-codex/scripts/install-dist/install-local.mjs"],
      {
        "packages/omo-codex/src/install/run.ts": "export const a = 1\n",
      },
    )
    expect(mode).toMatchObject({ runHeavy: true, runTests: true, macosMatrix: false, windowsMatrix: false })
  })
})

describe("R2/R3: global inputs run every OS and unrecognized paths keep Linux coverage", () => {
  test.each([
    "package.json",
    "packages/omo-senpi/plugin/package.json",
    "bun.lock",
    "new/file.unknown",
    "src/code.test.ts",
    "src/code.windows.ts",
  ])("#given no changed-line diff for %s #then both legs run", (path) => {
    expect(legs([path])).toEqual(every)
    expect(legs([path], {}, { [path]: "diff --git a/b b/b\nold mode 100644\nnew mode 100755" })).toEqual(every)
  })
  test.each([
    "bunfig.win2.parallel.toml",
    "rust-toolchain.toml",
    ".gitattributes",
    ".gitmodules",
    ".github/workflows/ci.yml",
    ".github/workflows/ci-platform.yml",
    "script/ci-fast-path.mjs",
    "script/ci-platform-signals.mjs",
    "test-setup.ts",
    "test-env.ts",
    "postinstall.mjs",
    "packages/omo-native/vendor/helper.node",
    "packages/omo-native/bin/omo-launcher",
  ])("#given %s #then both OS legs run", (path) => {
    expect(legs([path], { [path]: "plain" })).toEqual(every)
  })

  test.each([
    "tsconfig.json",
    "packages/utils/tsconfig.build.json",
    "Cargo.toml",
    "Cargo.lock",
    ".github/scripts/instabox-start-watch.mjs",
    "script/regenerate-generated.ts",
    ".github/workflows/publish-platform.yml",
    ".github/actions/setup/action.yml",
    ".github/actionlint.yaml",
    "test-support/posthog-test-guard.ts",
    "knip.workspace.jsonc",
    "packages/memory-core/knip.workspace.jsonc",
    "packages/shared-skills/skills/github/SKILL.md",
    "packages/omo-senpi/prompts/ulw.md",
    "new/future.unknown",
    ".github/dependabot.yml",
    ".github/ISSUE_TEMPLATE/windows.md",
    ".github/CODEOWNERS",
    ".github/misc/config.yml",
  ])("#given %s with no platform signal #then run the full Linux suite only", (path) => {
    expect(pullRequest([path], { [path]: "plain" })).toMatchObject({
      runHeavy: true,
      runTests: true,
      webDocTests: false,
      macosMatrix: false,
      windowsMatrix: false,
    })
  })

  test("#given a reference to a Windows test in a manifest #then only a changed command selects Windows", () => {
    const path = "specs/tla/manifest.json"
    expect(legs([path], { [path]: '"packages/foo/windows.test.ts"' })).toEqual(linuxOnly)
    expect(legs([path], { [path]: '"commandWindows": "powershell.exe"' })).toEqual({ macos: false, windows: true })
  })

  test("#given metadata followed by a Windows change #then only the source selects a platform", () => {
    const path = "packages/utils/src/sample.ts"
    const mode = pullRequest([".github/dependabot.yml", path], {
      ".github/dependabot.yml": "windows: darwin",
      [path]: 'export const shell = "powershell"',
    })
    expect(mode).toMatchObject({ runTests: true, macosMatrix: false, windowsMatrix: true })
    expect(mode.osReasons.windows).toContain(path)
  })

  test("#given a neutral change to a module the test preload imports #then import reach does not select an OS", () => {
    expect(
      legs(["packages/memory-core/src/git/exec-environment.ts"], {
        "packages/memory-core/src/git/exec-environment.ts": "plain",
      }),
    ).toEqual(linuxOnly)
    expect(
      legs(["test-support/environment-integrity.ts"], { "test-support/environment-integrity.ts": "plain" }),
    ).toEqual(linuxOnly)
  })

  test.each([
    "README.md",
    "packages/omo-codex/AGENTS.md",
    "changes/unreleased/16737.md",
    "docs/install.md",
    "packages/web/app/page.tsx",
    ".github/ISSUE_TEMPLATE/bug.yml",
    "packages/omo-opencode/src/fixtures/session.json",
  ])("#given the OS-neutral or plain-data path %s #then only the Linux legs run", (path) => {
    expect(legs([path], { [path]: "plain\n" })).toEqual(linuxOnly)
  })
})

describe("R4: bundles follow their mapped sources", () => {
  test.each([
    ["packages/omo-senpi/plugin/extensions/omo.js", "packages/omo-senpi/src/components/ast-grep/index.ts"],
    ["packages/omo-codex/scripts/install-dist/install-local.mjs", "packages/omo-codex/src/install/run.ts"],
    ["packages/omo-native/bin/lib/service-auth.generated.js", "packages/omo-native/launcher-commands.ts"],
    ["packages/omo-native/bin/lib/brand-logo.generated.js", "script/build-brand-logo.ts"],
  ])("#given %s changed with its source %s #then the bundle selects no OS by itself", (bundle, source) => {
    // The source itself may still need an OS through its changed lines; no reason may name the bundle.
    const { reasons } = platformsOfChange(
      [bundle, source],
      (path) => (path === source ? "export const a = 1\n" : undefined),
      () => undefined,
    )
    expect(Object.values(reasons).filter((reason) => reason.startsWith(bundle))).toEqual([])
  })

  test.each([
    "packages/omo-senpi/plugin/extensions/omo.js",
    "packages/omo-codex/scripts/install-dist/install-local.mjs",
    "packages/omo-native/bin/lib/reflection-lock.generated.js",
    "packages/omo-native/bin/lib/brand-logo.generated.js",
  ])("#given %s changed without any mapped source #then every OS runs", (bundle) => {
    expect(legs([bundle, "README.md"])).toEqual(every)
  })

  test.each([
    "packages/senpi-desktop-protocol/src/engine-schema.generated.ts",
    "packages/some-new-package/dist/index.js",
  ])("#given the generated file %s that no producer maps #then every OS runs", (path) => {
    expect(legs([path, "packages/utils/src/a.ts"], { "packages/utils/src/a.ts": "export const a = 1\n" })).toEqual(
      every,
    )
  })

  test("#given a hand-edited installer bundle with no source change #then every OS runs and its freshness check fails", async () => {
    const path = "packages/omo-codex/scripts/install-dist/install-local.mjs"
    const tracked = await Bun.file(`${repositoryRoot}${path}`).text()
    const edited = `${tracked}\nexport const handEdited = true\n`
    const artifact = parseCodexInstallerArtifact(edited)
    const bodyDigest = createHash("sha256")
      .update(artifact?.body ?? "")
      .digest("hex")
    expect(artifact?.bodyDigest).not.toBe(bodyDigest)
    expect(legs([path])).toEqual(every)
  })
})

describe("R5/R6: platform paths, tokens and branches", () => {
  const path = "packages/utils/src/feature/run.ts"
  test.each([
    { name: "a darwin token", content: 'export const unit = "launchctl"\n', os: { macos: true, windows: false } },
    { name: "a Windows token", content: "export const shell = 'powershell'\n", os: { macos: false, windows: true } },
    { name: "a child_process import", content: 'import { spawn } from "node:child_process"\n', os: every },
    { name: "Bun.spawn", content: 'export const run = () => Bun.spawn(["git"])\n', os: every },
    {
      name: "a divergent fs call",
      content: 'import { renameSync } from "node:fs"\nexport const m = () => renameSync("a", "b")\n',
      os: every,
    },
    {
      name: "a darwin platform branch",
      content: 'export const mac = process.platform === "darwin"\n',
      os: { macos: true, windows: false },
    },
    { name: "a not-linux branch", content: 'export const notLinux = process.platform !== "linux"\n', os: every },
    { name: "plain logic", content: "export const add = (a: number, b: number) => a + b\n", os: linuxOnly },
  ])("#given a source file with $name #then it selects $os", ({ content, os }) => {
    expect(legs([path], { [path]: content })).toEqual(os)
  })

  test("#given a changed hunk that branches on win32 alone #then only Windows runs (the one narrowing)", () => {
    const content = 'export const win = process.platform === "win32"\n'
    expect(
      legs([path], { [path]: content }, { [path]: hunk('+export const win = process.platform === "win32"') }),
    ).toEqual({
      macos: false,
      windows: true,
    })
  })

  test("#given a platform branch outside the changed hunks #then the hunk decides", () => {
    const content = "export const os = process.platform\n\n\n\n\nexport const add = 1\n"
    expect(
      legs([path], { [path]: content }, { [path]: hunk("-export const add = 0", "+export const add = 1") }),
    ).toEqual(linuxOnly)
  })

  test("#given a deleted source file #then the lines it removed decide", () => {
    expect(legs([path], {}, { [path]: hunk('-export const mac = process.platform === "darwin"') })).toEqual({
      macos: true,
      windows: false,
    })
  })

  const mac = { macos: true, windows: false }
  const win = { macos: false, windows: true }
  test.each([
    ["packages/account-core/src/keychain-helper/darwin-backend.ts", mac],
    ["packages/memory-core/src/sync/rename.posix.test.ts", mac],
    ["packages/omo-codex/src/install/shim.windows.test.ts", win],
    ["packages/omo-senpi/scripts/qa/fused-equivalence-golden/darwin-arm64/E21.json", mac],
    ["packages/memory-core/src/fs/remove-tree.ts", linuxOnly],
    ["packages/omo-codex/plugin/hooks/session-start.json", linuxOnly],
    ["packages/omo-native/install.ps1", win],
    [".github/scripts/ci-codex-platform-node.sh", every],
    [".github/scripts/ci-root-shard-2.sh", mac],
    [".github/scripts/windows-ci-telemetry.ps1", win],
    ["bunfig.root-shard-1b.windows.toml", win],
    ["bunfig.root-shard-1b.toml", mac],
    ["crates/senpi-desktop-engine/src/main.rs", every],
  ] as const)("#given a neutral edit to %s #then select the owning platforms", (platformPath, expected) => {
    expect(legs([platformPath], { [platformPath]: "plain" })).toEqual(expected)
  })
})

describe("#16738 review: test files are probed like code", () => {
  test.each([
    { name: "spawns a process", content: 'test("x", () => { Bun.spawn(["git", "status"]) })\n' },
    {
      name: "renames a file",
      content: 'import { renameSync } from "node:fs"\ntest("x", () => renameSync("a", "b"))\n',
    },
  ])("#given a changed test file that $name #then both OS legs run", ({ content }) => {
    const path = "packages/utils/src/feature/run.test.ts"
    expect(legs([path], { [path]: content })).toEqual(every)
  })
})

describe("R2: data files are read for platform tokens", () => {
  test("#given a component's Codex hook manifest (a commandWindows PowerShell line) #then Windows runs", () => {
    const path = "packages/omo-codex/plugin/components/bootstrap/hooks/hooks.json"
    const manifest =
      '{"hooks": [{"command": "bootstrap.sh", "commandWindows": "powershell.exe -File bootstrap.ps1"}]}\n'
    expect(legs([path], { [path]: manifest })).toEqual({ macos: false, windows: true })
  })

  const fixture = "packages/omo-senpi/scripts/qa/fixture/install.json"
  test.each([
    {
      name: "a PowerShell command",
      data: '{"cmd": "powershell.exe -File a.ps1"}\n',
      os: { macos: false, windows: true },
    },
    {
      name: "a LaunchAgents plist path",
      data: '{"unit": "~/Library/LaunchAgents/x.plist"}\n',
      os: { macos: true, windows: false },
    },
    { name: "plain data", data: '{"a": 1}\n', os: linuxOnly },
  ])("#given a data file whose change carries $name #then it selects $os", ({ data, os }) => {
    expect(legs([fixture], { [fixture]: data })).toEqual(os)
  })

  test("#given a data file whose token sits outside the changed hunk #then the hunk decides", () => {
    const data = '{"cmd": "powershell.exe",\n"a": 2}\n'
    expect(legs([fixture], { [fixture]: data }, { [fixture]: hunk('-"a": 1}', '+"a": 2}') })).toEqual(linuxOnly)
  })
})

describe("R10: every decision names its path and rule", () => {
  test("#given a pull request #then each OS reason names the deciding path, or says none needed it", () => {
    const needed = pullRequest(["bun.lock"])
    expect(needed.osReasons).toEqual({
      macos: "bun.lock (lock diff unavailable)",
      windows: "bun.lock (lock diff unavailable)",
    })
    const skipped = pullRequest(["packages/utils/src/a.ts"], { "packages/utils/src/a.ts": "export const a = 1\n" })
    expect(skipped.osReasons).toEqual({
      macos: "no changed path needs macOS",
      windows: "no changed path needs Windows",
    })
  })
})

describe("Bun dependency changes", () => {
  const plain = ["plain@1", "", {}]
  const win = ["native@1", "", { os: ["win32"], cpu: "x64" }]
  const windows = { macos: false, windows: true }
  const lock = (packages: Record<string, unknown>, dependencies = {}) =>
    JSON.stringify({ workspaces: { "": { dependencies } }, packages })
  const parent = ["parent@1", "", { dependencies: { mid: "1" } }]
  const mid = ["mid@1", "", { optionalDependencies: { native: "1", parent: "1" } }]
  const graph = { parent, mid, native: win, plain }
  const original = lock(graph)
  test("#given only a manifest dependency edit #then the unchanged lock resolves transitive native code", () => {
    const path = "packages/x/package.json"
    const file = JSON.stringify({ dependencies: { parent: "^1" } })
    expect(legs([path], { [path]: file, "bun.lock": original })).toEqual(windows)
  })
  test.each([
    { change: {}, os: linuxOnly },
    { change: { scripts: { test: "bun test" } }, os: linuxOnly },
    { change: { scripts: { postinstall: "bun setup" } }, os: every },
    { change: { scripts: { check: "pwsh ./test.ps1" } }, os: windows },
    { change: { version: "2" }, os: linuxOnly },
    { change: { cpu: ["x64"] }, os: every },
  ])("#given a matching workspace update and $change #then select only affected platforms", ({ change, os }) => {
    const before = { plain: "1" }
    const after = { plain: "2" }
    const diffs = {
      "package.json": hunk(
        "-" + JSON.stringify({ dependencies: before }),
        "+" + JSON.stringify({ dependencies: after, ...change }),
      ),
      "bun.lock": hunk("-" + lock(graph, before), "+" + lock(graph, after)),
    }
    expect(legs(["package.json", "bun.lock"], {}, diffs)).toEqual(os)
  })

  test.each([
    {
      name: "pure JS beside native packages",
      before: original,
      after: lock({ ...graph, plain: ["plain@2", "", {}] }),
      os: linuxOnly,
    },
    {
      name: "a changed transitive parent",
      before: original,
      after: lock({ ...graph, parent: [...parent, "new"] }),
      os: windows,
    },
    { name: "a removed native edge", before: original, after: lock({ ...graph, mid: ["mid@2", "", {}] }), os: windows },
    {
      name: "a scoped nested resolution",
      before: lock({}),
      after: lock({ "@x/p": ["@x/p@1", "", { dependencies: { native: "1" } }], "@x/p/native": win, native: plain }),
      os: windows,
    },
    { name: "a changed workspace range", before: original, after: lock(graph, { parent: "^1" }), os: windows },
    {
      name: "a native addon",
      before: lock({}),
      after: lock({ addon: ["addon@1", "", { dependencies: { "node-addon-api": "1" } }] }),
      os: every,
    },
    {
      name: "a binary command",
      before: lock({}),
      after: lock({ tool: ["tool@1", "", { bin: "tool.exe" }] }),
      os: every,
    },
    { name: "a Linux build", before: lock({}), after: lock({ tool: ["tool@1", "", { os: "linux" }] }), os: linuxOnly },
    { name: "a deleted package", before: original, after: lock({ plain }), os: windows },
    { name: "an invalid lockfile", before: original, after: "{", os: every },
  ])("#given $name #then inspect both revisions and select $os", ({ before, after, os }) => {
    const path = "bun.lock"
    expect(legs([path], { [path]: after }, { [path]: hunk("-" + before, "+" + after) })).toEqual(os)
  })
})

describe("changed-line decisions", () => {
  const path = "pkg/lock.test.ts"
  test.each([
    { body: [" // win32", "-const a = 1", "+const a = 2"], os: linuxOnly },
    { body: ["+// renameSync on macOS"], os: linuxOnly },
    { body: ["+rmSync(root, { recursive: true, force: true })"], os: linuxOnly },
    { body: ["+unlinkSync(lockPath)"], os: every },
    { body: ["-const old = 'darwin'", "+const os = 'win32'"], os: every },
  ])("#given $body in a test #then only the edits decide each OS", ({ body, os }) => {
    expect(legs([path], { [path]: "Bun.spawn([])" }, { [path]: hunk(...body) })).toEqual(os)
  })

  test("#given two hunks #then each reason names the file, side and line", () => {
    const diff = hunk(" context", "-const a = 'launchd'", "+const a = 1", "@@ -50 +80 @@", "-a()", "+powershell()")
    const result = platformsOfChange(
      [path],
      () => undefined,
      () => diff,
    )
    expect(result.reasons).toEqual({ macos: path + " (macOS token at -2)", windows: path + " (Windows token at +80)" })
  })
})
