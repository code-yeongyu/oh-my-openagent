/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { classifyCiMode, isPlatformSensitivePath } from "./ci-fast-path.mjs"

const classifier = fileURLToPath(new URL("./ci-fast-path.mjs", import.meta.url))

const added = (content: string) => "@@ -0,0 +1 @@\n+" + content.trimEnd().replaceAll("\n", "\n+")
const base = {
  headCommitMessage: "Merge pull request #1 from code-yeongyu/x",
  changedPaths: ["packages/utils/src/a.ts"],
  diffAvailable: true,
  mergeParentCount: 2,
  readChangedDiff: () => added("export const a = 1"),
  readChangedFile: () => "export const a = 1\n",
}

describe("ci-mode OS matrix", () => {
  test.each([
    { name: "a docs-only push", changedPaths: ["docs/install.md"], diffAvailable: true, runTests: false },
    { name: "a mixed push", changedPaths: ["README.md", "bun.lock"], diffAvailable: true, runTests: true },
    { name: "an unavailable diff", changedPaths: [], diffAvailable: false, runTests: true },
  ])("#given $name on dev #then Linux tests are $runTests without scheduling other platforms", (change) => {
    const { changedPaths, diffAvailable, runTests } = change
    expect(
      classifyCiMode({ ...base, eventName: "push", ref: "refs/heads/dev", changedPaths, diffAvailable }),
    ).toMatchObject({
      runtimeTouching: runTests,
      runHeavy: true,
      runTests,
      fullMatrix: false,
    })
  })

  test.each([
    { name: "a runtime dev push", eventName: "push", ref: "refs/heads/dev", platformRun: false, runTests: true },
    { name: "the platform run on dev", eventName: "push", ref: "refs/heads/dev", platformRun: true, runTests: true },
    { name: "a master push", eventName: "push", ref: "refs/heads/master", platformRun: false, runTests: true },
    {
      name: "a release-ci dispatch",
      eventName: "workflow_dispatch",
      ref: "refs/heads/release-ci/x",
      platformRun: false,
      runTests: true,
    },
    { name: "a pull request", eventName: "pull_request", ref: "refs/pull/1/merge", platformRun: false, runTests: true },
  ] as const)("#given $name #then runTests is $runTests", ({ eventName, ref, platformRun, runTests }) => {
    expect(classifyCiMode({ ...base, eventName, ref, platformRun })).toMatchObject({ runTests, runHeavy: true })
  })

  test("#given a web-only pull request #then no Linux test job runs either", () => {
    expect(
      classifyCiMode({
        ...base,
        eventName: "pull_request",
        changedPaths: ["packages/web/app/page.tsx"],
        mergeParentCount: 1,
      }),
    ).toMatchObject({ runHeavy: false, runTests: false })
  })

  test.each([
    { eventName: "pull_request", fullMatrix: false },
    { eventName: "push", fullMatrix: true },
    { eventName: "workflow_dispatch", fullMatrix: true },
  ] as const)(
    "#given $eventName #then fullMatrix is $fullMatrix and the heavy legs run",
    ({ eventName, fullMatrix }) => {
      expect(classifyCiMode({ ...base, eventName })).toMatchObject({ fullMatrix, runHeavy: true })
    },
  )

  test.each([
    { ref: "refs/heads/dev", platformRun: false, fullMatrix: false },
    { ref: "refs/heads/dev", platformRun: true, fullMatrix: true },
    { ref: "refs/heads/master", platformRun: false, fullMatrix: true },
  ] as const)(
    "#given a push to $ref with platformRun $platformRun #then fullMatrix is $fullMatrix (#10362)",
    ({ ref, platformRun, fullMatrix }) => {
      expect(classifyCiMode({ ...base, eventName: "push", ref, platformRun })).toMatchObject({
        fullMatrix,
        runHeavy: true,
      })
    },
  )

  test("#given a web-only pull request #then no heavy step runs", () => {
    const mode = classifyCiMode({
      ...base,
      eventName: "pull_request",
      changedPaths: ["packages/web/app/page.tsx"],
      mergeParentCount: 1,
    })
    expect(mode).toMatchObject({ runHeavy: false, fullMatrix: false })
  })

  test.each(["push", "workflow_dispatch"])("#given a docs-only %s #then all three platforms run", (eventName) => {
    expect(classifyCiMode({ ...base, eventName, changedPaths: ["docs/install.md"] })).toMatchObject({
      fullMatrix: true,
      runHeavy: true,
    })
  })

  test("#given a pull request without an available diff #then it fails safe to the full matrix", () => {
    expect(
      classifyCiMode({ ...base, eventName: "pull_request", changedPaths: [], diffAvailable: false }),
    ).toMatchObject({ fullMatrix: true, runHeavy: true })
  })

  test("#given the former label, body line and release-state branch flags #then a pull request still stays on Linux", () => {
    const result = spawnSync(
      "node",
      [
        classifier,
        ...["--event", "pull_request", "--message", "x", "--diff-available", "true", "--merge-parents", "2"],
        ...["--labels", '["ci:full-matrix"]', "--head-ref", "release/v9.9.9-source-state", "--platforms", "all"],
      ],
      { input: "README.md\0", encoding: "utf8" },
    )
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({
      generatedReleasePush: false,
      webOnly: false,
      runHeavy: true,
      runTests: true,
      fullMatrix: false,
      macosMatrix: false,
      windowsMatrix: false,
      osReasons: { macos: "no changed path needs macOS", windows: "no changed path needs Windows" },
      runtimeTouching: false,
      webDocTests: false,
    })
  })
})

