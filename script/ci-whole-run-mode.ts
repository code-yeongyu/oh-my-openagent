import { $ } from "bun"

import { type CiMode, classifyCiMode } from "./ci-fast-path.mjs"

// ci.yml's ci-mode job for a pull request, run by the planner on the host: the same classifier over the diff between
// the merge base with the base branch and the head, with file contents and hunks read from git at those commits.
// Changed paths are PR-controlled: --literal-pathspecs keeps a name like `:(icase)x.ts` from acting as pathspec magic,
// and a path whose diff comes back empty is probed as a whole file, as the classifier does without hunks.
export async function classifyPullRequest(repoDir: string, baseRef: string, sha: string): Promise<CiMode> {
  const mergeBase = (await $`git -C ${repoDir} merge-base ${baseRef} ${sha}`.nothrow().quiet().text()).trim()
  const listed =
    mergeBase === "" ? null : await $`git -C ${repoDir} diff --name-only -z ${mergeBase} ${sha}`.nothrow().quiet()
  const diffAvailable = listed !== null && listed.exitCode === 0
  const changedPaths = diffAvailable
    ? listed.stdout
        .toString()
        .split("\0")
        .filter((path) => path !== "")
    : []
  if (diffAvailable && changedPaths.length === 0) throw new Error(`no changes between ${baseRef} and ${sha}`)
  const contents = new Map<string, string | undefined>()
  const diffs = new Map<string, string | undefined>()
  for (const path of changedPaths) {
    const shown = await $`git -C ${repoDir} show ${`${sha}:${path}`}`.nothrow().quiet()
    contents.set(path, shown.exitCode === 0 ? shown.stdout.toString() : undefined)
    const hunks =
      await $`git --literal-pathspecs -C ${repoDir} diff --no-color --text --no-textconv --no-ext-diff -U3 ${mergeBase} ${sha} -- ${path}`
        .nothrow()
        .quiet()
    const diff = hunks.exitCode === 0 ? hunks.stdout.toString() : ""
    diffs.set(path, diff === "" ? undefined : diff)
  }
  return classifyCiMode({
    eventName: "pull_request",
    headCommitMessage: "",
    changedPaths,
    diffAvailable,
    mergeParentCount: 2,
    readChangedFile: (path) => contents.get(path),
    readChangedDiff: (path) => diffs.get(path),
  })
}
