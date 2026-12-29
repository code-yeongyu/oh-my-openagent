#!/usr/bin/env bun

// The root tests a web-only pull request still runs (#16739). A change to only docs/** or packages/web/** takes the
// web-only path: ci-mode sets run_tests=false and no root test job runs, yet some root tests read those trees (the docs
// a guard checks, the packages/web messages an audit compares). ci.yml's web-doc-tests job runs exactly the tests this
// module selects, so a docs or web change that breaks one fails its pull request instead of the next platform run.
//
// A test is selected when its source names a path under docs/ or packages/web/ in one of the shapes the suite uses to
// reach the repository root: a string that starts with the tree ("docs/guide/x.md", "../../docs", a glob like
// "packages/web/src/**"), a template segment after an expression (`${root}/docs/x.md`), or path segments
// (join(root, "docs", ...), join(root, "packages", "web", ...)). A URL that merely contains /docs/ is not a read.
// A test that reaches the trees without naming them (a helper module's path constant, a walk over every tracked file)
// is listed in INDIRECT_READERS; script/ci-web-doc-guard.ts fails a pull request that adds or changes such a test
// without listing it.

import { readFileSync } from "node:fs"
import { dirname } from "node:path"
import { discoverTestFiles } from "./ci-test-discovery.ts"

export interface IndirectReader {
  /** Repository-relative test path, as bun test discovers it. */
  readonly path: string
  /** How the test reaches docs/** or packages/web/** without naming the path in its own source. */
  readonly reason: string
}

// Measured by removing every docs/** and packages/web/** file and running the whole root suite (#16739): these failed
// there, passed with the trees in place, and name no docs or web path themselves.
export const INDIRECT_READERS: readonly IndirectReader[] = [
  {
    path: "script/build-service-auth.test.ts",
    reason: "reads every tracked build script, packages/web/scripts included",
  },
  {
    path: "script/knip-config.test.ts",
    reason: "composes every workspace's knip fragment, packages/web/knip.workspace.jsonc included",
  },
  { path: "script/knip-coverage.test.ts", reason: "runs knip with the composed config, which reads packages/web" },
  { path: "script/knip-entry-exports.test.ts", reason: "runs knip with the composed config, which reads packages/web" },
  {
    path: "script/remote-import-guard.test.ts",
    reason: "scans every source under packages/**, packages/web included",
  },
  {
    path: "script/rpc-relay-parity.test.ts",
    reason: "compares docs/reference/rpc-relay-parity.md through script/rpc-relay-parity.ts's TABLE_PATH",
  },
  {
    path: "script/sdk-parity/registry.test.ts",
    reason: "compares docs/reference/omo-sdk-first-party-design.md through a path constant in script/sdk-parity",
  },
  {
    path: "script/test-environment-isolation.test.ts",
    reason: "reads every tracked test source (git ls-files), packages/web/e2e included",
  },
]

const docsOrWebReference = [
  /["'`](?:\.{1,2}\/)*(?:docs|packages\/web)(?:\/|["'`])/,
  /\}\/(?:docs|packages\/web)(?:\/|["'`])/,
  /["']packages["']\s*,\s*["']web["']/,
]

export function readsDocsOrWeb(source: string): boolean {
  return docsOrWebReference.some((pattern) => pattern.test(source))
}

export function webDocTestFiles(config = "bunfig.toml"): string[] {
  const indirect = new Set(INDIRECT_READERS.map((reader) => reader.path))
  return [...discoverTestFiles(config)]
    .filter((path) => indirect.has(path) || readsDocsOrWeb(readFileSync(path, "utf8")))
    .sort()
}

if (import.meta.main) {
  process.chdir(dirname(import.meta.dir))
  const files = webDocTestFiles()
  // An empty list would turn `bun test` into the whole suite; the four tests named in #16739 always match.
  if (files.length === 0) throw new Error("no root test reads docs/** or packages/web/**; the detector is broken")
  console.log(`Running ${files.length} root test file(s) that read docs/** or packages/web/**:`)
  for (const file of files) console.log(`  ${file}`)
  // A "./" filter is a path in bun test; a bare one is a substring that could select other files.
  const run = Bun.spawnSync(["bun", "test", "--timeout", "20000", ...files.map((file) => `./${file}`)], {
    stdio: ["inherit", "inherit", "inherit"],
  })
  process.exit(run.exitCode ?? 1)
}
