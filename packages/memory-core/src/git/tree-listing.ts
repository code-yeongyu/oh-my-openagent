// The full file listing of a commit, kept per repository. Sessions list every new commit, but a commit changes a few
// directories: the listing of the next one reads only the directories that differ and shares the rest.

import { readLooseCommit, readLooseTree, SUBMODULE_MODE, TREE_MODE } from "./loose-objects"
import type { GitTreeBlobEntry } from "./repo-types"

interface TreeNode {
  /** Empty for a root that git listed: `git ls-tree` does not name it. */
  readonly oid: string
  readonly entries: readonly TreeNodeEntry[]
}

interface TreeNodeEntry {
  readonly name: string
  readonly oid: string
  readonly isBlob: boolean
  readonly tree?: TreeNode
}

export interface TreeListingEntry extends GitTreeBlobEntry {
  /** False for a submodule: git lists its path, but it has no content here. */
  readonly isBlob: boolean
}

/** Prints `git ls-tree -r -t -z <commit>`; `-t` names the directories, so the next listing can tell which changed. */
type ListWithGit = (commit: string) => Promise<string>

// A turn lists the commit the prompt is pinned to and the newest one.
const KEPT_COMMITS = 2
const KEPT_REPOSITORIES = 8
const kept = new Map<string, Map<string, Promise<TreeNode>>>()

export async function listCommitTree(
  objectsDir: string,
  commit: string,
  listWithGit: ListWithGit,
): Promise<readonly TreeListingEntry[]> {
  const commits = recentlyUsed(kept, objectsDir, KEPT_REPOSITORIES, () => new Map<string, Promise<TreeNode>>())
  const newest = [...commits.values()].at(-1)
  const root = recentlyUsed(commits, commit, KEPT_COMMITS, () => {
    const pending = loadTree(objectsDir, commit, newest, listWithGit)
    pending.catch(() => {
      if (commits.get(commit) === pending) commits.delete(commit)
    })
    return pending
  })
  const listing: TreeListingEntry[] = []
  flatten(await root, "", listing)
  return listing
}

function recentlyUsed<K, V>(map: Map<K, V>, key: K, size: number, create: () => V): V {
  const value = map.get(key) ?? create()
  map.delete(key)
  map.set(key, value)
  const oldest = map.keys().next().value
  if (map.size > size && oldest !== undefined) map.delete(oldest)
  return value
}

async function loadTree(
  objectsDir: string,
  commit: string,
  previous: Promise<TreeNode> | undefined,
  listWithGit: ListWithGit,
): Promise<TreeNode> {
  const known = await previous?.catch(() => undefined)
  if (known !== undefined) {
    const loose = await readLooseCommit(objectsDir, commit)
    const root = loose === undefined ? undefined : await readTree(objectsDir, loose.tree, known)
    if (root !== undefined) return root
  }
  return parseTreeListing(await listWithGit(commit))
}

async function readTree(objectsDir: string, oid: string, known: TreeNode | undefined): Promise<TreeNode | undefined> {
  if (known?.oid === oid) return known
  const loose = await readLooseTree(objectsDir, oid)
  if (loose === undefined) return undefined
  const knownTrees = new Map(known?.entries.map((entry) => [entry.name, entry.tree]))
  const entries: TreeNodeEntry[] = []
  for (const entry of loose) {
    if (entry.mode !== TREE_MODE) {
      entries.push({ name: entry.name, oid: entry.oid, isBlob: entry.mode !== SUBMODULE_MODE })
      continue
    }
    const tree = await readTree(objectsDir, entry.oid, knownTrees.get(entry.name))
    if (tree === undefined) return undefined
    entries.push({ name: entry.name, oid: entry.oid, isBlob: false, tree })
  }
  return { oid, entries }
}

function parseTreeListing(stdout: string): TreeNode {
  const root: TreeNodeEntry[] = []
  const directories = new Map<string, TreeNodeEntry[]>([["", root]])
  for (const record of stdout.split("\0")) {
    const tab = record.indexOf("\t")
    if (tab === -1) continue
    const [, type, oid = ""] = record.slice(0, tab).split(" ")
    const path = record.slice(tab + 1)
    const slash = path.lastIndexOf("/")
    const siblings = directories.get(path.slice(0, Math.max(slash, 0)))
    if (siblings === undefined) throw new Error(`git ls-tree listed ${path} before its directory`)
    const name = path.slice(slash + 1)
    if (type === "tree") {
      const entries: TreeNodeEntry[] = []
      directories.set(path, entries)
      siblings.push({ name, oid, isBlob: false, tree: { oid, entries } })
    } else {
      siblings.push({ name, oid, isBlob: type === "blob" })
    }
  }
  return { oid: "", entries: root }
}

function flatten(node: TreeNode, prefix: string, listing: TreeListingEntry[]): void {
  for (const { name, oid, isBlob, tree } of node.entries) {
    if (tree === undefined) listing.push({ path: `${prefix}${name}`, oid, isBlob })
    else flatten(tree, `${prefix}${name}/`, listing)
  }
}
