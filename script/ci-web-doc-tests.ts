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
// New tests that read these trees are picked up the same way, without a list to update.

import { readFileSync } from "node:fs"
import { discoverTestFiles } from "./ci-test-discovery.ts"

const docsOrWebReference = [
  /["'`](?:\.{1,2}\/)*(?:docs|packages\/web)(?:\/|["'`])/,
  /\}\/(?:docs|packages\/web)(?:\/|["'`])/,
  /["']packages["']\s*,\s*["']web["']/,
]

export function readsDocsOrWeb(source: string): boolean {
  return docsOrWebReference.some((pattern) => pattern.test(source))
}

export function webDocTestFiles(config = "bunfig.toml"): string[] {
  return [...discoverTestFiles(config)].filter((path) => readsDocsOrWeb(readFileSync(path, "utf8"))).sort()
}

if (import.meta.main) {
  process.chdir(new URL("..", import.meta.url).pathname)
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
