#!/usr/bin/env bun

// The guard behind the web-only root test selection (#16739). A pull request that adds or changes a root test the
// selection (script/ci-web-doc-tests.ts) does not list runs that test twice: once as checked out, and once with every
// tracked docs/** and packages/web/** file removed. A test that passes the first run and fails the second reads those
// trees, so a later docs-only or web-only pull request could break it unnoticed; the guard fails and names it. A test
// that already fails as checked out is left to the root test jobs.
//
// usage, from the repository root: bun script/ci-web-doc-guard.ts list|check <base sha>

import { execFileSync } from "node:child_process"
import { appendFileSync, rmSync } from "node:fs"
import { discoverTestFiles } from "./ci-test-discovery.ts"
import { webDocTestFiles } from "./ci-web-doc-tests.ts"

// packages/web/package.json stays: the workspace install still resolves it.
const keptFiles = new Set(["packages/web/package.json"])

function git(args: readonly string[]): string {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
}

function unselectedChangedTests(base: string, config = "bunfig.toml"): string[] {
  const changed = new Set(git(["diff", "--name-only", "-z", "--diff-filter=AMR", base, "HEAD"]).split("\0"))
  const selected = new Set(webDocTestFiles(config))
  return [...discoverTestFiles(config)].filter((path) => changed.has(path) && !selected.has(path)).sort()
}

function passes(path: string): boolean {
  return Bun.spawnSync(["bun", "test", "--timeout", "20000", `./${path}`], { stdio: ["ignore", "inherit", "inherit"] })
    .success
}

function removeDocsAndWeb(): void {
  for (const path of git(["ls-files", "-z", "--", "docs", "packages/web"]).split("\0")) {
    if (path.length > 0 && !keptFiles.has(path)) rmSync(path, { force: true })
  }
}

// Each candidate as checked out, then without the docs and web trees; the trees are restored before returning.
function readersOutsideSelection(candidates: readonly string[]): { readers: string[]; failing: string[] } {
  const failing = candidates.filter((path) => !passes(path))
  const passing = candidates.filter((path) => !failing.includes(path))
  if (passing.length === 0) return { readers: [], failing }
  removeDocsAndWeb()
  try {
    return { readers: passing.filter((path) => !passes(path)), failing }
  } finally {
    git(["checkout", "--", "docs", "packages/web"])
  }
}

if (import.meta.main) {
  const [mode, base] = process.argv.slice(2)
  if ((mode !== "list" && mode !== "check") || base === undefined) {
    throw new Error("usage: bun script/ci-web-doc-guard.ts list|check <base sha>")
  }
  const candidates = unselectedChangedTests(base)
  console.log(
    `${candidates.length} changed root test(s) outside the web-only selection${candidates.length ? ":" : "."}`,
  )
  for (const path of candidates) console.log(`  ${path}`)
  const output = process.env["GITHUB_OUTPUT"]
  if (mode === "list") {
    if (output) appendFileSync(output, `candidates=${candidates.length}\n`)
    process.exit(0)
  }
  const { readers, failing } = readersOutsideSelection(candidates)
  for (const path of failing) console.log(`::notice title=web-doc guard::${path} fails as checked out; skipped here`)
  for (const path of readers) {
    console.log(
      `::error title=web-doc guard::${path} reads docs/** or packages/web/** but the web-only selection does not run it. ` +
        "Name the path in the test, or add it to INDIRECT_READERS in script/ci-web-doc-tests.ts with the reason.",
    )
  }
  process.exit(readers.length === 0 ? 0 : 1)
}
