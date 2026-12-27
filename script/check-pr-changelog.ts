#!/usr/bin/env bun
import { execFileSync } from "node:child_process"
import { checkPrChangelog, fetchBaseIfMissing, FRAGMENT_DIR, fragmentPath } from "./changelog-gate-rules.ts"
import { GATE_CONFIG } from "./changelog-gate.config.ts"
import { isUserFacingPath as isShippedPath, shippingPolicy } from "./changelog-shipping-policy.mjs"
import { checkPackageLogs } from "./package-log-gate.ts"
import { releaseStateTag } from "./release-pr-marker.ts"
import {
  type LandingGit,
  CHANGELOG_PATHSPECS,
  judgeReleaseStateLanding,
  parseLandedPr,
} from "./release-state-landing.ts"
import { projectRelease, verifyProjection } from "./overlapping-release.ts"
import { olderLandingRefusals } from "./release-state-paths.mjs"
import { checkReleaseWrittenSchemas } from "./release-written-schemas.ts"

function run(): number {
  const base = process.env["CHANGELOG_GATE_BASE"]
  const baseRef = process.env["CHANGELOG_GATE_BASE_REF"]
  const branch = process.env["CHANGELOG_GATE_BRANCH"] ?? ""
  const actor = process.env["CHANGELOG_GATE_ACTOR"] ?? ""
  const prRaw = process.env["CHANGELOG_GATE_PR"] ?? ""
  const labels: readonly string[] = JSON.parse(process.env["CHANGELOG_GATE_LABELS"] ?? "[]")
  // The release-state PR is what only the release-state reconciler produces: a release branch pushed to this repository
  // (CHANGELOG_GATE_RELEASE) carrying the release title/body/branch marker (#10709). Its author is NOT part of it:
  // An existing PR can be refreshed on its fixed branch. Its original author decides nothing (#11704).
  const releaseTag =
    process.env["CHANGELOG_GATE_RELEASE"] === "1" && GATE_CONFIG.releaseBranchPattern.test(branch)
      ? releaseStateTag({
          branch,
          title: process.env["CHANGELOG_GATE_TITLE"] ?? "",
          body: process.env["CHANGELOG_GATE_BODY"] ?? "",
        })
      : null
  if (!base) throw new Error("missing CHANGELOG_GATE_BASE")
  if (prRaw && !/^\d+$/.test(prRaw)) throw new Error("CHANGELOG_GATE_PR must be a PR number")
  const prNumber = prRaw ? Number(prRaw) : 0
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      encoding: "utf-8",
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    })
  fetchBaseIfMissing((args) => git(...args), base)
  const resolveBaseBranch = (): string | null => {
    if (!baseRef) return null
    try {
      git("fetch", "origin", baseRef)
    } catch {
      /* already current or offline */
    }
    try {
      return git("rev-parse", "--verify", "--end-of-options", `origin/${baseRef}^{commit}`).trim()
    } catch {
      return null
    }
  }
  const baseBranchHead = resolveBaseBranch()
  if (baseBranchHead === null) {
    console.error(
      "changelog-gate: WARN - could not resolve the base branch head; diffing against the (possibly stale) PR base sha",
    )
  }
  const baseHead = baseBranchHead ?? git("rev-parse", "--verify", "--end-of-options", `${base}^{commit}`).trim()
  const [head, baseSide, prSide, ...extraParents] = git("rev-list", "--parents", "-n", "1", "HEAD").trim().split(" ")
  const mergeBase = git("merge-base", baseHead, head).trim()
  const reverted = exactRevertOf(branch, mergeBase, head, git)
  if (reverted !== null) {
    // auto-revert.yml's PR (#16077) undoes one merge exactly, its fragment and package-log blocks included: what the
    // reverted PR owed the changelog leaves with it, so there is nothing to add and nothing hand-edited to refuse.
    console.log(`changelog-gate: PASS - exact revert of ${reverted}`)
    console.log("changelog-gate: package logs PASS - exact revert")
    return 0
  }
  // #14818: a PR that lands an open release-state PR's unchanged stamp is judged as that release PR. The facts about
  // the landed PR come from the workflow; every git fact is re-derived here, and any gap means "not a landing".
  const prHead = process.env["CHANGELOG_GATE_HEAD_SHA"] ?? ""
  const landingGit: LandingGit = {
    parents: (rev) => git("rev-list", "--parents", "-n", "1", rev).trim().split(" ").slice(1),
    isAncestor,
    changelogDiff: (from, to) =>
      git("diff", "--no-renames", "--full-index", "--binary", from, to, "--", ...CHANGELOG_PATHSPECS),
  }
  const publishedStamp =
    releaseTag !== null && git("tag", "--list", releaseTag).trim() === releaseTag
      ? git("rev-parse", "--verify", `refs/tags/${releaseTag}^{commit}`).trim()
      : null
  const landing =
    publishedStamp === null && prHead !== "" && (prHead === head || prHead === prSide)
      ? judgeReleaseStateLanding(
          {
            headSha: prHead,
            repo: process.env["CHANGELOG_GATE_REPO"] ?? "",
            baseHead,
            landedPr: parseLandedPr(process.env["CHANGELOG_GATE_LANDING_PR"]),
          },
          landingGit,
        )
      : null
  if (landing !== null) {
    console.log(
      landing.landing
        ? `changelog-gate: release-state landing of ${landing.stamp}`
        : `changelog-gate: not a release-state landing - ${landing.reason}`,
    )
  }
  const isReleaseWorkflow = releaseTag !== null || landing?.landing === true
  // CI checks out refs/pull/<n>/merge: the PR merged into the base tip. There the release owes the fragments at its
  // cut (the PR side's merge base), and fragments the base gained after the cut belong to the next release (#11554).
  // The reconciler opens the landing itself as the release PR. Once dev merges into that branch its
  // merge base moves, but the published tag still identifies the original cut (#16661).
  let cut = mergeBase
  let postCutBase: string | undefined
  if (publishedStamp !== null) {
    const [pin, otherParent] = landingGit.parents(publishedStamp)
    if (
      !pin ||
      otherParent ||
      (prHead && prHead !== head && prHead !== prSide) ||
      !isAncestor(publishedStamp, prHead || head) ||
      isAncestor(publishedStamp, mergeBase)
    ) {
      console.log(`changelog-gate: FAIL - ${releaseTag} is not a published stamp from this base in the PR history`)
      return 1
    }
    const baseVersion = JSON.parse(git("show", `${mergeBase}:package.json`)).version
    if (
      releaseTag &&
      (!isAncestor(pin, mergeBase) ||
        (typeof baseVersion === "string" && Bun.semver.order(releaseTag.slice(1), baseVersion) < 0) ||
        landingGit.changelogDiff(pin, publishedStamp) !== landingGit.changelogDiff(mergeBase, head))
    ) {
      try {
        const proof = projectRelease(git, publishedStamp, mergeBase, releaseTag)
        if (!proof.older && !proof.remaining.length && !proof.reverted.length) {
          throw new Error(`no remaining notes for ${releaseTag} on ${proof.baseVersion}`)
        }
        verifyProjection(git, mergeBase, head, proof.expected)
        if (proof.older) {
          const errors = olderLandingRefusals(mergeBase, head, proof)
          if (errors.length) throw new Error(errors.join(", "))
          if (!proof.remaining.length) {
            const parents = landingGit.parents(prHead || head)
            if (
              parents.length !== 2 ||
              parents[0] !== mergeBase ||
              parents[1] !== publishedStamp ||
              !isAncestor(publishedStamp, "refs/remotes/origin/master") ||
              olderLandingRefusals(mergeBase, prHead || head, proof).length
            ) {
              throw new Error("not an ancestry-only mirror landing")
            }
            console.log(
              `changelog-gate: PASS - ${releaseTag} mirror ancestry, ${proof.coverage.length} proven fragments, unchanged base tree`,
            )
            console.log("changelog-gate: package logs PASS - unchanged base tree")
            return 0
          }
        }
      } catch (error) {
        console.log(`changelog-gate: FAIL - release notes differ from the published stamp ${releaseTag}`)
        console.error(error instanceof Error ? error.message : error)
        return 1
      }
    }
    cut = pin
    postCutBase = mergeBase
    console.log(`changelog-gate: published stamp ${releaseTag} at ${publishedStamp}, cut ${cut}`)
  } else if (landing?.landing === true) {
    // On a merge ref the base may have gained fragments since the landing's first parent.
    cut = git("merge-base", baseHead, landing.stamp).trim()
    postCutBase = prHead === prSide ? baseSide : landing.firstParent
  } else if (
    baseSide !== undefined &&
    prSide !== undefined &&
    extraParents.length === 0 &&
    isAncestor(baseSide, baseHead)
  ) {
    cut = git("merge-base", baseHead, prSide).trim()
    postCutBase = baseSide
  }
  // A rejected stamp needs no file inventory or manifest reads. Keep those Git processes off its failure path.
  // Collect added/modified/deleted paths in one diff and reuse the head/merge-base trees for fragments and existence
  // checks so Windows does not pay redundant git.exe spawns per invocation (#17219).
  const [addedFiles, modifiedFiles, deletedFiles]: [string[], string[], string[]] = [[], [], []]
  const byCode: Record<string, string[]> = { A: addedFiles, M: modifiedFiles, D: deletedFiles }
  const diffTokens = git("diff", "--no-renames", "--name-status", "-z", mergeBase, head).split("\0")
  for (let i = 0; i + 1 < diffTokens.length; i += 2) {
    const filePath = diffTokens[i + 1]
    if (filePath) byCode[diffTokens[i] ?? ""]?.push(filePath)
  }
  const treeFiles = (rev: string) => git("ls-tree", "-r", "--name-only", "-z", rev).split("\0").filter(Boolean)
  const headTree = treeFiles(head)
  const baseTree = mergeBase === head ? headTree : treeFiles(mergeBase)
  const [headSet, baseSet] = [new Set(headTree), mergeBase === head ? undefined : new Set(baseTree)]
  // User-facing means shipped, at either end of the diff (#10841): the manifests' files/bin, build generators and binary
  // crates decide, so a test helper or a CI script needs no fragment while a removed shipped file still does.
  const policyAt = (rev: string, files: string[]) => shippingPolicy(files, (path) => git("show", `${rev}:${path}`))
  const shipped = [policyAt(head, headTree), policyAt(mergeBase, baseTree)]
  // The vendored rules also match the PR author against releaseActors. Here the marker is the release identity, so the
  // author of a marked release PR is its release actor, and no account list exists for anyone to grow.
  const policy = {
    ...GATE_CONFIG,
    releaseActors: isReleaseWorkflow ? [actor] : [],
    isUserFacing: (path: string) => shipped.some((at) => isShippedPath(path, at)),
  }
  const prefix = `${FRAGMENT_DIR}/`
  const dirNames = (rev: string) =>
    (rev === head ? headTree : rev === mergeBase ? baseTree : treeFiles(rev))
      .filter((p) => p.startsWith(prefix) && p.length > prefix.length)
      .map((p) => p.slice(prefix.length))
  const baseFragments = dirNames(cut)
  const postCut = postCutBase === undefined ? [] : dirNames(postCutBase).filter((name) => !baseFragments.includes(name))
  const headFragments = dirNames(head).filter((name) => !postCut.includes(name))
  const ownPath = prNumber > 0 ? fragmentPath(prNumber) : null
  const addedFragment = ownPath && addedFiles.includes(ownPath) ? { content: git("show", `${head}:${ownPath}`) } : null
  // The module's bootstrap inputs: the base BRANCH head (never the merge base) decides whether a
  // changelog already exists, and an added changelog is read from the head blob with its mode.
  const existsAt = (rev: string, path: string): boolean => {
    if (rev === head) return headSet.has(path)
    if (rev === mergeBase) return (baseSet ?? headSet).has(path)
    try {
      execFileSync("git", ["cat-file", "-e", `${rev}:${path}`], { stdio: "ignore", windowsHide: true })
      return true
    } catch {
      return false
    }
  }
  const baseHasChangelog = existsAt(baseHead, "CHANGELOG.md") || existsAt(baseHead, "changes.md")
  const addedChangelogPath = addedFiles.find((path) => path === "CHANGELOG.md" || path === "changes.md")
  const addedChangelog = addedChangelogPath ? git("show", `${head}:${addedChangelogPath}`) : null
  const addedChangelogMode = addedChangelogPath
    ? (git("ls-tree", head, "--", addedChangelogPath).split(/\s/)[0] ?? "")
    : "100644"
  const result = checkPrChangelog(
    {
      addedFiles,
      modifiedFiles,
      deletedFiles,
      branch,
      isReleaseWorkflow,
      actor,
      labels,
      prNumber,
      addedFragment,
      addedChangelog,
      addedChangelogMode,
      baseHasChangelog,
      baseFragments,
      headFragments,
    },
    policy,
  )
  console.log(`changelog-gate: ${result.pass ? "PASS" : "FAIL"} - ${result.reason}`)
  const packageLogs = checkPackageLogs({
    addedFiles,
    modifiedFiles,
    deletedFiles,
    // The SAME release predicate as the shared gate (#10682 review HIGH): the release marker on a release branch, or a
    // judged release-state landing (#14818), whose in-repo and open-release-PR conditions release-state-landing.ts checks.
    isRelease: isReleaseWorkflow,
    fragment: addedFragment?.content ?? null,
    existsAtHead: (path) => existsAt(head, path),
  })
  console.log(`changelog-gate: package logs ${packageLogs.pass ? "PASS" : "FAIL"} - ${packageLogs.reason}`)
  const schemas = checkReleaseWrittenSchemas({
    changedFiles: [...addedFiles, ...modifiedFiles, ...deletedFiles],
    isRelease: isReleaseWorkflow,
  })
  console.log(`changelog-gate: release-written schemas ${schemas.pass ? "PASS" : "FAIL"} - ${schemas.reason}`)
  return result.pass && packageLogs.pass && schemas.pass ? 0 : 1
}