// Include former path matches so broad words cannot start platform jobs again.
const platformClasses = [
  {
    name: "MemFS hook scripts",
    sensitive: false,
    inside: "packages/memory-core/src/memfs/hooks-scripts.ts",
    nearMiss: "packages/memory-core/src/recall/hooks-scripts.ts",
  },
  {
    name: "memory git boundary",
    sensitive: false,
    inside: "packages/memory-core/src/git/exec.ts",
    nearMiss: "packages/memory-core/src/gitignore/exec.ts",
  },
  {
    name: "memory resilient fs",
    sensitive: false,
    inside: "packages/memory-core/src/fs/rename-contention.ts",
    nearMiss: "packages/omo-opencode/src/fs/rename-contention.ts",
  },
  {
    name: "lock helpers",
    sensitive: false,
    inside: "packages/account-core/src/credential-lock.ts",
    nearMiss: "packages/lsp-core/src/lsp/clock.ts",
  },
  {
    name: "lock directories",
    sensitive: false,
    inside: "packages/memory-core/src/locks/acquire-core.ts",
    nearMiss: "packages/memory-core/src/blocks/acquire-core.ts",
  },
  {
    name: "platform-split tests",
    inside: "packages/senpi-task/src/runners/rpc-process.windows.test.ts",
    // A path naming windows is a platform path (#16737), so the near miss drops the word.
    nearMiss: "packages/memory-core/src/console-hide.test.ts",
  },
  {
    name: "posix-split tests",
    inside: "packages/omo-native/test/trust-helper.posix.test.ts",
    nearMiss: "packages/utils/src/posix-paths.test.ts",
  },
  { name: "shell scripts", sensitive: false, inside: "script/agent/setup.sh", nearMiss: "script/agent/setup-sh.txt" },
  {
    name: "PowerShell scripts",
    inside: "packages/omo-codex/plugin/components/bootstrap/scripts/node-dispatch.ps1",
    nearMiss: "packages/omo-codex/plugin/components/bootstrap/scripts/node-dispatch.txt",
  },
  {
    name: "Codex hook manifests",
    sensitive: false,
    inside: "packages/omo-codex/plugin/hooks/pre-tool-use-recommending-git-bash-mcp.json",
    nearMiss: "packages/omo-codex/plugin/components/rules/src/matcher.ts",
  },
  {
    name: "shared spawn boundary",
    inside: "packages/utils/src/runtime/spawn.ts",
    nearMiss: "packages/utils/src/string/spawn.ts",
  },
  {
    name: "shell and hook command executor",
    inside: "packages/omo-opencode/src/shared/command-executor/execute-hook-command.ts",
    nearMiss: "packages/prompts-core/src/model-resolver.ts",
  },
  {
    name: "RPC child-process runner",
    inside: "packages/senpi-task/src/runners/rpc/spawn.ts",
    nearMiss: "packages/senpi-task/src/runners/child-ancestry-labels.ts",
  },
  {
    name: "memory worker supervisor",
    inside: "packages/omo-senpi/src/components/memory/worker/spawn-supervisor.ts",
    nearMiss: "packages/omo-senpi/src/components/memory/commands/doctor-labels.ts",
  },
] as const

const pullRequest = { ...base, eventName: "pull_request", mergeParentCount: 1 }

