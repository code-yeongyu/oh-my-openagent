#!/usr/bin/env bun
// ci.yml "Verify release-written schema artifacts" (#13256). Only the release writes assets/omo.schema.json and
// assets/oh-my-opencode.schema.json, so a pull request is compared exactly when its own diff changes one of them: the
// release-state PR, a manual release-state landing (#14818, any branch name), or a PR the changelog gate also refuses.
// The comparison runs at the PR's head commit, where the stamp wrote the bytes, not at the merge ref, so a base that
// gained a schema-source change after the stamp cannot fail a correct stamp.
// usage: bun script/verify-release-written-schemas.ts <merge-commit>   (CI passes the pull request's merge ref, HEAD)

import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { RELEASE_SCHEMA_FILES } from "./release-state-paths.mjs"

const git = (args: readonly string[], cwd = process.cwd()) =>
  execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })

function verify(merge: string): number {
  const [, base, head, ...extra] = git(["rev-list", "--parents", "-n", "1", merge]).trim().split(" ")
  if (base === undefined || head === undefined || extra.length > 0)
    throw new Error(`${merge} is not a two-parent pull request merge commit`)
  const changed = git(["diff", "--no-renames", "--name-only", base, merge, "--", ...RELEASE_SCHEMA_FILES])
    .split("\n")
    .filter(Boolean)
  if (changed.length === 0) {
    console.log("This pull request does not change assets/*.schema.json; they describe the last release (#13256).")
    return 0
  }
  // Inside the repository, so the generator resolves its dependencies from the root node_modules.
  const root = git(["rev-parse", "--show-toplevel"]).trim()
  const worktree = mkdtempSync(join(root, ".release-schema-head-"))
  rmSync(worktree, { recursive: true, force: true })
  git(["worktree", "add", "--quiet", "--detach", worktree, head])
  try {
    // The head's own builder, by its path inside that worktree, on the bun running this script.
    execFileSync(process.execPath, [join(worktree, "script", "build-schema.ts"), "assets"], {
      cwd: worktree,
      stdio: "inherit",
    })
    const stale = git(["status", "--porcelain", "--", ...RELEASE_SCHEMA_FILES], worktree)
      .split("\n")
      .filter(Boolean)
      .map((line) => line.slice(3))
    if (stale.length === 0) {
      console.log(`${changed.join(", ")}: equal to a fresh 'bun script/build-schema.ts assets' at ${head}.`)
      return 0
    }
    console.error(
      `::error::${stale.join(", ")} differ from a fresh 'bun script/build-schema.ts assets' at ${head}. Only the release stamp writes these files (#13256).`,
    )
    return 1
  } finally {
    git(["worktree", "remove", "--force", worktree])
  }
}

const [merge] = process.argv.slice(2)
if (merge === undefined) throw new Error("usage: verify-release-written-schemas.ts <merge-commit>")
process.exit(verify(merge))