// An auto-revert/<sha> branch whose diff is exactly the inverse of merge <sha> against its first parent. patch-id
// ignores line numbers, so a revert applied on a base that moved still matches, while any extra or missing hunk does
// not. Returns the reverted sha, or null.
function exactRevertOf(
  branch: string,
  mergeBase: string,
  head: string,
  git: (...args: string[]) => string,
): string | null {
  const reverted = /^auto-revert\/([0-9a-f]{40})$/.exec(branch)?.[1]
  if (reverted === undefined) return null
  const patchId = (diff: string) =>
    diff.length === 0
      ? ""
      : (execFileSync("git", ["patch-id", "--stable"], { input: diff, encoding: "utf-8", windowsHide: true }).split(
          " ",
        )[0] ?? "")
  try {
    const inverse = patchId(git("diff", "--no-renames", "--full-index", "--binary", reverted, `${reverted}^1`))
    const own = patchId(git("diff", "--no-renames", "--full-index", "--binary", mergeBase, head))
    return inverse !== "" && inverse === own ? reverted : null
  } catch {
    return null
  }
}

function isAncestor(ancestor: string, descendant: string): boolean {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", ancestor, descendant], { stdio: "ignore", windowsHide: true })
    return true
  } catch {
    return false
  }
}

if (import.meta.main) {
  try {
    process.exitCode = run()
  } catch (error) {
    console.error(`changelog-gate: ERROR - ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