describe("ci-mode platform-sensitive pull requests", () => {
  test.each(platformClasses)("#given $name #then only platform machinery selects an OS by path", (entry) => {
    const { inside, nearMiss } = entry
    const sensitive = !("sensitive" in entry) || entry.sensitive
    expect(isPlatformSensitivePath(inside)).toBe(sensitive)
    expect(classifyCiMode({ ...pullRequest, changedPaths: [nearMiss, inside] }).fullMatrix).toBe(sensitive)
  })

  test.each(platformClasses)("#given $name #then the near miss stays on Linux", ({ nearMiss }) => {
    expect(isPlatformSensitivePath(nearMiss)).toBe(false)
    const readChangedFile = () => "export const near = 1\n"
    expect(classifyCiMode({ ...pullRequest, changedPaths: [nearMiss], readChangedFile }).fullMatrix).toBe(false)
  })

  test.each([
    {
      signal: "a node:child_process import",
      content: 'import { spawn } from "node:child_process"\n',
      fullMatrix: true,
    },
    { signal: "a dynamic child_process import", content: 'await import("child_process")\n', fullMatrix: true },
    { signal: "Bun.spawn", content: 'export const run = () => Bun.spawn(["git"])\n', fullMatrix: true },
    {
      signal: "a process.platform branch",
      content: 'export const sep = process.platform === "win32" ? ";" : ":"\n',
      fullMatrix: true,
    },
    {
      signal: "an fs rename",
      content: 'import { renameSync } from "node:fs"\nexport const move = (a: string, b: string) => renameSync(a, b)\n',
      fullMatrix: true,
    },
    {
      signal: "an fs read only",
      content: 'import { readFileSync } from "node:fs"\nexport const load = (p: string) => readFileSync(p, "utf8")\n',
      fullMatrix: false,
    },
    { signal: "plain logic", content: "export const add = (a: number, b: number) => a + b\n", fullMatrix: false },
  ])("#given a new unlisted source file with $signal #then fullMatrix is $fullMatrix", ({ content, fullMatrix }) => {
    const path = "packages/utils/src/new-module.ts"
    const mode = classifyCiMode({
      ...pullRequest,
      changedPaths: [path],
      readChangedFile: (read) => (read === path ? content : undefined),
      readChangedDiff: () => added(content),
    })
    expect(mode.fullMatrix).toBe(fullMatrix)
  })

  // #16738 review: a test that spawns behaves per OS like the code it drives.
  test("#given a test file that spawns #then both OS legs run", () => {
    const path = "packages/utils/src/new-module.test.ts"
    const readChangedFile = () => 'import { spawn } from "node:child_process"\n'
    expect(
      classifyCiMode({
        ...pullRequest,
        changedPaths: [path],
        readChangedFile,
        readChangedDiff: () => added(readChangedFile()),
      }),
    ).toMatchObject({
      macosMatrix: true,
      windowsMatrix: true,
    })
  })

  // A bundle changed without its mapped source, and a deleted file with no diff to read, fail open (#16737).
  test.each([
    { name: "a generated bundle without its source", path: "packages/omo-native/bin/lib/service-auth.generated.js" },
    {
      name: "a tracked telemetry schema without its source",
      path: "packages/omo-senpi/src/components/telemetry/telemetry-schema.json",
    },
    { name: "a deleted file with no diff", path: "packages/utils/src/removed.ts" },
  ])("#given $name #then every OS runs", ({ path }) => {
    const mode = classifyCiMode({
      ...pullRequest,
      changedPaths: [path],
      readChangedDiff: () => undefined,
      readChangedFile: () => undefined,
    })
    expect(mode).toMatchObject({ macosMatrix: true, windowsMatrix: true })
  })

  test.each(["packages/omo-senpi/plugin/runtime/dag/sdk.js", "packages/omo-senpi/plugin/runtime/other/worker.js"])(
    "#given scoped build-output deletions beside an authored edit to %s #then both platforms run",
    (path) => {
      const mode = classifyCiMode({
        ...pullRequest,
        changedPaths: ["packages/omo-senpi/plugin/runtime/omo-sdk/sdk.js", path],
      })
      expect(mode).toMatchObject({ macosMatrix: true, windowsMatrix: true })
    },
  )

  // A unified diff of one file whose single hunk carries `body` (lines already prefixed with "+", "-" or " ").
  const hunk = (path: string, body: readonly string[], start = 10) =>
    [
      `diff --git a/${path} b/${path}`,
      `--- a/${path}`,
      `+++ b/${path}`,
      `@@ -${start},3 +${start},3 @@`,
      ...body,
      "",
    ].join("\n")

  test.each([
    {
      name: "process.platform elsewhere in the file, an unrelated hunk",
      content: 'export const sep = process.platform === "win32" ? ";" : ":"\nexport const add = (a, b) => a + b\n',
      body: [" export const one = 1", "-export const add = (a, b) => a + b", "+export const add = (a, b) => b + a"],
      fullMatrix: false,
      macos: false,
    },
    {
      name: "process.platform in the hunk's context",
      content: 'if (process.platform === "win32") {\n  run("a")\n}\n',
      body: [' if (process.platform === "win32") {', '-  run("a")', '+  run("b")'],
      fullMatrix: false,
    },
    {
      name: "child_process imported, an unrelated hunk",
      content: 'import { execFile } from "node:child_process"\nexport const label = "x"\n',
      body: ['-export const label = "x"', '+export const label = "y"'],
      fullMatrix: false,
    },
    {
      name: "child_process imported, a hunk changing the spawn call",
      content: 'import { execFile } from "node:child_process"\nexecFile("git", ["status"])\n',
      body: ['-execFile("git", ["log"])', '+execFile("git", ["status"])'],
      start: 2,
      fullMatrix: true,
    },
    {
      name: "fs imported, a hunk adding a rename",
      content: 'import { renameSync } from "node:fs"\nrenameSync(a, b)\n',
      body: ["+renameSync(a, b)"],
      fullMatrix: true,
    },
    {
      name: "fs rename elsewhere, a hunk editing a read",
      content: 'import { readFileSync, renameSync } from "node:fs"\nrenameSync(a, b)\nreadFileSync(c)\n',
      body: ["-readFileSync(d)", "+readFileSync(c)"],
      fullMatrix: false,
    },
  ])("#given $name #then fullMatrix is $fullMatrix (#16412)", ({ content, body, start, fullMatrix, macos }) => {
    const path = "packages/utils/src/module.ts"
    const mode = classifyCiMode({
      ...pullRequest,
      changedPaths: [path],
      readChangedFile: (read) => (read === path ? content : undefined),
      readChangedDiff: (read) => (read === path ? hunk(path, body, start) : undefined),
    })
    expect(mode.fullMatrix).toBe(fullMatrix)
    if (macos !== undefined) expect(mode.macosMatrix).toBe(macos)
  })

  // The four cases from the two #16589 reviews, as real `git diff -U3` output: each changes a process invocation whose
  // import and platform guard sit outside the hunk. The changed options and calls still select a leg.
  const realCase = (name: string, original: string, from: string, to: string) => {
    const repo = mkdtempSync(join(tmpdir(), "ci-process-call-"))
    try {
      expect(original).toContain(from)
      const edited = original.replace(from, to)
      const git = (...args: string[]) =>
        spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, encoding: "utf8" })
      git("init", "-q")
      writeFileSync(join(repo, name), original)
      git("add", ".")
      git("commit", "-qm", "base")
      writeFileSync(join(repo, name), edited)
      const diff = git("diff", "--no-color", "-U3").stdout
      expect(diff).toContain("@@")
      const path = `packages/x/src/${name}`
      return classifyCiMode({
        ...pullRequest,
        changedPaths: [path],
        readChangedFile: (read) => (read === path ? edited : undefined),
        readChangedDiff: (read) => (read === path ? diff : undefined),
      }).fullMatrix
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  }
  const realFile = (fixture: string) =>
    readFileSync(new URL(`./fixtures/ci-process-calls/${fixture}.txt`, import.meta.url), "utf8")
  const regexArgument = [
    'import { spawn } from "node:child_process"',
    "",
    "export function run(command: string, args: readonly string[]) {",
    "  return spawn(",
    "    command,",
    '    args.map((arg) => arg.replace(/[)]/, "")),',
    "    {",
    '      stdio: "ignore",',
    "      windowsHide: true,",
    "    },",
    "  )",
    "}",
    "",
  ].join("\n")

  test.each([
    {
      name: "an aliased spawn's options (cmux-notify.ts:64, `spawn as spawnChild`)",
      file: "cmux-notify.ts",
      original: realFile("cmux-notify.ts"),
      from: "detached: true, windowsHide",
      to: "detached: false, windowsHide",
    },
    {
      name: "an argument line of a multi-line spawnSync (windows-task-query.ts:29)",
      file: "windows-task-query.ts",
      original: realFile("windows-task-query.ts"),
      from: 'stdio: ["ignore", "pipe", "ignore"]',
      to: 'stdio: ["ignore", "ignore", "ignore"]',
    },
    {
      name: "a whole spawnSync statement replaced by a constant (windows-task-query.ts:25-30)",
      file: "windows-task-query.ts",
      original: realFile("windows-task-query.ts"),
      from: 'const result = spawnSync(command, args, {\n    encoding: "utf8",\n    timeout: 3_000,\n    windowsHide: true,\n    stdio: ["ignore", "pipe", "ignore"],\n  })',
      to: 'const result = { status: 0, stdout: "" }',
    },
    {
      name: "an options-only edit after a regex-literal argument",
      file: "regex-argument.ts",
      original: regexArgument,
      from: "windowsHide: true",
      to: "windowsHide: false",
    },
    {
      name: "an unrelated constant in a child_process file",
      expected: false,
      file: "cmux-notify.ts",
      original: realFile("cmux-notify.ts"),
      from: 'error: "OMO task failed"',
      to: 'error: "OMO task errored"',
    },
  ])(
    "#given a real diff of $name #then only process edits run platform tests (#16589 review)",
    ({ file, original, from, to, expected = true }) => {
      expect(realCase(file, original, from, to)).toBe(expected)
    },
  )

  test("#given a changed file whose diff cannot be read #then both platforms run", () => {
    const path = "packages/utils/src/module.ts"
    const mode = classifyCiMode({
      ...pullRequest,
      changedPaths: [path],
      readChangedFile: () => 'export const sep = process.platform === "win32" ? ";" : ":"\n',
      readChangedDiff: () => undefined,
    })
    expect(mode).toMatchObject({ fullMatrix: true, macosMatrix: true, windowsMatrix: true })
  })

  test("#given the CI entry point with BASE_SHA and GITHUB_SHA #then it probes the changed hunks", () => {
    const checkout = mkdtempSync(join(tmpdir(), "ci-fast-path-hunks-"))
    try {
      const git = (...args: string[]) =>
        spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: checkout, encoding: "utf8" })
      mkdirSync(join(checkout, "src"))
      const file = join(checkout, "src", "pkg.ts")
      const platform = 'export const sep = process.platform === "win32" ? ";" : ":"\n'
      const filler = Array.from({ length: 10 }, (_, line) => `export const v${line} = ${line}\n`).join("")
      git("init", "-q")
      writeFileSync(file, `${platform}${filler}export const label = "x"\n`)
      git("add", ".")
      git("commit", "-qm", "base")
      const baseSha = git("rev-parse", "HEAD").stdout.trim()
      writeFileSync(file, `${platform}${filler}export const label = "y"\n`)
      git("commit", "-qam", "head")
      const headSha = git("rev-parse", "HEAD").stdout.trim()
      const classify = (env: Record<string, string>) =>
        spawnSync(
          "node",
          [classifier, "--event", "pull_request", "--message", "x", "--diff-available", "true", "--merge-parents", "1"],
          { cwd: checkout, input: "src/pkg.ts\0", encoding: "utf8", env: { ...process.env, ...env } },
        )
      const withRange = classify({ BASE_SHA: baseSha, GITHUB_SHA: headSha })
      expect(withRange.status, withRange.stderr).toBe(0)
      expect(JSON.parse(withRange.stdout)).toMatchObject({ macosMatrix: false, windowsMatrix: false })
      const withoutRange = classify({ BASE_SHA: "", GITHUB_SHA: "" })
      expect(JSON.parse(withoutRange.stdout)).toMatchObject({ fullMatrix: true })
    } finally {
      rmSync(checkout, { recursive: true, force: true })
    }
  })

  test("#given a push touching only docs #then the full matrix still runs", () => {
    expect(classifyCiMode({ ...base, eventName: "push", changedPaths: ["docs/install.md"] }).fullMatrix).toBe(true)
  })

  test("#given the CI entry point #then missing diff range selects both legs even for readable files", () => {
    const checkout = mkdtempSync(join(tmpdir(), "ci-fast-path-probe-"))
    try {
      mkdirSync(join(checkout, "pkg"))
      writeFileSync(join(checkout, "pkg/spawner.ts"), 'import { execFile } from "node:child_process"\n')
      writeFileSync(join(checkout, "pkg/logic.ts"), "export const one = 1\n")
      const classify = (paths: string) =>
        spawnSync(
          "node",
          [classifier, "--event", "pull_request", "--message", "x", "--diff-available", "true", "--merge-parents", "1"],
          { cwd: checkout, input: paths, encoding: "utf8" },
        )
      // pkg/gone.ts has neither content nor a diff to read, so it fails open (#16737).
      for (const [paths, fullMatrix] of [
        ["pkg/spawner.ts\0", true],
        ["pkg/logic.ts\0", true],
        ["pkg/logic.ts\0pkg/gone.ts\0", true],
      ] as const) {
        const result = classify(paths)
        expect(result.status, result.stderr).toBe(0)
        expect(JSON.parse(result.stdout)).toMatchObject({ fullMatrix, macosMatrix: true, windowsMatrix: true })
      }
    } finally {
      rmSync(checkout, { recursive: true, force: true })
    }
  })
})
