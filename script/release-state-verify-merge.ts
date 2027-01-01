import { git, inspectStamp, verifyLanding } from "./release-state-generation.ts"
import { changesBetween } from "./release-state-paths.mjs"
import type { Candidate, Plan } from "./release-state-plan.ts"

const SAFE_DOC_OR_CI_PATH =
  /^(?:docs\/|\.github\/(?!scripts\/release-state-stamp\.sh$)|(?:.*\/)?(?:README|CONTRIBUTING|SECURITY|CODE_OF_CONDUCT|ROADMAP|AGENTS|CLAUDE|doc)\.md$)/i

export function structuralPlanKey(plan: Plan): string {
  const slim = (item: Candidate) => ({
    tag: item.tag,
    stamp: item.stamp,
    branch: item.branch,
    head: item.head,
    number: item.number,
  })
  return JSON.stringify({
    mirror: plan.mirror,
    selected: plan.selected ? slim(plan.selected) : undefined,
    pause: plan.pause.map((item) => item.branch).sort(),
    close: plan.close.map((item) => ({ branch: item.branch, number: item.number, reason: item.reason })),
  })
}

function onlySafeNonBuildPaths(oldBase: string, newBase: string): boolean {
  if (git("merge-base", oldBase, newBase).trim() !== oldBase) return false
  const changed = changesBetween(oldBase, newBase)
  return changed.length > 0 && changed.every(({ path }) => SAFE_DOC_OR_CI_PATH.test(path))
}

export function tryMergeReusableLanding(
  oldBase: string,
  newBase: string,
  stamp: string,
  tag: string,
  oldLanding: string,
): string | undefined {
  if (!onlySafeNonBuildPaths(oldBase, newBase)) return undefined
  let tree: string
  try {
    tree = git("merge-tree", "--write-tree", "--no-messages", newBase, oldLanding).trim()
  } catch (error) {
    if (error instanceof Error && "status" in error && error.status === 1) return undefined
    throw error
  }
  const rebased = git(
    "-c",
    "user.name=Dori",
    "-c",
    "user.email=369282262+doribot-ai@users.noreply.github.com",
    "commit-tree",
    tree,
    "-p",
    newBase,
    "-p",
    stamp,
    "-m",
    `Land release ${tag} on dev`,
    "-m",
    "Co-authored-by: YeonGyu-Kim <code.yeon.gyu@gmail.com>",
  ).trim()
  verifyLanding(inspectStamp(newBase, stamp, tag), rebased)
  return rebased
}

export function matchesLease(
  plan: Plan,
  item: Candidate,
  expected = item.head,
  runGit: (...args: string[]) => string = git,
): boolean {
  const ref = `refs/heads/${item.branch}`
  const tag = `refs/tags/${item.tag}`
  const rows = runGit("ls-remote", "origin", "refs/heads/dev", "refs/heads/master", ref, tag, `${tag}^{}`)
    .trim()
    .split("\n")
  const refs = new Map(
    rows.map((row) => {
      const [id, name] = row.split("\t")
      return [name, id]
    }),
  )
  return (
    refs.get("refs/heads/dev") === plan.base &&
    refs.get("refs/heads/master") === plan.mirror &&
    (refs.get(`${tag}^{}`) ?? refs.get(tag)) === item.stamp &&
    (refs.get(ref) ?? "") === expected
  )
}
