/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { buildImportGraph, reachedSignals } from "./ci-platform-reach.mjs"
import { relatedTests } from "./ci-platform-related.mjs"
import { platformsOfChange } from "./ci-platform-rules.mjs"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))

function graphOf(files: Record<string, string>) {
  return buildImportGraph(
    "/repo",
    () => Object.keys(files),
    (_root: string, path: string) => files[path],
  )
}

describe("#16738 review: reachability through relative imports", () => {
  test("#given a neutral module a win32-branching module imports #then the reverse closure selects Windows only", () => {
    const graph = graphOf({
      "pkg/src/neutral.ts": "export const n = 1\n",
      "pkg/src/retry.ts": 'import { n } from "./neutral"\nexport const retry = process.platform === "win32" && n > 0\n',
    })
    expect(Object.keys(reachedSignals(graph, "pkg/src/neutral.ts")).sort()).toEqual(["windows"])
  })

  test("#given a test that loads support code which loads a spawning module #then the forward closure selects both", () => {
    const graph = graphOf({
      "pkg/src/a.test.ts": 'import { run } from "./support.js"\n',
      "pkg/src/support.ts": 'export { run } from "./runner"\n',
      "pkg/src/runner.ts": 'export const run = () => Bun.spawn(["git"])\n',
    })
    const reached = reachedSignals(graph, "pkg/src/a.test.ts")
    expect(reached).toEqual({
      macos: "loads pkg/src/runner.ts: spawn or divergent fs",
      windows: "loads pkg/src/runner.ts: spawn or divergent fs",
    })
  })

  test("#given modules with no platform signal on either side #then nothing is selected", () => {
    const graph = graphOf({
      "pkg/src/a.ts": 'import { b } from "./b"\nexport const a = b + 1\n',
      "pkg/src/b.ts": "export const b = 1\n",
      "pkg/src/c.ts": 'import { a } from "./a"\nexport const c = a\n',
    })
    expect(reachedSignals(graph, "pkg/src/a.ts")).toEqual({})
  })

  // The #16708 shape on the real tree: otlp-sender-core.ts loads otlp-spool-dir.ts (renames) and, through it,
  // otlp-spool-lock.ts (branches on win32). The graph still sees both, but a neutral edit selects neither.
  test("#given a neutral edit to the real OTLP sender #then only changed lines decide the legs", () => {
    const path = "packages/telemetry-core/src/otlp-sender-core.ts"
    const decided = platformsOfChange(
      [path],
      (read: string) => readFileSync(`${repoRoot}${read}`, "utf8"),
      () => "@@ -1,1 +1,1 @@\n-const a = 1\n+const a = 2\n",
    )
    const reached: Record<string, string> = reachedSignals(buildImportGraph(repoRoot), path)
    expect(Object.keys(reached).sort()).toEqual(["macos", "windows"])
    expect({ macos: decided.macos, windows: decided.windows }).toEqual({ macos: false, windows: false })
    expect(reached.macos).toContain("loads packages/telemetry-core/src/otlp-spool-dir.ts")
  })
})

describe("related platform test files", () => {
  const files = {
    "a.ts": "export const x=1",
    "index.ts": 'export {x} from "./a"',
    "one.test.ts": 'import {x} from "./index.js"',
    "a.windows.test.ts": "test()",
    "two.test.ts": "test()",
    "uncovered/orphan.ts": "export {}",
  }
  test("#given overlapping reverse imports, peers and a changed test #then plan each platform once", () => {
    let builds = 0
    const graph = () => {
      builds++
      return graphOf(files)
    }
    expect(relatedTests({ macos: ["two.test.ts"], windows: ["a.ts", "one.test.ts"] }, graph)).toEqual({
      macos: ["two.test.ts"],
      windows: ["a.windows.test.ts", "one.test.ts"],
    })
    expect(builds).toBe(1)
  })
  test("#given a CLI invoked by filename and a bundled entry #then select neighboring integration tests", () => {
    const graph = graphOf({
      "pkg/scripts/install.mjs": "run()",
      "pkg/test/install.test.mjs": "spawn()",
      "pkg/test/other.test.mjs": "test()",
      "src/worker/bootstrap.ts": "run()",
      "src/worker/process.integration.test.ts": "test()",
    })
    expect(
      relatedTests({ macos: ["pkg/scripts/install.mjs"], windows: ["src/worker/bootstrap.ts"] }, () => graph),
    ).toEqual({
      macos: ["pkg/test/install.test.mjs"],
      windows: ["src/worker/process.integration.test.ts"],
    })
  })
  test.each([null, "missing.ts", "uncovered/orphan.ts"])(
    "#given one input without mapped tests %p #then retain the full leg",
    (input) => {
      expect(relatedTests({ macos: ["a.ts", input], windows: [] }, () => graphOf(files))).toEqual({
        macos: null,
        windows: null,
      })
    },
  )
})

test("#18210: runtime pruning reaches the native binary build on both platforms", () => {
  // Given the changed files and platform-sensitive lines from #18210.
  const changes: Record<string, string> = {
    "changes/unreleased/18210.md": "### Fixed",
    "packages/omo-native/runtime-prune.ts": "rmSync(directory, { recursive: true, force: true })",
    "packages/omo-native/test/runtime-prune.test.ts": 'import { spawn } from "node:child_process"',
  }
  const inputs: Record<"macos" | "windows", (string | null)[]> = { macos: [], windows: [] }
  // When the classifier collects sources for the real import graph.
  platformsOfChange(
    Object.keys(changes),
    () => undefined,
    (path) => `@@ -0,0 +1 @@\n+${changes[path]}\n`,
    (os, path) => inputs[os].push(path),
  )
  // Then both legs must run with their full build setup.
  const sources = Object.keys(changes).slice(1)
  expect(inputs).toEqual({ macos: sources, windows: sources })
  expect(relatedTests(inputs, () => buildImportGraph(repoRoot))).toEqual({ macos: null, windows: null })
})

test("a transitive build dependency requires the full suite only on the affected OS", () => {
  const graph = graphOf({
    "script/build-widget.ts": "export const widget = 1",
    "support.ts": 'export { widget } from "./script/build-widget"',
    "widget.test.ts": 'import { widget } from "./support"',
    "pure.test.ts": "// See script/build-widget.ts for the build recipe.\ntest()",
  })
  expect(relatedTests({ macos: ["pure.test.ts"], windows: ["pure.test.ts", "widget.test.ts"] }, () => graph)).toEqual({
    macos: ["pure.test.ts"],
    windows: null,
  })
})

test.each([
  'spawn("bun", [join(root, "script", "build-widget.ts")])',
  'spawn("target/x86_64-pc-windows-msvc/release/widget.exe")',
  "spawn(process.env.OMO_WIDGET_TEST_BINARY)",
])("a fixture can consume a compiled binary without importing its builder: %s", (command) => {
  const graph = graphOf({ "consumer.test.ts": 'import "./fixture"', "fixture.ts": command })
  expect(relatedTests({ windows: ["consumer.test.ts"] }, () => graph).windows).toBeNull()
})
