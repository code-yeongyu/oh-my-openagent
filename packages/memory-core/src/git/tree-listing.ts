// The file listing of a commit, kept in the process. Sessions list every new commit, and a commit changes a few files:
// the next listing is the previous one with those files replaced.

import { changedFiles, comparePaths } from "./loose-log"
import { readLooseCommit, SUBMODULE_MODE } from "./loose-objects"
import type { TreeListingEntry } from "./repo-tree"

type Listing = readonly TreeListingEntry[]

// A turn lists the commit the prompt is pinned to and the newest one.
const KEPT_COMMITS = 2
/** Beyond this many files, placing each one costs more than one git process. */
const MAX_CHANGED_FILES = 64
const kept = new Map<string, Map<string, Promise<Listing>>>()

export async function listCommitTree(
  objectsDir: string,
  commit: string,
  listWithGit: () => Promise<Listing>,
): Promise<Listing> {
  const commits = kept.get(objectsDir) ?? new Map<string, Promise<Listing>>()
  kept.set(objectsDir, commits)
  const known = [...commits].reverse()
  const listing = commits.get(commit) ?? load(objectsDir, commit, known, listWithGit)
  commits.delete(commit)
  commits.set(commit, listing)
  const oldest = commits.keys().next().value
  if (commits.size > KEPT_COMMITS && oldest !== undefined) commits.delete(oldest)
  listing.catch(() => commits.delete(commit))
  return listing
}

async function load(
  objectsDir: string,
  commit: string,
  known: ReadonlyArray<readonly [string, Promise<Listing>]>,
  listWithGit: () => Promise<Listing>,
): Promise<Listing> {
  const after = await readLooseCommit(objectsDir, commit)
  for (const [earlier, listing] of after === undefined ? [] : known) {
    const before = await readLooseCommit(objectsDir, earlier)
    const changes = before && after && (await changedFiles(objectsDir, before.tree, after.tree))
    const files = await listing.catch(() => undefined)
    if (changes === undefined || files === undefined || changes.length > MAX_CHANGED_FILES) continue
    const next = [...files]
    for (const { path, entry } of changes) {
      const found = next.findIndex((file) => comparePaths(file.path, path) >= 0)
      const index = found === -1 ? next.length : found
      const added = entry === undefined ? [] : [{ path, oid: entry.mode === SUBMODULE_MODE ? undefined : entry.oid }]
      next.splice(index, next[index]?.path === path ? 1 : 0, ...added)
    }
    return next
  }
  return listWithGit()
}
