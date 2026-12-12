/// <reference types="bun-types" />

// One CI rule (#16077): a pull request runs the Linux legs; every push and dispatch runs Linux, macOS and Windows. No
// label, PR body line or branch name changes that, so the classifier takes none of them. The exception (#16456): a
// pull request touching a platform-sensitive path runs the full matrix, because #16435 broke Windows only on dev.
import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { classifyCiMode, isPlatformSensitivePath } from "./ci-fast-path.mjs"

const classifier = fileURLToPath(new URL("./ci-fast-path.mjs", import.meta.url))

const base = {
  headCommitMessage: "Merge pull request #1 from code-yeongyu/x",
  changedPaths: ["packages/utils/src/a.ts"],
  diffAvailable: true,
  mergeParentCount: 2,
}

describe("ci-mode OS matrix", () => {
  // The light set per dev commit (#16412): a dev push runs no Linux test job; the newest commit's ci-platform.yml run
  // does, as do pull requests, dispatches (release CI) and master pushes.
  test.each([
    { name: "a light dev push", eventName: "push", ref: "refs/heads/dev", platformRun: false, runTests: false },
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
      { input: "crates/omo/src/lib.rs\0", encoding: "utf8" },
    )
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({
      generatedReleasePush: false,
      webOnly: false,
      runHeavy: true,
      runTests: true,
      fullMatrix: false,
      runtimeTouching: true,
    })
  })
})

// Each platform-sensitive class: one path that selects the full matrix on a pull request and one near miss that
// keeps the Linux fast path.
const platformClasses = [
  {
    name: "MemFS hook scripts",
    inside: "packages/memory-core/src/memfs/hooks-scripts.ts",
    nearMiss: "packages/memory-core/src/recall/hooks-scripts.ts",
  },
  {
    name: "memory git boundary",
    inside: "packages/memory-core/src/git/exec.ts",
    nearMiss: "packages/memory-core/src/gitignore/exec.ts",
  },
  {
    name: "memory resilient fs",
    inside: "packages/memory-core/src/fs/rename-contention.ts",
    nearMiss: "packages/omo-opencode/src/fs/rename-contention.ts",
  },
  {
    name: "lock helpers",
    inside: "packages/account-core/src/credential-lock.ts",
    nearMiss: "packages/lsp-core/src/lsp/clock.ts",
  },
  {
    name: "lock directories",
    inside: "packages/memory-core/src/locks/acquire-core.ts",
    nearMiss: "packages/memory-core/src/blocks/acquire-core.ts",
  },
  {
    name: "platform-split tests",
    inside: "packages/senpi-task/src/runners/rpc-process.windows.test.ts",
    nearMiss: "packages/memory-core/src/windows-console-hide.test.ts",
  },
  {
    name: "posix-split tests",
    inside: "packages/omo-native/test/trust-helper.posix.test.ts",
    nearMiss: "packages/utils/src/posix-paths.test.ts",
  },
  { name: "shell scripts", inside: "script/agent/setup.sh", nearMiss: "script/agent/setup-sh.md" },
  {
    name: "PowerShell scripts",
    inside: "packages/omo-codex/plugin/components/bootstrap/scripts/node-dispatch.ps1",
    nearMiss: "packages/omo-codex/plugin/components/bootstrap/scripts/node-dispatch.md",
  },
  {
    name: "Codex hook manifests",
    inside: "packages/omo-codex/plugin/hooks/pre-tool-use-recommending-git-bash-mcp.json",
    nearMiss: "packages/omo-opencode/src/hooks/keyword-detector/index.ts",
  },
  {
    name: "shared spawn boundary",
    inside: "packages/utils/src/runtime/spawn.ts",
    nearMiss: "packages/utils/src/string/spawn.ts",
  },
  {
    name: "shell and hook command executor",
    inside: "packages/omo-opencode/src/shared/command-executor/execute-hook-command.ts",
    nearMiss: "packages/omo-opencode/src/shared/model-resolver.ts",
  },
  {
    name: "RPC child-process runner",
    inside: "packages/senpi-task/src/runners/rpc/spawn.ts",
    nearMiss: "packages/senpi-task/src/runners/child-ancestry.ts",
  },
  {
    name: "memory worker supervisor",
    inside: "packages/omo-senpi/src/components/memory/worker/spawn-supervisor.ts",
    nearMiss: "packages/omo-senpi/src/components/memory/commands/doctor-checks.ts",
  },
] as const

const pullRequest = { ...base, eventName: "pull_request", mergeParentCount: 1 }

describe("ci-mode platform-sensitive pull requests", () => {
  test.each(platformClasses)("#given $name #then the inside path selects the full matrix", ({ inside, nearMiss }) => {
    expect(isPlatformSensitivePath(inside)).toBe(true)
    expect(classifyCiMode({ ...pullRequest, changedPaths: [nearMiss, inside] }).fullMatrix).toBe(true)
  })

  test.each(platformClasses)("#given $name #then the near miss stays on Linux", ({ nearMiss }) => {
    expect(isPlatformSensitivePath(nearMiss)).toBe(false)
    expect(classifyCiMode({ ...pullRequest, changedPaths: [nearMiss] }).fullMatrix).toBe(false)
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
    })
    expect(mode.fullMatrix).toBe(fullMatrix)
  })

  test.each([
    { name: "a test file", path: "packages/utils/src/new-module.test.ts" },
    { name: "a generated bundle", path: "packages/omo-senpi/plugin/extensions/omo.js" },
    { name: "a deleted file", path: "packages/utils/src/removed.ts" },
  ])("#given $name #then its content is not probed", ({ path }) => {
    const readChangedFile = (read: string) =>
      read === path && !path.endsWith("removed.ts") ? 'import { spawn } from "node:child_process"\n' : undefined
    expect(classifyCiMode({ ...pullRequest, changedPaths: [path], readChangedFile }).fullMatrix).toBe(false)
  })

  test("#given a push touching only docs #then the full matrix still runs", () => {
    expect(classifyCiMode({ ...base, eventName: "push", changedPaths: ["docs/install.md"] }).fullMatrix).toBe(true)
  })

  test("#given the CI entry point #then it probes changed files from the checkout", () => {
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
      for (const [paths, fullMatrix] of [
        ["pkg/spawner.ts\0pkg/gone.ts\0", true],
        ["pkg/logic.ts\0pkg/gone.ts\0", false],
      ] as const) {
        const result = classify(paths)
        expect(result.status, result.stderr).toBe(0)
        expect(JSON.parse(result.stdout)).toMatchObject({ fullMatrix })
      }
    } finally {
      rmSync(checkout, { recursive: true, force: true })
    }
  })
})
