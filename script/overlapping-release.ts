import { createHash } from "node:crypto"
import { FRAGMENT_DIR, readFragments } from "./changelog-fragments.ts"
import { readBlobs } from "./release-state-paths.mjs"
import { renderReleaseLogs } from "./stamp-release-changelog.ts"

type Git = (...args: string[]) => string
type Tree = Map<string, string>
const prefix = FRAGMENT_DIR + "/"
const numericFragment = /^changes\/unreleased\/\d+\.md$/

// ls-tree does not support the gate's :(glob) pathspec. Keep exactly its four path groups.
function notesTree(git: Git, rev: string): Tree {
  const tree: Tree = new Map()
  const listing = git("ls-tree", "-rz", rev, "--", "CHANGELOG.md", "changes.md", "changes", "packages")
  for (const line of listing.split("\0")) {
    if (!line) continue
    const path = line.slice(line.indexOf("\t") + 1)
    if (path.startsWith("packages/") && !/^packages\/[^/]+\/changes\.md$/.test(path)) continue
    if (path.includes("\uFFFD") || tree.has(path)) throw new Error("ambiguous release-note path")
    const oid = /^100644 blob ([a-f0-9]{40})\t/.exec(line)?.[1]
    if (!oid) throw new Error("expected regular release-note blobs")
    tree.set(path, oid)
  }
  return tree
}

function blob(text: string): string {
  return createHash("sha1")
    .update(`blob ${Buffer.byteLength(text)}\0`)
    .update(text)
    .digest("hex")
}

function equal(left: Tree, right: Tree): boolean {
  return left.size === right.size && [...left].every(([path, id]) => right.get(path) === id)
}

// #16697: two releases cut before either landed. Prove all three transitions from committed data:
// the complete published stamp, the earlier release already on dev, and the remaining notes on top.
// Only the base gate's own renderer runs. A PR cannot supply its own generator or its own release date.
export function matchesOverlappingRelease(
  git: Git,
  pin: string,
  stamp: string,
  base: string,
  head: string,
  tag: string,
): boolean {
  try {
    const source = notesTree(git, pin)
    const current = notesTree(git, base)
    const cut = [...source.keys()].filter((path) => numericFragment.test(path))
    const earlier = cut.filter((path) => !current.has(path))
    const remaining = cut.filter((path) => current.has(path))
    if (!earlier.length || !remaining.length || remaining.some((path) => current.get(path) !== source.get(path)))
      return false

    const published = notesTree(git, stamp)
    const changelog = published.get("CHANGELOG.md")
    if (!changelog) return false
    const blobs = readBlobs([...source.values(), ...current.values(), changelog])
    const read = (tree: Tree, path: string) => blobs.get(tree.get(path) ?? "")
    const heading = (tree: Tree) =>
      /^## \[(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\] - (\d{4}-\d{2}-\d{2})$/m.exec(read(tree, "CHANGELOG.md") ?? "")
    const prior = heading(current)
    const release = heading(published)
    if (!prior || !release || "v" + release[1] !== tag) return false

    const replay = (tree: Tree, paths: string[], section: RegExpExecArray) => {
      const names = paths.map((path) => path.slice(prefix.length))
      const fragments = readFragments(names, (name) => read(tree, prefix + name) ?? "")
      const { stamped, logs } = renderReleaseLogs(
        fragments,
        read(tree, "CHANGELOG.md") ?? "",
        section[1],
        section[2],
        (path) => read(tree, path) ?? null,
      )
      const result = new Map(tree)
      for (const path of paths) result.delete(path)
      result.set("CHANGELOG.md", blob(stamped))
      for (const [path, text] of logs) result.set(path, blob(text))
      return result
    }

    if (!equal(replay(source, cut, release), published)) return false
    const expectedBase = replay(source, earlier, prior)
    // Later fragments belong to dev. Keep their exact blob IDs for the final comparison.
    for (const [path, id] of current) {
      if (numericFragment.test(path) && !source.has(path)) expectedBase.set(path, id)
    }
    return equal(expectedBase, current) && equal(replay(current, remaining, release), notesTree(git, head))
  } catch (error) {
    console.error(
      "changelog-gate: cannot reproduce overlapping release",
      error instanceof Error ? error.message : error,
    )
    return false
  }
}
