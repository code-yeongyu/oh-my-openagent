import type { Notes } from "./release-note-projection.ts"

type Git = (...args: string[]) => string

const NUMERIC_FRAGMENT = /^changes\/unreleased\/\d+\.md$/
const REVERT_TRAILER = /This reverts(?: merge)? commit ([0-9a-f]{40})\b/g

function tryGit(git: Git, ...args: string[]): string | undefined {
  try {
    return git(...args).trim()
  } catch (error) {
    if (error instanceof Error && "status" in error) return undefined
    throw error
  }
}

function blobAt(git: Git, rev: string, path: string): string | undefined {
  const line = tryGit(git, "ls-tree", rev, "--", path)
  if (!line) return undefined
  return /^100644 blob ([a-f0-9]{40})\t/.exec(line)?.[1]
}

function collectRevertedTargets(git: Git, rev: string): string[] {
  const bodies: string[] = [git("show", "-s", "--format=%B", rev)]
  const parents = git("rev-list", "--parents", "-n", "1", rev).trim().split(" ").slice(1)
  if (parents.length >= 2) {
    const first = parents[0]
    const second = parents[1]
    if (first && second) {
      const mergedBodies = tryGit(git, "log", "--format=%B%x00", `${first}..${second}`)
      if (mergedBodies) bodies.push(...mergedBodies.split("\0").filter(Boolean))
    }
  }
  const shas = new Set<string>()
  for (const body of bodies) {
    for (const match of body.matchAll(REVERT_TRAILER)) {
      const sha = match[1]
      if (sha) shas.add(sha)
    }
  }
  return [...shas]
}

export function proveRevertedFragments(
  git: Git,
  rev: string,
  previous: Notes,
  after: Notes,
): ReadonlyMap<string, string> {
  if (previous.get("CHANGELOG.md") !== after.get("CHANGELOG.md")) return new Map()
  const deleted: Array<[string, string]> = []
  for (const [path, prevId] of previous) {
    if (NUMERIC_FRAGMENT.test(path) && !after.has(path)) deleted.push([path, prevId])
  }
  if (deleted.length === 0) return new Map()
  const targets = collectRevertedTargets(git, rev)
  if (targets.length === 0) return new Map()
  const proven = new Map<string, string>()
  for (const targetSha of targets) {
    if (tryGit(git, "cat-file", "-t", targetSha) !== "commit") continue
    if (tryGit(git, "merge-base", targetSha, `${rev}^1`) !== targetSha) continue
    const targetParents = git("rev-list", "--parents", "-n", "1", targetSha).trim().split(" ").slice(1)
    const targetFirstParent = targetParents[0]
    for (const [path, prevId] of deleted) {
      if (proven.has(path)) continue
      if (blobAt(git, targetSha, path) !== prevId) continue
      if (targetFirstParent && blobAt(git, targetFirstParent, path) !== undefined) continue
      proven.set(path, prevId)
    }
  }
  return proven
}
