/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { fileURLToPath } from "node:url"
import { parseCodexInstallerArtifact } from "./build-codex-install"
import { classifyCiMode } from "./ci-fast-path.mjs"
import { platformsOfChange } from "./ci-platform-rules.mjs"

const none = () => undefined
const repositoryRoot = fileURLToPath(new URL("..", import.meta.url))

function legs(paths: readonly string[], files: Record<string, string> = {}, diffs: Record<string, string> = {}) {
  const { macos, windows } = platformsOfChange(
    paths,
    (path) => files[path],
    (path) => diffs[path],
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
    readChangedDiff: none,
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

describe("R2/R3: global inputs and unmapped paths run every OS", () => {
  test.each([
    "package.json",
    "packages/omo-senpi/plugin/package.json",
    "bun.lock",
    "bunfig.win2.parallel.toml",
    "tsconfig.json",
    "packages/utils/tsconfig.build.json",
    "Cargo.toml",
    "Cargo.lock",
    "rust-toolchain.toml",
    ".gitattributes",
    ".gitmodules",
    ".github/workflows/ci.yml",
    ".github/workflows/publish-platform.yml",
    ".github/scripts/ci-root-shard-2.sh",
    ".github/actions/setup/action.yml",
    ".github/actionlint.yaml",
    "script/ci-fast-path.mjs",
    "script/ci-platform-signals.mjs",
    "test-setup.ts",
    "test-env.ts",
    "test-support/posthog-test-guard.ts",
    "postinstall.mjs",
    "knip.workspace.jsonc",
    "packages/memory-core/knip.workspace.jsonc",
    "packages/shared-skills/skills/github/SKILL.md",
    "packages/omo-senpi/prompts/ulw.md",
    "packages/omo-native/vendor/helper.node",
    "packages/omo-native/bin/omo-launcher",
  ])("#given %s #then both OS legs run", (path) => {
    expect(legs([path])).toEqual(every)
  })

  test("#given a module the test preload imports #then both OS legs run", () => {
    expect(legs(["packages/memory-core/src/git/exec-environment.ts"])).toEqual(every)
    expect(legs(["test-support/environment-integrity.ts"])).toEqual(every)
  })

  test.each([
    "README.md",
    "packages/omo-codex/AGENTS.md",
    "changes/unreleased/16737.md",
    "docs/install.md",
    "packages/web/app/page.tsx",
    "packages/web/bun.lock",
    "packages/web/package.json",
    "packages/web/bunfig.toml",
    "packages/web/tsconfig.json",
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
    // The source itself may still need an OS through what it imports; no reason may name the bundle.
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

describe("R5/R6: macOS at least as wide as the former full-matrix rule; Windows never narrowed", () => {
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
    { name: "a darwin platform branch", content: 'export const mac = process.platform === "darwin"\n', os: every },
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
    expect(legs([path], {}, { [path]: hunk('-export const mac = process.platform === "darwin"') })).toEqual(every)
  })

  test.each([
    "packages/account-core/src/keychain-helper/darwin-backend.ts",
    "packages/memory-core/src/sync/rename.posix.test.ts",
    "packages/omo-codex/src/install/shim.windows.test.ts",
    "packages/omo-senpi/scripts/qa/fused-equivalence-golden/darwin-arm64/E21.json",
    "packages/memory-core/src/fs/remove-tree.ts",
    "packages/omo-codex/plugin/hooks/session-start.json",
    "packages/omo-native/install.ps1",
    ".github/scripts/ci-codex-platform-node.sh",
    "crates/senpi-desktop-engine/src/main.rs",
  ])("#given the platform path %s #then both OS legs run", (platformPath) => {
    expect(legs([platformPath])).toEqual(every)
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
  test("#given a component's Codex hook manifest (a commandWindows PowerShell line) #then both OS legs run", () => {
    const path = "packages/omo-codex/plugin/components/bootstrap/hooks/hooks.json"
    const manifest =
      '{"hooks": [{"command": "bootstrap.sh", "commandWindows": "powershell.exe -File bootstrap.ps1"}]}\n'
    expect(legs([path], { [path]: manifest })).toEqual(every)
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
    expect(needed.osReasons).toEqual({ macos: "bun.lock (global input)", windows: "bun.lock (global input)" })
    const skipped = pullRequest(["packages/utils/src/a.ts"], { "packages/utils/src/a.ts": "export const a = 1\n" })
    expect(skipped.osReasons).toEqual({
      macos: "no changed path needs macOS",
      windows: "no changed path needs Windows",
    })
  })
})
