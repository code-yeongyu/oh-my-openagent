/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { buildImportGraph, reachedSignals } from "./ci-platform-reach.mjs"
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
