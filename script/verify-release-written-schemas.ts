#!/usr/bin/env bun
// ci.yml "Verify release-written schema artifacts" (#13256). Only the release writes assets/omo.schema.json and
// assets/oh-my-opencode.schema.json, so a pull request is compared exactly when its own diff changes one of them: the
// release-state PR, a manual release-state landing (#14818, any branch name), or a PR the changelog gate also refuses.
// The comparison runs at the PR's head commit, where the stamp wrote the bytes, not at the merge ref, so a base that
// gained a schema-source change after the stamp cannot fail a correct stamp. A landing of a pinned stamp on a newer base
// (publish.yml; second parent = the stamp) is compared with the stamp instead: its schemas must be the stamp's bytes, which
// must equal a fresh build at the stamp, so the base's unreleased config never reaches the published schemas.
// usage: bun script/verify-release-written-schemas.ts <merge-commit>   (CI passes the pull request's merge ref, HEAD)

import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { RELEASE_SCHEMA_FILES, stampRefusals } from "./release-state-paths.mjs"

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
  // CI checks out the merge ref at depth 2, where the head is a shallow boundary and hides its parents: deepen to the
  // head's grandparents (landing -> stamp -> pin) so a landing is recognised.
  if (git(["rev-parse", "--is-shallow-repository"]).trim() === "true")
    git(["fetch", "--quiet", "--no-tags", "--depth=3", "origin", head])
  const stamp = landedStamp(head)
  if (stamp !== undefined) {
    const differing = git(["diff", "--name-only", stamp, head, "--", ...RELEASE_SCHEMA_FILES])
      .split("\n")
      .filter(Boolean)
    if (differing.length > 0) {
      console.error(
        `::error::${differing.join(", ")} differ from the landed release stamp ${stamp}. A landing keeps the published stamp's schemas (#13256).`,
      )
      return 1
    }
  }
  const source = stamp ?? head
  // Inside the repository, so the generator resolves its dependencies from the root node_modules.
  const root = git(["rev-parse", "--show-toplevel"]).trim()
  const worktree = mkdtempSync(join(root, ".release-schema-head-"))
  rmSync(worktree, { recursive: true, force: true })
  git(["worktree", "add", "--quiet", "--detach", worktree, source])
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
      console.log(`${changed.join(", ")}: equal to a fresh 'bun script/build-schema.ts assets' at ${source}.`)
      return 0
    }
    console.error(
      `::error::${stale.join(", ")} differ from a fresh 'bun script/build-schema.ts assets' at ${source}. Only the release stamp writes these files (#13256).`,
    )
    return 1
  } finally {
    git(["worktree", "remove", "--force", worktree])
  }
}

/**
 * The release stamp a landing merges as its second parent: a commit whose diff from its own pin is a stamp and moves the
 * release version. The version bump, not a schema write, is what makes it a stamp: a release whose schema source did not
 * change since the last one leaves the schemas alone, and its landing still keeps them (v5.1.111, #16746). An empty or
 * prose-only diff passes stampRefusals but moves no version.
 */
function landedStamp(head: string): string | undefined {
  const [, , stamp, ...extra] = git(["rev-list", "--parents", "-n", "1", head]).trim().split(" ")
  if (stamp === undefined || extra.length > 0) return undefined
  const pin = git(["rev-parse", `${stamp}^1`]).trim()
  const version = (commit: string): unknown => JSON.parse(git(["show", `${commit}:package.json`])).version
  return version(pin) !== version(stamp) && stampRefusals(pin, stamp).length === 0 ? stamp : undefined
}

const [merge] = process.argv.slice(2)
if (merge === undefined) throw new Error("usage: verify-release-written-schemas.ts <merge-commit>")
process.exit(verify(merge))
